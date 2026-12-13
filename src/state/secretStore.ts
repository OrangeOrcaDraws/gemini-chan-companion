import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, parse, resolve, sep } from 'node:path';
import { privateDirectory } from './db.js';

const WINDOWS = process.platform === 'win32';
const PIN_KEY = 'pairing-key';
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

export function secretDirectory(root: string): string {
  const namespace = createHash('sha256').update(root).digest('hex').slice(0, 32);
  return join(homedir(), '.secrets', 'gemini-chan-companion', namespace);
}

// The executable and command are fixed. Only stdin carries the path and DPAPI input.
const WINDOWS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$stage = 10
try {
  [Console]::InputEncoding = [Text.Encoding]::UTF8
  $req = [Console]::In.ReadToEnd() | ConvertFrom-Json
  $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  $sections = [System.Security.AccessControl.AccessControlSections]'Access, Owner'
  function Get-PrivateItem($path) {
    $script:stage = 11
    $item = Get-Item -LiteralPath $path -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Invalid path' }
    return $item
  }
  function Verify-Private($path) {
    $item = Get-PrivateItem $path
    $script:stage = 12
    $acl = $item.GetAccessControl($sections)
    $rules = $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
    if ($acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $me.Value -or
        !$acl.AreAccessRulesProtected -or $rules.Count -ne 1 -or
        $rules[0].IdentityReference.Value -ne $me.Value -or $rules[0].AccessControlType -ne 'Allow' -or
        $rules[0].FileSystemRights -ne 'FullControl') { throw 'Invalid ACL' }
  }
  function Set-Private($path, $directory) {
    $item = Get-PrivateItem $path
    $script:stage = 13
    $acl = $item.GetAccessControl($sections)
    $inheritance = if ($directory) { 'OICI' } else { '' }
    $acl.SetSecurityDescriptorSddlForm("O:$($me.Value)D:P(A;$($inheritance);FA;;;$($me.Value))", $sections)
    $item.SetAccessControl($acl)
    Verify-Private $path
  }
  if ($req.op -eq 'directory') { Set-Private $req.path $true; exit 0 }
  if ($req.op -eq 'verify') { Verify-Private $req.path; exit 0 }
  $stage = 14
  Add-Type -AssemblyName System.Security
  $scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
  if ($req.op -eq 'write') {
    $inputBytes = [Convert]::FromBase64String($req.data)
    $cipher = [System.Security.Cryptography.ProtectedData]::Protect($inputBytes, $null, $scope)
    Verify-Private ([IO.Path]::GetDirectoryName($req.path))
    $stage = 15
    $stream = [IO.File]::Open($req.path, 'CreateNew', 'Write', 'None')
    $stream.Dispose()
    Set-Private $req.path $false
    $stage = 15
    $stream = [IO.File]::Open($req.path, 'Open', 'Write', 'None')
    try { $stream.Write($cipher, 0, $cipher.Length); $stream.Flush($true) } finally { $stream.Dispose() }
  } elseif ($req.op -eq 'read') {
    Verify-Private $req.path
    $stage = 15
    $cipher = [IO.File]::ReadAllBytes($req.path)
    if ($cipher.Length -gt 16384) { throw 'Invalid secret size' }
    $stage = 14
    $plain = [System.Security.Cryptography.ProtectedData]::Unprotect($cipher, $null, $scope)
    [Console]::Write([Convert]::ToBase64String($plain))
  } else { throw 'Invalid operation' }
} catch { exit $stage }
`;

const WINDOWS_FAILURE_STAGES: Record<number, string> = {
  10: 'request', 11: 'path', 12: 'ACL verification', 13: 'ACL update', 14: 'DPAPI', 15: 'file I/O',
};

function windows(op: string, path: string, data?: string): string {
  const system = process.env.SystemRoot ?? 'C:\\Windows';
  try {
    return execFileSync(join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WINDOWS_SCRIPT, 'utf16le').toString('base64')],
      { input: JSON.stringify({ op, path, data }), encoding: 'utf8', timeout: 15_000, maxBuffer: 32_768, windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'] }).trim();
  } catch (error) {
    const status = (error as { status?: number })?.status;
    const stage = status === undefined ? undefined : WINDOWS_FAILURE_STAGES[status];
    throw new Error('Windows could not protect or open the private secret store' + (stage ? ` (${stage})` : ''));
  }
}

function verifyAncestors(directory: string): void {
  if (directory === parse(directory).root) return;
  verifyAncestors(dirname(directory));
  try {
    if (!lstatSync(directory).isDirectory()) throw new Error('Secret directories must not use symbolic links');
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

export class SecretStore {
  readonly path: string;

  constructor(directory: string) { this.path = resolve(directory); }

  #prepare(): void {
    // Keep all levels created for the application private, including a new .secrets directory.
    const directories: string[] = [this.path];
    const secretRoot = join(homedir(), '.secrets');
    const appRoot = join(secretRoot, 'gemini-chan-companion');
    const managed = this.path.startsWith(appRoot + sep);
    for (let parent = dirname(this.path); parent !== parse(parent).root; parent = dirname(parent)) {
      try {
        const info = lstatSync(parent);
        if (!info.isDirectory()) throw new Error('Secret directories must not use symbolic links');
        if (managed && parent === appRoot) {
          directories.unshift(parent);
          continue;
        }
        if (managed && parent === secretRoot && !WINDOWS
          && ((info.mode & 0o777) !== 0o700 || info.uid !== process.getuid?.())) throw new Error('Expected a 0700 secret directory');
        break;
      } catch (error) {
        if (!missing(error)) throw error;
        directories.unshift(parent);
      }
    }
    verifyAncestors(this.path);
    for (const directory of directories) {
      let exists = true;
      try { lstatSync(directory); } catch (error) {
        if (!missing(error)) throw error;
        exists = false;
      }
      privateDirectory(directory);
      if (WINDOWS) windows(exists ? 'verify' : 'directory', directory);
      else {
        const info = lstatSync(directory);
        if ((info.mode & 0o777) !== 0o700 || info.uid !== process.getuid?.()) throw new Error('Expected a 0700 secret directory');
      }
    }
  }

  #file(ref: string): string {
    if (ref !== PIN_KEY && !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(ref)) throw new Error('Invalid secret reference');
    return join(this.path, ref);
  }

  #write(ref: string, text: string): void {
    this.#prepare();
    const path = this.#file(ref);
    if (WINDOWS) {
      windows('write', path, Buffer.from(text).toString('base64'));
      return;
    }
    const fd = openSync(path, 'wx', 0o600);
    try {
      if ((fstatSync(fd).mode & 0o777) !== 0o600) throw new Error('Expected a 0600 secret file');
      writeFileSync(fd, text, 'utf8');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    const directory = openSync(this.path, constants.O_RDONLY);
    try { fsyncSync(directory); } finally { closeSync(directory); }
  }

  save(text: string): string {
    if (!text || Buffer.byteLength(text) > 4096) throw new Error('Invalid secret length');
    const ref = randomUUID();
    this.#write(ref, text);
    return ref;
  }

  read(ref: string): string {
    this.#prepare();
    const path = this.#file(ref);
    const info = lstatSync(path);
    if (!info.isFile() || info.nlink !== 1 || info.size > 16_384) throw new Error('Invalid secret file');
    if (WINDOWS) return Buffer.from(windows('read', path), 'base64').toString('utf8');
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const current = fstatSync(fd);
      if (!current.isFile() || current.nlink !== 1 || current.uid !== process.getuid?.()
        || (current.mode & 0o777) !== 0o600 || current.ino !== info.ino || current.dev !== info.dev
        || current.size > 4096) throw new Error('Expected a private 0600 secret file');
      return readFileSync(fd, 'utf8');
    } finally { closeSync(fd); }
  }

  verifyPermissions(ref: string): void {
    const path = this.#file(ref);
    verifyAncestors(this.path);
    const dir = lstatSync(this.path);
    const file = lstatSync(path);
    if (!dir.isDirectory() || !file.isFile() || file.nlink !== 1 || !file.size || file.size > (WINDOWS ? 16_384 : 4096)) {
      throw new Error('Invalid secret storage');
    }
    if (WINDOWS) {
      windows('verify', this.path);
      windows('verify', path);
    } else if ((dir.mode & 0o777) !== 0o700 || (file.mode & 0o777) !== 0o600
      || dir.uid !== process.getuid?.() || file.uid !== process.getuid?.()) {
      throw new Error('Invalid secret permissions');
    }
  }

  retire(ref: string): void {
    if (ref === PIN_KEY) throw new Error('Cannot retire the instance key');
    this.read(ref);
    unlinkSync(this.#file(ref));
  }

  pairingKey(): Buffer {
    try {
      const key = this.read(PIN_KEY);
      if (!/^[a-f\d]{64}$/.test(key)) throw new Error('Invalid instance pairing key');
      return Buffer.from(key, 'hex');
    } catch (error) {
      if (!missing(error)) throw error;
      this.#write(PIN_KEY, randomBytes(32).toString('hex'));
      return this.pairingKey();
    }
  }
}
