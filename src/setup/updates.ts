import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { childEnvironment } from '../backends/agyIsolation.mjs';
import { record } from '../core/text.js';
import { acquireWriter } from '../state/db.js';
import type { InstanceStore } from '../state/instanceStore.js';

const NAME = 'gemini-chan-companion';
const REPO = 'OrangeOrcaDraws/' + NAME;
const RELEASES = 'https://github.com/' + REPO + '/releases';
const PACKAGE = fileURLToPath(new URL('../../package.json', import.meta.url));
const MAX_METADATA = 2 * 1024 * 1024;
const MAX_PACKAGE = 32 * 1024 * 1024;
const DAY = 86_400_000;
const call = promisify(execFile);
const UPDATE_HOSTS = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com']);

type Version = { numbers: bigint[]; preview: string[] };
type PackageAsset = { url: string; digest: string; size: number };
type Release = { version: string; parsed: Version; url: string; asset?: PackageAsset };
type Installation = { prefix: string; modules: string; npm: string };

function version(value: unknown): Version | undefined {
  if (typeof value !== 'string' || value.length > 100) return;
  const match = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value);
  if (!match || match[0] !== value) return;
  const preview = match[4]?.split('.') ?? [];
  if (preview.some((part) => /^0\d+$/.test(part))) return;
  return { numbers: match.slice(1, 4).map(BigInt), preview };
}

const usesPreviews = (value: Version) => value.numbers[0] === 0n || value.preview.length > 0;

function compare(left: Version, right: Version): number {
  for (let index = 0; index < 3; index++) {
    if (left.numbers[index] !== right.numbers[index]) return left.numbers[index] > right.numbers[index] ? 1 : -1;
  }
  if (!left.preview.length || !right.preview.length) return Number(!left.preview.length) - Number(!right.preview.length);
  for (let index = 0; index < Math.min(left.preview.length, right.preview.length); index++) {
    const a = left.preview[index];
    const b = right.preview[index];
    if (a === b) continue;
    const numericA = /^\d+$/.test(a);
    const numericB = /^\d+$/.test(b);
    if (numericA && numericB) return BigInt(a) > BigInt(b) ? 1 : -1;
    if (numericA !== numericB) return numericA ? -1 : 1;
    return a > b ? 1 : -1;
  }
  return left.preview.length - right.preview.length;
}

function matchingAsset(assets: unknown, tag: string, version: string): PackageAsset | undefined {
  if (!Array.isArray(assets)) return;
  const filename = `${NAME}-${version}.tgz`;
  const exact = assets.filter((asset) => record(asset) && asset.name === filename);
  if (exact.length !== 1) return;
  const asset = exact[0];
  const url = `${RELEASES}/download/${encodeURIComponent(tag)}/${encodeURIComponent(filename)}`;
  if (asset.state !== 'uploaded' || ![url, decodeURIComponent(url)].includes(asset.browser_download_url)
    || typeof asset.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/i.test(asset.digest)
    || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > MAX_PACKAGE) return;
  return { url, digest: asset.digest.slice(7).toLowerCase(), size: asset.size };
}

function newestRelease(value: unknown, installed: Version, previewChannel: boolean): Release | undefined {
  if (!Array.isArray(value)) throw new Error('Unexpected releases response.');
  let latest: Release | undefined;
  for (const release of value) {
    if (!record(release) || release.draft !== false || typeof release.prerelease !== 'boolean'
      || typeof release.tag_name !== 'string' || !release.tag_name.startsWith('v')) continue;
    const tag = release.tag_name;
    const name = tag.slice(1);
    const parsed = version(name);
    if (!parsed || (!previewChannel && (release.prerelease || parsed.preview.length))
      || compare(parsed, latest?.parsed ?? installed) <= 0) continue;
    latest = { version: name, parsed, url: `${RELEASES}/tag/${encodeURIComponent(tag)}`,
      asset: matchingAsset(release.assets, tag, name) };
  }
  return latest;
}

async function limitedBody(response: Response, limit: number): Promise<Buffer> {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new Error('Unexpected response or download size.');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > limit) throw new Error('Download too large.');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function download(asset: PackageAsset, fetcher: typeof fetch, lifetime: AbortSignal): Promise<Buffer> {
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(60_000)]);
  const options = { signal, redirect: 'manual' } as const;
  let response = await fetcher(asset.url, options);
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    await response.body?.cancel();
    const target = new URL(response.headers.get('location') ?? '', asset.url);
    if (target.protocol !== 'https:' || target.port || target.username || target.password
      || !UPDATE_HOSTS.has(target.hostname)) throw new Error('Unexpected download host.');
    response = await fetcher(target, options);
  }
  const bytes = await limitedBody(response, asset.size);
  if (bytes.length !== asset.size || createHash('sha256').update(bytes).digest('hex') !== asset.digest) {
    throw new Error('Invalid update digest.');
  }
  return bytes;
}

function readPackage(path: string) {
  const manifest: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!record(manifest) || manifest.name !== NAME || typeof manifest.version !== 'string' || !version(manifest.version)) {
    throw new Error('Invalid installed package.');
  }
  return manifest.version;
}

function npmPath(prefix: string, modules: string): string | undefined {
  const executableDir = dirname(process.execPath);
  const search = [executableDir, ...((childEnvironment().PATH ?? '').split(delimiter).filter(isAbsolute))];
  const candidates = process.platform === 'win32'
    ? search.map((path) => join(path, 'node_modules', 'npm', 'bin', 'npm-cli.js'))
    : search.map((path) => join(path, 'npm'));
  candidates.push(join(modules, 'npm', 'bin', 'npm-cli.js'), join(prefix, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  for (const candidate of candidates) {
    try {
      const resolved = realpathSync(candidate);
      if (basename(resolved) === 'npm-cli.js' && lstatSync(resolved).isFile()) return resolved;
    } catch { /* Try the next npm location. */ }
  }
}

function installation(packageFile: string, dataDir: string): Installation | undefined {
  try {
    const root = dirname(packageFile);
    const modules = dirname(root);
    const next = dirname(modules);
    const windows = process.platform === 'win32';
    if (basename(root) !== NAME || basename(modules) !== 'node_modules' || (!windows && basename(next) !== 'lib')
      || !lstatSync(root).isDirectory() || realpathSync(root) !== root || lstatSync(join(root, '.git'), { throwIfNoEntry: false })
      || root.split(sep).includes('_npx')) return;
    const prefix = windows ? next : dirname(next);
    const entry = join(root, 'dist', 'cli', 'index.js');
    if (!lstatSync(entry).isFile()) return;
    const bin = join(prefix, ...(windows ? [NAME + '.cmd'] : ['bin', NAME]));
    if (windows ? !lstatSync(bin).isFile() : realpathSync(bin) !== entry) return;
    const profile = relative(root, realpathSync(dataDir));
    if (!profile || (!isAbsolute(profile) && profile !== '..' && !profile.startsWith('..' + sep))) return;
    const npm = npmPath(prefix, modules);
    if (npm) return { prefix, modules, npm };
  } catch { /* Local checkouts, npm links and incomplete installs cannot update themselves. */ }
}

const noun = (phase?: 'checking' | 'installing') => phase === 'checking' ? 'check for updates' : 'install the update';

export class UpdateManager {
  readonly #package: string;
  readonly #dataDir: string;
  readonly #currentVersion: string;
  readonly #current: Version;
  readonly #store: Pick<InstanceStore, 'updatePreferences' | 'setUpdatePreferences'>;
  readonly #installation?: Installation;
  readonly #fetcher: typeof fetch;
  readonly #log: (message: string) => void;
  readonly #lifetime = new AbortController();
  #available?: Release;
  #installedVersion?: string;
  #timer?: NodeJS.Timeout;
  #onChecked?: () => void;
  #task?: Promise<void>;
  #phase?: 'checking' | 'installing';
  #checkedAt?: number;
  #error?: string;

  constructor(options: {
    dataDir: string; store: Pick<InstanceStore, 'updatePreferences' | 'setUpdatePreferences'>;
    fetcher?: typeof fetch; log?: (message: string) => void; packageFile?: string;
  }) {
    this.#store = options.store;
    this.#dataDir = options.dataDir;
    this.#package = options.packageFile ?? PACKAGE;
    this.#currentVersion = readPackage(this.#package);
    this.#current = version(this.#currentVersion)!;
    this.#installation = installation(this.#package, options.dataDir);
    this.#fetcher = options.fetcher ?? fetch;
    this.#log = options.log ?? (() => {});
  }

  status() {
    const prefs = this.#store.updatePreferences();
    const release = this.#available;
    return {
      currentVersion: this.#currentVersion,
      previewChannel: usesPreviews(version(this.#installedVersion) ?? this.#current),
      automaticChecks: prefs.automaticChecks, automaticInstall: prefs.automaticInstall,
      available: release && { version: release.version, url: release.url, installable: Boolean(release.asset && this.#installation) },
      dismissed: Boolean(release && prefs.dismissedVersion === release.version),
      canInstall: Boolean(this.#installation),
      checkedAt: this.#checkedAt, error: this.#error, phase: this.#phase, installedVersion: this.#installedVersion,
    };
  }

  setPreferences(automaticChecks: boolean, automaticInstall: boolean) {
    const prefs = this.#store.updatePreferences();
    this.#store.setUpdatePreferences({ ...prefs, automaticChecks, automaticInstall });
    if (automaticChecks && (!prefs.automaticChecks || (automaticInstall && !prefs.automaticInstall))) {
      void this.check(true).then(() => this.#onChecked?.());
    }
  }

  dismiss(version: string): boolean {
    if (version !== this.#available?.version) return false;
    this.#store.setUpdatePreferences({ ...this.#store.updatePreferences(), dismissedVersion: version });
    return true;
  }

  start(onChecked: () => void) {
    if (this.#timer || this.#lifetime.signal.aborted) return;
    this.#onChecked = onChecked;
    const check = () => {
      if (this.#store.updatePreferences().automaticChecks) void this.check(true).then(onChecked);
      this.#timer = setTimeout(check, DAY);
      this.#timer.unref();
    };
    check();
  }

  check(automatic = false): Promise<void> {
    return this.#run('checking', async () => {
      if (automatic && !this.#store.updatePreferences().automaticChecks) return;
      const signal = AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(12_000)]);
      const response = await this.#fetcher(`https://api.github.com/repos/${REPO}/releases?per_page=30`, {
        headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
        redirect: 'error', signal,
      });
      const json: unknown = JSON.parse((await limitedBody(response, MAX_METADATA)).toString('utf8'));
      const installed = this.#diskVersion();
      this.#available = newestRelease(json, installed, usesPreviews(installed));
      this.#checkedAt = Date.now();
      const prefs = this.#store.updatePreferences();
      if (automatic && prefs.automaticChecks && prefs.automaticInstall && this.#available?.asset && this.#installation
        && prefs.dismissedVersion !== this.#available.version) {
        this.#phase = 'installing';
        await this.#install(this.#available, true);
      }
    });
  }

  install(): boolean {
    if (this.#task || !this.#installation || !this.#available?.asset || this.#lifetime.signal.aborted) return false;
    const release = this.#available;
    void this.#run('installing', () => this.#install(release, false));
    return true;
  }

  #run(phase: 'checking' | 'installing', work: () => Promise<void>): Promise<void> {
    if (this.#lifetime.signal.aborted) return Promise.resolve();
    if (this.#task) return this.#task;
    this.#phase = phase;
    this.#error = undefined;
    return this.#task = work().catch(() => {
      if (!this.#lifetime.signal.aborted) {
        this.#error = `Could not ${noun(this.#phase)}. Try again or open GitHub Releases.`;
        this.#log('Companion update: ' + this.#error + '\n');
      }
    }).finally(() => {
      this.#phase = undefined;
      this.#task = undefined;
    });
  }

  #diskVersion(): Version {
    if (!this.#installation) return this.#current;
    const diskVersion = readPackage(this.#package);
    const parsed = version(diskVersion)!;
    if (compare(parsed, this.#current) > 0) this.#installedVersion = diskVersion;
    return compare(parsed, this.#current) >= 0 ? parsed : this.#current;
  }

  async #install(release: Release, automatic: boolean): Promise<void> {
    const asset = release.asset!;
    const target = this.#installation!;
    await access(target.modules, constants.W_OK);
    const lock = acquireWriter(join(target.modules, '.gemini-chan-companion-update.sqlite'));
    try {
      if (compare(release.parsed, this.#diskVersion()) > 0) {
        const bytes = await download(asset, this.#fetcher, this.#lifetime.signal);
        this.#lifetime.signal.throwIfAborted();
        const wantsUpdate = () => {
          const prefs = this.#store.updatePreferences();
          return !automatic || (prefs.automaticChecks && prefs.automaticInstall && prefs.dismissedVersion !== release.version);
        };
        if (!wantsUpdate()) return;
        const temp = await mkdtemp(join(tmpdir(), NAME + '-update-'));
        try {
          const archive = join(temp, NAME + '.tgz');
          await writeFile(archive, bytes, { flag: 'wx', mode: 0o600 });
          const npm = (args: string[]) => call(process.execPath, [target.npm, ...args], {
            env: childEnvironment(), encoding: 'utf8', timeout: 120_000, windowsHide: true, maxBuffer: 2 * 1024 * 1024,
          });
          const flags = ['--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier', '--fetch-retries=0', '--fetch-timeout=25000'];
          const packed = await npm(['pack', '--dry-run', '--json', ...flags, '--', archive]);
          const [manifest] = JSON.parse(packed.stdout);
          if (manifest?.name !== NAME || manifest?.version !== release.version) throw new Error('Unexpected package identity.');
          this.#lifetime.signal.throwIfAborted();
          if (!wantsUpdate()) return;
          if (!installation(this.#package, this.#dataDir)) throw new Error('Install location changed.');
          await npm(['install', '--global', '--prefix', target.prefix, ...flags, '--', archive]);
          if (readPackage(this.#package) !== release.version) throw new Error('Installed version mismatch.');
        } finally {
          await rm(temp, { force: true, recursive: true });
        }
      }
      this.#diskVersion();
      this.#available = undefined;
      this.#log(`Companion update v${this.#installedVersion} installed. It takes effect on the next start.\n`);
    } finally {
      lock.close();
    }
  }

  close(): Promise<void> {
    clearTimeout(this.#timer);
    this.#lifetime.abort();
    return this.#task ?? Promise.resolve();
  }
}
