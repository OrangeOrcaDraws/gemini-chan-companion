import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { UpdateManager } from '../dist/setup/updates.js';

const repo = 'OrangeOrcaDraws/gemini-chan-companion';
const releases = `https://github.com/${repo}/releases`;
const bytes = Buffer.from('a fake release download');
const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');

function release(version, overrides = {}) {
  const name = `gemini-chan-companion-${version}.tgz`;
  return {
    tag_name: 'v' + version, draft: false, prerelease: false,
    assets: [{ name, size: bytes.length, state: 'uploaded', digest, browser_download_url: `${releases}/download/v${version}/${name}` }],
    ...overrides,
  };
}

function put(path, bytes) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}

function fixture(t, { version = '0.1.1', fetcher, location = 'checkout' } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'Gemi chan 更新 ')));
  const dir = join(root, 'profile');
  const prefix = join(root, 'installation prefix');
  const windows = process.platform === 'win32';
  const modules = join(prefix, ...(windows ? [] : ['lib']), 'node_modules');
  const installed = join(modules, 'gemini-chan-companion');
  const folder = location === 'global' ? installed : join(root, 'checkout');
  const packageFile = join(folder, 'package.json');
  put(packageFile, JSON.stringify({ name: 'gemini-chan-companion', version }));
  put(join(dir, 'memory.txt'), 'companion memory');
  if (location !== 'checkout') {
    const entry = join(folder, 'dist', 'cli', 'index.js');
    put(entry, '');
    if (location === 'link') {
      mkdirSync(modules, { recursive: true });
      symlinkSync(folder, installed, windows ? 'junction' : 'dir');
    }
    if (windows) put(join(prefix, 'gemini-chan-companion.cmd'), '');
    else {
      mkdirSync(join(prefix, 'bin'), { recursive: true });
      symlinkSync(entry, join(prefix, 'bin', 'gemini-chan-companion'));
    }
  }
  let preferences = { automaticChecks: true, automaticInstall: false };
  const store = { updatePreferences: () => preferences, setUpdatePreferences: (value) => { preferences = value; } };
  const manager = new UpdateManager({ dataDir: dir, packageFile: location === 'link' ? join(installed, 'package.json') : packageFile,
    store, fetcher: fetcher ?? (async () => Response.json([])) });
  t.after(async () => {
    await manager.close();
    rmSync(root, { force: true, recursive: true });
  });
  return { manager, dir, packageFile };
}

async function settled(manager) {
  for (let turn = 0; turn < 300 && manager.status().phase; turn++) await delay(10);
  assert.equal(manager.status().phase, undefined);
}

test('previews, drafts and SemVer ordering are handled across release channels', async (t) => {
  const data = [
    release('2.0.0', { draft: true }), release('1.3.0', { prerelease: true }),
    release('1.3.0-rc.12', { prerelease: true }), release('1.4.0-rc.03'),
    release('1.3.0\n'), release('1.2.0'), release('1.2.0+other'), release('01.4.0'),
  ];
  const fetcher = async (url, init) => {
    assert.equal(url, `https://api.github.com/repos/${repo}/releases?per_page=30`);
    assert.equal(init.redirect, 'error');
    return Response.json(data);
  };
  const stable = fixture(t, { version: '1.1.0', fetcher }).manager;
  const preview = fixture(t, { fetcher }).manager;
  await Promise.all([stable.check(), preview.check()]);
  assert.equal(stable.status().available.version, '1.2.0');
  assert.equal(preview.status().available.version, '1.3.0');
  const suffix = fixture(t, {
    version: '1.0.0-rc.2',
    fetcher: async () => Response.json([release('1.0.0-rc.10'), release('1.0.0-rc.9'), release('1.0.0-rc.1')]),
  }).manager;
  await suffix.check();
  assert.equal(suffix.status().available.version, '1.0.0-rc.10');
});

test('startup checks respect preferences, deduplicate work and retain dismissals by version', async (t) => {
  let visits = 0;
  let candidate = '0.1.10';
  const fetcher = async () => {
    visits++;
    return Response.json([release(candidate, { prerelease: true })]);
  };
  const { manager } = fixture(t, { fetcher });
  assert.equal(manager.status().automaticChecks, true);
  assert.equal(manager.status().automaticInstall, false);
  manager.setPreferences(false, false);
  manager.start(() => {});
  assert.equal(visits, 0);
  await Promise.all([manager.check(), manager.check()]);
  assert.equal(visits, 1);
  assert.equal(manager.dismiss('0.1.9'), false);
  assert.equal(manager.dismiss(candidate), true);
  await manager.check();
  assert.equal(manager.status().dismissed, true);
  candidate = '0.1.11';
  manager.setPreferences(true, false);
  await settled(manager);
  assert.equal(visits, 3);
  assert.equal(manager.status().available.version, candidate);
  assert.equal(manager.status().dismissed, false);
});

test('source checkouts and npm links can check releases but never overwrite files', async (t) => {
  const fetcher = async () => Response.json([release('0.1.2')]);
  for (const location of ['checkout', 'link']) {
    const { manager } = fixture(t, { location, fetcher });
    await manager.check();
    assert.equal(manager.status().canInstall, false);
    assert.equal(manager.status().available.installable, false);
    assert.equal(manager.install(), false);
  }
});

test('untrusted release assets and oversized metadata cannot be installed', async (t) => {
  const invalid = release('0.2.0');
  invalid.assets[0].browser_download_url = 'https://example.com/package.tgz';
  let response = () => Response.json([invalid]);
  const { manager } = fixture(t, { location: 'global', fetcher: async () => response() });
  assert.equal(manager.status().canInstall, true);
  await manager.check();
  assert.equal(manager.status().available.installable, false);
  delete invalid.assets[0].digest;
  invalid.assets[0].browser_download_url = release('0.2.0').assets[0].browser_download_url;
  await manager.check();
  assert.equal(manager.status().available.installable, false);
  response = () => new Response('[]', { headers: { 'content-length': '2097153' } });
  await manager.check();
  assert.match(manager.status().error, /Could not check/);
});

test('updates reject a wrong digest, excess bytes and redirects outside GitHub', async (t) => {
  let send = () => new Response(Buffer.alloc(bytes.length));
  let fetched = 0;
  const { manager, dir, packageFile } = fixture(t, {
    location: 'global',
    fetcher: async (url, init) => {
      if (url.startsWith('https://api.github.com/')) return Response.json([release('0.1.2')]);
      assert.equal(init.redirect, 'manual');
      fetched++;
      return send();
    },
  });
  await manager.check();
  for (const response of [
    () => new Response(Buffer.alloc(bytes.length)),
    () => new Response(Buffer.alloc(bytes.length + 1)),
    () => Response.redirect('https://example.com/package.tgz'),
  ]) {
    send = response;
    assert.equal(manager.install(), true);
    assert.equal(manager.install(), false);
    await settled(manager);
    assert.match(manager.status().error, /Could not install/);
  }
  assert.equal(fetched, 3);
  assert.equal(JSON.parse(readFileSync(packageFile, 'utf8')).version, '0.1.1');
  assert.equal(readFileSync(join(dir, 'memory.txt'), 'utf8'), 'companion memory');
});
