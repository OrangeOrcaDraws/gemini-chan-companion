import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

export const ACP_FLAGS = ['acp', '--stdio', '--sandbox', '--disable-telemetry', '--include-default-customizations=false'];
export const ISOLATED_CLI_DIR = 'gemini-chan-companion-readonly';
export const VERIFIED_AGY_VERSION = '1.5.27';

/** @param {unknown} version */
export function isSupportedAgyVersion(version) {
  if (typeof version !== 'string') return false;
  const match = /^1\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version);
  if (!match || match[0] !== version) return false;
  const minor = Number(match[1]);
  const patch = Number(match[2]);
  return Number.isSafeInteger(minor) && Number.isSafeInteger(patch)
    && (minor > 5 || (minor === 5 && patch >= 27));
}
const policy = {
  agentMode: '',
  toolPermission: 'strict',
  permissions: { deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'] },
};

export function childEnvironment() {
  const allowed = [
    'HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP',
    'LANG', 'LC_ALL', 'LC_CTYPE', 'SystemRoot', 'WINDIR', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  ];
  return Object.fromEntries(allowed.filter((key) => process.env[key] !== undefined)
    .map((key) => [key, process.env[key]]));
}

/** @param {string | undefined} override @param {NodeJS.ProcessEnv} env */
export async function resolveAgy(override, env) {
  const executable = process.platform === 'win32' ? 'agy.exe' : 'agy';
  const fromPath = (env.PATH ?? '').split(delimiter).filter(isAbsolute).map((directory) => join(directory, executable));
  const candidates = override && override !== 'agy' ? [resolve(override)] : [
    join(homedir(), '.local', 'bin', executable), ...fromPath,
  ];
  for (const candidate of candidates) {
    try {
      const path = await realpath(candidate);
      if (!(await lstat(path)).isFile()) continue;
      await access(path, constants.X_OK);
      return path;
    } catch {
      // Try the next executable location.
    }
  }
  throw new Error('agy executable not found');
}

/** @param {string} path @param {boolean} restricted */
async function directory(path, restricted) {
  try { await mkdir(path, { mode: 0o700 }); } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') throw error;
  }
  const info = await lstat(path);
  if (!info.isDirectory() || (restricted && process.platform !== 'win32' && (info.mode & 0o777) !== 0o700)) {
    throw new Error('Invalid ACP isolation directory');
  }
}

/** @param {string} home */
export async function initializeAgyIsolation(home = homedir()) {
  const gemini = join(home, '.gemini');
  await directory(gemini, false);
  const parent = join(gemini, 'antigravity-cli');
  await directory(parent, false);
  const isolated = join(parent, ISOLATED_CLI_DIR);
  await directory(isolated, true);
  const settingsPath = join(isolated, 'settings.json');
  const expected = JSON.stringify(policy) + '\n';
  try {
    await lstat(settingsPath);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
    const temporary = join(isolated, `.settings-${randomUUID()}.tmp`);
    const file = await open(temporary, 'wx', 0o600);
    try {
      try {
        await file.writeFile(expected, 'utf8');
        await file.sync();
      } finally {
        await file.close();
      }
      try {
        await link(temporary, settingsPath);
      } catch (linkError) {
        if (/** @type {NodeJS.ErrnoException} */ (linkError).code !== 'EEXIST') throw linkError;
      }
    } finally {
      await unlink(temporary);
    }
  }
  const file = await open(settingsPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > 4096
      || (process.platform !== 'win32' && (info.mode & 0o777) !== 0o600)) throw new Error('Invalid ACP isolation settings');
    const buffer = Buffer.alloc(4097);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size));
    // This file belongs to the application. Permit formatting, but no competing or extra keys.
    const compact = text.replace(/"(?:\\.|[^"\\])*"|\s+/g, (token) => token.startsWith('"') ? token : '');
    if (size > 4096 || compact !== expected.trim()) {
      throw new Error('ACP isolation settings differ from the verified policy');
    }
  } finally {
    await file.close();
  }
  return `--cli_dir_name=${ISOLATED_CLI_DIR}`;
}
