import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { childEnvironment, resolveAgy } from '../backends/agyIsolation.mjs';

const SCRIPTS = new URL('../../scripts/', import.meta.url);
const UNIT = 'gemini-chan-companion.service';
const LABEL = 'com.gemini-chan.companion';
const SERVICE_SCRIPT = fileURLToPath(new URL('service.ps1', SCRIPTS));
const template = (file: string) => readFileSync(new URL(file, SCRIPTS), 'utf8');
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

export type ServiceStatus = 'not installed' | 'running' | 'stopped' | 'unavailable';
type Operation = 'install' | 'uninstall' | 'status';

interface ServicePaths {
  executable: string;
  entry: string;
  dataDir: string;
  searchPath: string;
}

function serviceArgs(platform: NodeJS.Platform, paths: ServicePaths): string[] {
  const { executable, entry, dataDir, searchPath } = paths;
  if (![executable, entry, dataDir].every(platform === 'win32' ? win32.isAbsolute : posix.isAbsolute)
    || [executable, entry, dataDir, searchPath].some((item) => /[\p{Cc}\p{Cs}]/u.test(item))) {
    throw new Error('Invalid service path');
  }
  return [entry, 'start', '--managed', '--data-dir', dataDir];
}

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
const xml = (text: string) => text.replace(/[&<>"']/g, (char) => entities[char]);

function unitArg(text: string, command = false): string {
  const escaped = text.replace(/[%\\"]/g, (char) => char === '%' ? '%%' : '\\' + char);
  return '"' + (command ? escaped.replace(/\$/g, () => '$$') : escaped) + '"';
}

// Task Scheduler passes a Windows command line directly to Node, with no command shell.
const windowsArg = (text: string) => '"' + text.replace(/(\\*)("|$)/g, (_, slashes: string, quote: string) =>
  slashes + slashes + (quote ? '\\"' : '')) + '"';

export function renderService(platform: NodeJS.Platform, paths: ServicePaths): string {
  const args = serviceArgs(platform, paths);
  const argv = [paths.executable, ...args];
  if (platform === 'darwin') {
    return template('launchagent.plist').replace(/{{(ARGUMENTS|PATH)}}/g, (_, key: string) => key === 'PATH'
      ? xml(paths.searchPath) : argv.map((arg) => `<string>${xml(arg)}</string>`).join('\n    '));
  }
  if (platform === 'linux') {
    return template(UNIT).replace(/{{(COMMAND|PATH)}}/g, (_, key: string) => key === 'PATH'
      ? unitArg(`PATH=${paths.searchPath}`) : argv.map((arg) => unitArg(arg, true)).join(' '));
  }
  if (platform === 'win32') return args.map(windowsArg).join(' ');
  throw new Error('Unsupported service platform');
}

function command(executable: string, args: string[], input?: string): string {
  return execFileSync(executable, args, {
    encoding: 'utf8', timeout: 20_000, windowsHide: true, input,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'],
  }).trim();
}

function installed(path: string): boolean {
  try { return lstatSync(path).isFile(); } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

function writeDefinition(path: string, content: string): void {
  mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  const temp = path + '.' + randomUUID();
  writeFileSync(temp, content, { mode: 0o600, flag: 'wx' });
  try { renameSync(temp, path); } catch (error) { unlinkSync(temp); throw error; }
}

export async function manageService(operation: Operation, dataDir: string): Promise<ServiceStatus> {
  const platform = process.platform;
  const executable = process.execPath;
  const entry = fileURLToPath(new URL('../cli/index.js', import.meta.url));
  if (operation === 'install' && /[\\/]_npx[\\/]/.test(entry)) {
    throw new Error('Install a permanent copy before registering the background service.');
  }
  const agy = operation === 'install' ? await resolveAgy(undefined, childEnvironment()).catch(() => undefined) : undefined;
  const searchPath = [...new Set([dirname(executable), ...(agy ? [dirname(agy)] : []), '/usr/bin', '/bin',
    '/usr/sbin', '/sbin'])].join(':');
  const paths = { executable, entry, dataDir, searchPath };
  if (platform === 'win32') {
    const system = process.env.SystemRoot ?? 'C:\\Windows';
    const powershell = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const task = (request: object) => command(powershell,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SERVICE_SCRIPT],
      JSON.stringify(request).replace(/[^\x20-\x7e]/g, (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')));
    if (operation !== 'status') {
      task({ operation, executable, arguments: operation === 'install' ? renderService(platform, paths) : undefined });
    }
    const result = task({ operation: 'status' });
    return result === 'running' || result === 'stopped' || result === 'not installed' ? result : 'unavailable';
  }
  const home = homedir();
  if (platform === 'darwin') {
    const path = join(home, 'Library', 'LaunchAgents', LABEL + '.plist');
    const domain = `gui/${process.getuid!()}`;
    const target = `${domain}/${LABEL}`;
    const launch = (...args: string[]) => command('/bin/launchctl', args);
    const status = () => {
      try { return /^\s*state = running$/m.test(launch('print', target)) ? 'running' : 'stopped'; }
      catch { return installed(path) ? 'stopped' : 'not installed'; }
    };
    if (operation === 'status') return status();
    // Boot out only our exact label before changing the definition.
    let loaded = true;
    try { launch('print', target); } catch { loaded = false; }
    if (loaded) launch('bootout', target);
    if (operation === 'uninstall') {
      if (installed(path)) unlinkSync(path);
      return 'not installed';
    }
    writeDefinition(path, renderService(platform, paths));
    launch('enable', target);
    launch('bootstrap', domain, path);
    return status();
  }
  if (platform === 'linux') {
    const directory = process.env.XDG_CONFIG_HOME;
    const config = directory && isAbsolute(directory) ? resolve(directory) : join(home, '.config');
    const path = join(config, 'systemd', 'user', UNIT);
    const systemctl = installed('/usr/bin/systemctl') ? '/usr/bin/systemctl' : '/bin/systemctl';
    const system = (...args: string[]) => command(systemctl, ['--user', ...args]);
    const status = (): ServiceStatus => {
      try {
        const state = system('show', '--property=LoadState,ActiveState', UNIT);
        if (state.includes('LoadState=not-found')) return 'not installed';
        return /^ActiveState=active$/m.test(state) ? 'running' : 'stopped';
      } catch { return 'unavailable'; }
    };
    if (operation === 'status') return status();
    if (operation === 'uninstall') {
      if (installed(path)) {
        system('disable', '--now', UNIT);
        unlinkSync(path);
        system('daemon-reload');
      }
      return 'not installed';
    }
    writeDefinition(path, renderService(platform, paths));
    system('daemon-reload');
    system('enable', UNIT);
    system('restart', UNIT);
    return status();
  }
  return 'unavailable';
}
