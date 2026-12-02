import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as glob from '@actions/glob';
import { ZipFile } from 'yazl';
import { InvalidInputError } from './errors';
import { logger } from './logger';

// Every extension POST /uploadBuild takes, so `build-path` can name the file
// the build step actually produced. .ipa was left out while it was only
// informally supported, which made an iOS build for a physical device - which
// has to be an .ipa - the one thing this action refused, and pushed people to
// zip it instead. Note .tar.gz rather than .tgz: the API rejects .tgz.
const ALLOWED_EXTENSIONS = ['.zip', '.apk', '.ipa', '.tar.gz'];

export interface ResolvedBuild {
  /** Absolute path to the file that should be uploaded. */
  filePath: string;
  sizeBytes: number;
  /** True when filePath is a freshly zipped directory (a temp file). */
  zippedFromDir: boolean;
}

/**
 * Resolves the `build-path` input to a concrete uploadable file:
 *   - a glob  -> first match (warns if more than one),
 *   - a directory -> zipped to a temp .zip,
 *   - a file -> validated against the allowed extensions.
 * Throws InvalidInputError with an actionable message otherwise.
 */
export async function resolveBuildPath(input: string): Promise<ResolvedBuild> {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new InvalidInputError('`build-path` is empty.');
  }

  // A literal existing path skips glob handling; otherwise treat as a pattern.
  const target = fs.existsSync(trimmed)
    ? trimmed
    : await resolveGlob(trimmed);

  const stat = fs.statSync(target);

  if (stat.isDirectory()) {
    const zipped = await zipDirectory(target);
    return {
      filePath: zipped,
      sizeBytes: fs.statSync(zipped).size,
      zippedFromDir: true,
    };
  }

  validateExtension(target);
  return { filePath: target, sizeBytes: stat.size, zippedFromDir: false };
}

async function resolveGlob(pattern: string): Promise<string> {
  const globber = await glob.create(pattern, { matchDirectories: true });
  const matches = (await globber.glob()).sort((a, b) => a.localeCompare(b));

  if (matches.length === 0) {
    throw new InvalidInputError(
      `No file or directory matched \`build-path\`: ${pattern}`,
    );
  }
  if (matches.length > 1) {
    logger.warning(
      `\`build-path\` matched ${matches.length} paths; using the first: ${matches[0]}. ` +
        `Matches: ${matches.join(', ')}`,
    );
  }
  // matches[0] is defined: length checked above (noUncheckedIndexedAccess).
  return matches[0] as string;
}

function validateExtension(filePath: string): void {
  const lower = filePath.toLowerCase();
  if (!ALLOWED_EXTENSIONS.some((ext) => lower.endsWith(ext))) {
    throw new InvalidInputError(
      `Unsupported build file: ${path.basename(filePath)}. ` +
        `Expected one of: ${ALLOWED_EXTENSIONS.join(', ')}.`,
    );
  }
}

function zipDirectory(dir: string): Promise<string> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-build-'));
  const zipPath = path.join(tmpDir, `${path.basename(dir) || 'build'}.zip`);
  logger.info(`Zipping directory ${dir} -> ${zipPath}`);

  return new Promise<string>((resolve, reject) => {
    const zip = new ZipFile();
    const output = fs.createWriteStream(zipPath);
    output.on('close', () => resolve(zipPath));
    output.on('error', reject);
    zip.outputStream.on('error', reject);
    zip.outputStream.pipe(output);
    try {
      // The directory's contents go at the archive root, with no __MACOSX/
      // entries, so an unpacked .app looks exactly like the one that was built.
      addDirectory(zip, dir, '');
      zip.end();
    } catch (err) {
      reject(err);
    }
  });
}

/**
 * Adds `dir` to the archive under `prefix`, keeping what an app bundle needs
 * to run once unpacked: file modes (the executable bit) and symlinks as
 * symlinks rather than copies of what they point at.
 */
function addDirectory(zip: ZipFile, dir: string, prefix: string): void {
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    // Zip entry names always use forward slashes, whatever the runner OS.
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    const stat = fs.lstatSync(abs);
    if (stat.isSymbolicLink()) {
      zip.addBuffer(Buffer.from(fs.readlinkSync(abs)), name, {
        mode: stat.mode,
        mtime: stat.mtime,
      });
    } else if (stat.isDirectory()) {
      zip.addEmptyDirectory(name, { mode: stat.mode, mtime: stat.mtime });
      addDirectory(zip, abs, name);
    } else if (stat.isFile()) {
      zip.addFile(abs, name, { mode: stat.mode, mtime: stat.mtime });
    }
  }
}
