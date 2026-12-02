import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import nock from 'nock';

import {
  PINNED_SHA256,
  PINNED_VERSION,
  binaryEnv,
  binaryPath,
  checksumFor,
  defaultTunnelName,
  installBinary,
  isAllowedDownloadUrl,
  releaseTarget,
} from '../../src/setup-local-tunnel/tunnel';
import { InvalidInputError, MobileBoostError } from '../../src/lib/errors';

describe('defaultTunnelName', () => {
  it('is unique per job, not per run', () => {
    // A matrix expands one run id into several jobs. Naming by run alone would
    // have them all claim the same tunnel, and the control plane refuses the
    // second with "already connected" — a failure that looks like a flaky test.
    const base = { GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1' };
    const a = defaultTunnelName({
      ...base,
      GITHUB_JOB: 'test-ios',
    } as NodeJS.ProcessEnv);
    const b = defaultTunnelName({
      ...base,
      GITHUB_JOB: 'test-android',
    } as NodeJS.ProcessEnv);

    expect(a).not.toEqual(b);
  });

  it('distinguishes a re-run from the attempt it replaces', () => {
    // The previous attempt may still be draining when the re-run starts.
    const base = { GITHUB_RUN_ID: '123', GITHUB_JOB: 'test' };
    const first = defaultTunnelName({
      ...base,
      GITHUB_RUN_ATTEMPT: '1',
    } as NodeJS.ProcessEnv);
    const second = defaultTunnelName({
      ...base,
      GITHUB_RUN_ATTEMPT: '2',
    } as NodeJS.ProcessEnv);

    expect(first).not.toEqual(second);
  });

  it('produces a name the control plane will accept', () => {
    const name = defaultTunnelName({
      GITHUB_RUN_ID: '123',
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_JOB: 'Build & Test (iOS, 17.0)',
    } as NodeJS.ProcessEnv);

    expect(name).toMatch(/^[a-z0-9-]+$/);
    expect(name).not.toMatch(/^-|-$/);
    expect(name).not.toMatch(/--/);
    expect(name.length).toBeLessThanOrEqual(60);
  });

  it('stays valid when a long job name is truncated', () => {
    const name = defaultTunnelName({
      GITHUB_RUN_ID: '1234567890',
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_JOB: 'a-very-long-job-name-'.repeat(10),
    } as NodeJS.ProcessEnv);

    expect(name.length).toBeLessThanOrEqual(60);
    // Truncation must not leave a trailing dash.
    expect(name).not.toMatch(/-$/);
  });

  it('falls back outside GitHub Actions', () => {
    expect(defaultTunnelName({} as NodeJS.ProcessEnv)).toBe('gh-local-1-job');
  });
});

describe('releaseTarget', () => {
  it.each([
    ['linux', 'x64', 'linux-amd64'],
    ['linux', 'arm64', 'linux-arm64'],
    ['darwin', 'arm64', 'darwin-arm64'],
    ['darwin', 'x64', 'darwin-amd64'],
    ['win32', 'x64', 'windows-amd64.exe'],
  ])('maps %s/%s to %s', (platform, arch, expected) => {
    expect(releaseTarget(platform, arch)).toBe(expected);
  });

  it('names the runner it cannot serve rather than guessing', () => {
    // Guessing here downloads a binary that cannot execute, and the job fails
    // much later with "cannot execute binary file".
    expect(() => releaseTarget('linux', 'ppc64')).toThrow(InvalidInputError);
    expect(() => releaseTarget('aix', 'x64')).toThrow(/Unsupported runner/);
  });
});

describe('releaseTarget on windows', () => {
  it('refuses windows/arm64, which has no published build', () => {
    expect(() => releaseTarget('win32', 'arm64')).toThrow(/Unsupported runner/);
  });
});

describe('binaryEnv', () => {
  const env = {
    PATH: '/usr/bin',
    HOME: '/home/runner',
    HTTPS_PROXY: 'http://proxy:3128',
    MB_LOCAL_HOME: '/tmp/mb',
    GITHUB_RUN_ID: '42',
    AWS_SECRET_ACCESS_KEY: 'job-level secret',
    ACTIONS_RUNTIME_TOKEN: 'runner token',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc',
    'INPUT_API-KEY': 'mb_live_x',
  } as NodeJS.ProcessEnv;

  it('passes what mb-local uses and nothing else', () => {
    const out = binaryEnv('mb_live_x', env);
    expect(out).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/runner',
      HTTPS_PROXY: 'http://proxy:3128',
      MB_LOCAL_HOME: '/tmp/mb',
      GITHUB_RUN_ID: '42',
      MOBILEBOOST_API_KEY: 'mb_live_x',
    });
  });

  it('leaves the key out when there is none to give', () => {
    expect(binaryEnv(undefined, env)).not.toHaveProperty('MOBILEBOOST_API_KEY');
  });
});

describe('isAllowedDownloadUrl', () => {
  it.each([
    'https://get.mobileboost.io/mb-local/v0.3.2/linux-amd64',
    'https://storage.googleapis.com/mobileboost-downloads/mb-local/v0.3.2/linux-amd64',
  ])('allows %s', (url) => expect(isAllowedDownloadUrl(url)).toBe(true));

  it.each([
    'http://get.mobileboost.io/mb-local/v0.3.2/linux-amd64',
    'https://get.mobileboost.io.evil.example/mb-local/x',
    'https://storage.googleapis.com/someone-else/mb-local/x',
    'https://example.com/mb-local',
  ])('refuses %s', (url) => expect(isAllowedDownloadUrl(url)).toBe(false));
});

describe('checksumFor', () => {
  const hash = 'a'.repeat(64);
  it('finds the line for a target', () => {
    expect(
      checksumFor(
        `${hash}  linux-amd64\n${'b'.repeat(64)}  darwin-arm64\n`,
        'linux-amd64',
      ),
    ).toBe(hash);
  });
  it('ignores a malformed hash', () => {
    expect(
      checksumFor('not-a-hash  linux-amd64', 'linux-amd64'),
    ).toBeUndefined();
  });
});

describe('installBinary', () => {
  const target = releaseTarget();
  const body = Buffer.from('#!/bin/sh\necho mb-local\n');
  const sha = createHash('sha256').update(body).digest('hex');
  let runnerTemp: string;
  const savedTemp = process.env.RUNNER_TEMP;

  beforeEach(() => {
    runnerTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-tunnel-test-'));
    process.env.RUNNER_TEMP = runnerTemp;
    nock.disableNetConnect();
  });

  afterEach(() => {
    nock.cleanAll();
    nock.enableNetConnect();
    process.env.RUNNER_TEMP = savedTemp;
    fs.rmSync(runnerTemp, { recursive: true, force: true });
  });

  function serve(version: string, sums: string, binary: Buffer): void {
    nock('https://get.mobileboost.io')
      .get(`/mb-local/${version}/SHA256SUMS`)
      .reply(302, '', {
        Location: `https://storage.googleapis.com/mobileboost-downloads/mb-local/${version}/SHA256SUMS`,
      })
      .get(`/mb-local/${version}/${target}`)
      .reply(302, '', {
        Location: `https://storage.googleapis.com/mobileboost-downloads/mb-local/${version}/${target}`,
      });
    nock('https://storage.googleapis.com')
      .get(`/mobileboost-downloads/mb-local/${version}/SHA256SUMS`)
      .reply(200, sums)
      .get(`/mobileboost-downloads/mb-local/${version}/${target}`)
      .reply(200, binary);
  }

  it('pins a checksum for every published target', () => {
    for (const t of [
      'linux-amd64',
      'linux-arm64',
      'darwin-amd64',
      'darwin-arm64',
      'windows-amd64.exe',
    ]) {
      expect(PINNED_SHA256[t]).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('installs a release whose binary matches its checksum', async () => {
    serve('v9.9.9', `${sha}  ${target}\n`, body);
    const bin = await installBinary('v9.9.9');
    expect(bin).toBe(binaryPath());
    expect(fs.readFileSync(bin)).toEqual(body);
  });

  it('refuses a binary that does not match, and leaves nothing behind', async () => {
    serve('v9.9.9', `${'0'.repeat(64)}  ${target}\n`, body);
    await expect(installBinary('v9.9.9')).rejects.toThrow(
      /failed verification/,
    );
    expect(fs.existsSync(binaryPath())).toBe(false);
    expect(fs.readdirSync(path.dirname(binaryPath()))).toEqual([]);
  });

  it('refuses the pinned version when the download is not the pinned binary', async () => {
    nock('https://get.mobileboost.io')
      .get(`/mb-local/${PINNED_VERSION}/${target}`)
      .reply(200, body);
    await expect(installBinary(PINNED_VERSION)).rejects.toThrow(
      MobileBoostError,
    );
    expect(fs.existsSync(binaryPath())).toBe(false);
  });

  it('replaces a cached binary that does not match', async () => {
    fs.mkdirSync(path.dirname(binaryPath()), { recursive: true });
    fs.writeFileSync(binaryPath(), 'planted');
    serve('v9.9.9', `${sha}  ${target}\n`, body);
    await installBinary('v9.9.9');
    expect(fs.readFileSync(binaryPath())).toEqual(body);
  });

  it('does not follow a redirect off MobileBoost download hosts', async () => {
    nock('https://get.mobileboost.io')
      .get(`/mb-local/${PINNED_VERSION}/${target}`)
      .reply(302, '', { Location: 'https://example.com/mb-local' });
    await expect(installBinary(PINNED_VERSION)).rejects.toThrow(
      /Refusing to download/,
    );
  });

  it('rejects a version that is not a release name', async () => {
    await expect(installBinary('../../evil')).rejects.toThrow(
      InvalidInputError,
    );
  });
});
