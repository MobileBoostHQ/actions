import { execFile } from 'child_process';
import { createHash } from 'crypto';
import { createReadStream, createWriteStream, existsSync } from 'fs';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'fs/promises';
import { get } from 'https';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';

import { InvalidInputError, MobileBoostError } from '../lib/errors';
import { logger } from '../lib/logger';

const execFileAsync = promisify(execFile);

export const DOWNLOAD_BASE = 'https://get.mobileboost.io/mb-local';

/**
 * The mb-local release this action installs unless told otherwise, and the
 * SHA-256 of each of its binaries.
 *
 * Pinned in the action rather than read from the download host: a checksum
 * fetched from the same place as the binary only proves the download was not
 * corrupted, not that the binary is the one we released. Bump both together
 * when a new mb-local ships (values from that release's SHA256SUMS).
 */
export const PINNED_VERSION = 'v0.3.2';
export const PINNED_SHA256: Readonly<Record<string, string>> = {
  'darwin-amd64':
    '15ebc41c153ba565a0cd1151ca0d3afd317ccac1deb88a04f5279d6862438af3',
  'darwin-arm64':
    'fff4e3d1df8bea499be957172a07e0ba859263f8ecd154c816a205191cf8a122',
  'linux-amd64':
    'b2b5bf3926f12cbcbb123613ae59f1d9c8381cd93adc40914d4a1c87ebfaedca',
  'linux-arm64':
    '1392b02b1f8230bf5b9e26915745396bf98e2c10dde1b580b7f8f31f49d66de8',
  'windows-amd64.exe':
    '791725bfef741467a190fcb1a72608113aeb00385d6274e631fd228c985cb11f',
};

/**
 * Where a download may be redirected to. get.mobileboost.io answers with a
 * redirect to the storage bucket; anywhere else is refused rather than
 * followed.
 */
const ALLOWED_DOWNLOAD_PREFIXES = [
  `${DOWNLOAD_BASE}/`,
  'https://storage.googleapis.com/mobileboost-downloads/mb-local/',
];

/**
 * The environment mb-local is started with.
 *
 * The daemon outlives this step, so it gets only what it uses: the API key,
 * its own MB_* settings, proxy and CA settings for runners behind a corporate
 * proxy, the CI variables it derives a default tunnel name from, and what any
 * process needs to run. Not the rest of the job's environment, which can hold
 * the workflow's other secrets and the runner's own tokens.
 */
const PASSED_ENV = new Set([
  'PATH',
  'HOME',
  'USER',
  'USERNAME',
  'LANG',
  'TMPDIR',
  'TEMP',
  'TMP',
  'RUNNER_TEMP',
  'RUNNER_NAME',
  'GITHUB_RUN_ID',
  'GITHUB_RUN_ATTEMPT',
  'GITHUB_JOB',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  // Windows needs these to resolve the user profile and system paths.
  'SYSTEMROOT',
  'SystemRoot',
  'WINDIR',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'COMSPEC',
  'PATHEXT',
]);

export function binaryEnv(
  apiKey: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (PASSED_ENV.has(name) || name.startsWith('MB_')) out[name] = value;
  }
  if (apiKey) out.MOBILEBOOST_API_KEY = apiKey;
  return out;
}

/**
 * Where the binary and the tunnel name live between the main and post steps.
 *
 * Deliberately outside the workspace: `actions/checkout` can run after this
 * action and would wipe anything stored there, leaving the post step unable to
 * find either the binary or the name of the tunnel it has to stop.
 */
export function stateDir(): string {
  return join(process.env.RUNNER_TEMP || tmpdir(), 'mobileboost-local');
}

export function binaryPath(): string {
  return join(
    stateDir(),
    process.platform === 'win32' ? 'mb-local.exe' : 'mb-local',
  );
}

function nameFile(): string {
  return join(stateDir(), 'tunnel-name');
}

/** The release asset for this runner, e.g. `linux-amd64`. */
export function releaseTarget(
  platform: string = process.platform,
  arch: string = process.arch,
): string {
  const goarch: Record<string, string> = { x64: 'amd64', arm64: 'arm64' };
  const goos: Record<string, string> = {
    linux: 'linux',
    darwin: 'darwin',
    win32: 'windows',
  };
  // No windows-arm64 build is published, so say so here rather than fail on
  // a 404 from the download host.
  if (
    !goarch[arch] ||
    !goos[platform] ||
    (platform === 'win32' && arch !== 'x64')
  ) {
    throw new InvalidInputError(
      `Unsupported runner ${platform}/${arch}. mb-local ships linux and darwin ` +
        `binaries for amd64 and arm64, and windows for amd64.`,
    );
  }
  const base = `${goos[platform]}-${goarch[arch]}`;
  return goos[platform] === 'windows' ? `${base}.exe` : base;
}

/**
 * A tunnel name unique to this job.
 *
 * Per job rather than per run: a matrix expands one run id into several jobs,
 * and they would all claim the same name and collide, which the control plane
 * refuses with "already connected". The attempt number keeps a re-run from
 * colliding with the attempt it replaces, which may still be draining.
 */
export function defaultTunnelName(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw = [
    'gh',
    env.GITHUB_RUN_ID || 'local',
    env.GITHUB_RUN_ATTEMPT || '1',
    env.GITHUB_JOB || 'job',
  ].join('-');

  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');

  // Long names are unwieldy in logs and in the run payload. The run id and
  // attempt alone are unique, so truncating the job suffix stays safe.
  return cleaned.length > 60
    ? cleaned.slice(0, 60).replace(/-+$/, '')
    : cleaned;
}

async function download(
  url: string,
  dest: string,
  redirects = 0,
): Promise<void> {
  if (redirects > 5) {
    throw new MobileBoostError(`Too many redirects fetching ${url}`);
  }
  if (!isAllowedDownloadUrl(url)) {
    throw new MobileBoostError(
      `Refusing to download mb-local from ${url}: not a MobileBoost download location.`,
    );
  }
  await new Promise<void>((resolve, reject) => {
    get(url, (res) => {
      // get.mobileboost.io redirects to the storage bucket. Without following
      // it the redirect body lands on disk and the step fails later with
      // "cannot execute binary file", which points nowhere useful.
      const status = res.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        res.resume();
        download(res.headers.location, dest, redirects + 1).then(
          resolve,
          reject,
        );
        return;
      }
      if (status !== 200) {
        res.resume();
        reject(new MobileBoostError(`GET ${url} returned HTTP ${status}`));
        return;
      }
      const out = createWriteStream(dest, { mode: 0o755 });
      res.pipe(out);
      out.on('finish', () => out.close(() => resolve()));
      out.on('error', reject);
    }).on('error', reject);
  });
}

export function isAllowedDownloadUrl(url: string): boolean {
  return ALLOWED_DOWNLOAD_PREFIXES.some((prefix) => url.startsWith(prefix));
}

async function sha256Of(file: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve())
      .on('error', reject);
  });
  return hash.digest('hex');
}

async function fetchText(url: string): Promise<string> {
  const tmp = join(stateDir(), `download-${process.pid}.txt`);
  try {
    await download(url, tmp);
    return await readFile(tmp, 'utf8');
  } finally {
    await unlink(tmp).catch(() => undefined);
  }
}

/** The `<sha256>  <name>` line for `target` in a SHA256SUMS file. */
export function checksumFor(sums: string, target: string): string | undefined {
  for (const line of sums.split('\n')) {
    const [hash, name] = line.trim().split(/\s+/);
    if (name === target && hash && /^[0-9a-f]{64}$/.test(hash)) return hash;
  }
  return undefined;
}

/**
 * The SHA-256 the binary for `target` must have. The pinned release is
 * checked against the values built into the action. Any other version is
 * checked against its published SHA256SUMS, which catches a broken download
 * but is only as trustworthy as the download host, so it says so.
 */
async function expectedSha256(
  version: string,
  target: string,
): Promise<string> {
  if (version === PINNED_VERSION) {
    const pinned = PINNED_SHA256[target];
    if (pinned) return pinned;
  }
  logger.warning(
    `mb-local ${version} is not the version this action pins (${PINNED_VERSION}), ` +
      'so it is verified against the checksums published next to it rather than ' +
      'ones built into the action.',
  );
  const sums = await fetchText(`${DOWNLOAD_BASE}/${version}/SHA256SUMS`);
  const hash = checksumFor(sums, target);
  if (!hash) {
    throw new MobileBoostError(
      `No checksum for ${target} in the SHA256SUMS of mb-local ${version}.`,
    );
  }
  return hash;
}

/**
 * Download mb-local unless a previous step already did, and refuse to run a
 * binary whose SHA-256 is not the expected one.
 */
export async function installBinary(version: string): Promise<string> {
  if (!/^(latest|v\d+\.\d+\.\d+)$/.test(version)) {
    throw new InvalidInputError(
      `\`version\` must be \`latest\` or a release such as ${PINNED_VERSION}, got "${version}".`,
    );
  }
  await mkdir(stateDir(), { recursive: true });
  const bin = binaryPath();
  const target = releaseTarget();
  const expected = await expectedSha256(version, target);

  // Reused across steps of a job. Checked again rather than trusted: the
  // file sits in a directory other steps can write to.
  if (existsSync(bin)) {
    if ((await sha256Of(bin)) === expected) {
      logger.info(`mb-local already present at ${bin}`);
      return bin;
    }
    logger.info(`mb-local at ${bin} is not ${version}; downloading it again.`);
  }

  const url = `${DOWNLOAD_BASE}/${version}/${target}`;
  logger.info(`Downloading ${url}`);
  const partial = `${bin}.download`;
  try {
    await download(url, partial);
    const actual = await sha256Of(partial);
    if (actual !== expected) {
      throw new MobileBoostError(
        `mb-local ${version} (${target}) failed verification: expected SHA-256 ` +
          `${expected}, got ${actual}. Not running it.`,
      );
    }
    await chmod(partial, 0o755);
    await rename(partial, bin);
  } finally {
    await unlink(partial).catch(() => undefined);
  }
  logger.info(`Verified mb-local ${version} (SHA-256 ${expected}).`);
  return bin;
}

export interface StartOptions {
  apiKey: string;
  tunnelName: string;
  onlyHosts?: string;
  excludeHosts?: string;
  waitForReady: string;
}

export async function startTunnel(
  bin: string,
  opts: StartOptions,
): Promise<void> {
  const args = [
    '--daemon',
    'start',
    '--tunnel-name',
    opts.tunnelName,
    '--wait-for-ready',
    opts.waitForReady,
  ];
  if (opts.onlyHosts) args.push('--only-hosts', opts.onlyHosts);
  if (opts.excludeHosts) args.push('--exclude-hosts', opts.excludeHosts);

  // Recorded before starting, not after. If the start times out after the
  // tunnel has in fact connected, the post step still knows what to stop —
  // leaking a tunnel holds its name against the next run, while a redundant
  // stop costs nothing.
  await mkdir(stateDir(), { recursive: true });
  await writeFile(nameFile(), opts.tunnelName, 'utf8');

  try {
    const { stdout } = await execFileAsync(bin, args, {
      env: binaryEnv(opts.apiKey),
    });
    if (stdout.trim()) logger.info(stdout.trim());
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const detail = [e.stdout, e.stderr].filter(Boolean).join('').trim();
    throw new MobileBoostError(
      `Could not open the tunnel: ${detail || e.message || 'unknown error'}`,
    );
  }
}

/** The tunnel this action started, or null if it never got that far. */
export async function recordedTunnelName(): Promise<string | null> {
  try {
    const name = (await readFile(nameFile(), 'utf8')).trim();
    return name || null;
  } catch {
    return null;
  }
}

export async function stopTunnel(
  bin: string,
  tunnelName: string,
): Promise<void> {
  try {
    // Stopping needs no API key: the daemon is told over its local socket.
    const { stdout } = await execFileAsync(
      bin,
      ['--daemon', 'stop', '--tunnel-name', tunnelName],
      { env: binaryEnv(undefined) },
    );
    if (stdout.trim()) logger.info(stdout.trim());
  } finally {
    await unlink(nameFile()).catch(() => undefined);
  }
}
