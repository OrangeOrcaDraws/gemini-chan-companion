import assert from 'node:assert/strict';
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { authorizeOwner, Pairing } from '../dist/core/pairing.js';
import { InstanceStore } from '../dist/state/instanceStore.js';
import { SecretStore } from '../dist/state/secretStore.js';

const bot = { platform: 'telegram', botId: '1234567', link: 'https://t.me/test_bot', tokenRef: 'fixture' };
const route = { platform: bot.platform, botId: bot.botId, senderId: '123456', dmId: '123456' };
const temp = (t, close) => {
  const dir = mkdtempSync(join(tmpdir(), 'companion-pairing-'));
  t.after(() => {
    close?.();
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
};

function fixture(t) {
  let store;
  const dir = temp(t, () => store?.close());
  store = new InstanceStore(dir);
  store.setBot(bot);
  let now = 1_000_000;
  let seq = 0;
  const pairing = new Pairing(store, Buffer.alloc(32, 5), () => now);
  return { dir, store, pairing, event: (text, senderId = route.senderId) =>
    ({ ...route, senderId, dmId: senderId, text, eventId: String(++seq), receivedAt: now }),
  advance: (milliseconds) => { now += milliseconds; } };
}

test('instance uses its shared process lock, WAL, migrations and private storage', (t) => {
  const { dir, store } = fixture(t);
  assert.equal(store.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(store.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal(store.db.prepare('PRAGMA busy_timeout').get().timeout, 3000);
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 1);
  assert.throws(() => new InstanceStore(dir), /Another companion/);
  assert.deepEqual(InstanceStore.status(dir), { platform: 'telegram', backend: undefined, bound: false });
});

test('two concurrent correct PIN attempts bind one owner and consume the code', async (t) => {
  const { store, pairing, event } = fixture(t);
  const { pin } = pairing.issue(bot);
  assert.match(pin, /^\d{6}$/);
  const row = store.db.prepare('SELECT digest, attempts FROM pairing').get();
  assert.equal(row.digest.length, 32);
  assert.equal(row.attempts, 5);
  const contenders = [event(pin), event(pin, '654321')];
  const results = await Promise.all(contenders.map((candidate) => Promise.resolve().then(() => pairing.attempt(candidate))));
  assert.equal(results.filter(Boolean).length, 1);
  assert.deepEqual({ ...store.owner() }, results[0]);
  assert.equal(store.db.prepare('SELECT * FROM pairing').get(), undefined);
  assert.equal(authorizeOwner(store, contenders[0], results[0].generation), undefined, 'consumed event must never reach the model');
});

test('PIN expiry, rate limiting, duplicate updates, five errors and regeneration', (t) => {
  const { pairing, event, advance } = fixture(t);
  const expired = pairing.issue(bot);
  advance(600_000);
  assert.equal(pairing.attempt(event(expired.pin)), undefined);
  const current = pairing.issue(bot);
  const wrong = current.pin === '111111' ? '999999' : '111111';
  const duplicate = event(wrong);
  pairing.attempt(duplicate);
  pairing.attempt(event(wrong));
  assert.equal(pairing.display().remaining, 4, 'rate-limits one sender');
  advance(1_001);
  pairing.attempt(duplicate);
  assert.equal(pairing.display().remaining, 4, 'a duplicate cannot consume an attempt');
  for (let i = 0; i < 4; i++) {
    assert.equal(pairing.attempt(event(wrong)), undefined);
    advance(1_001);
  }
  assert.equal(pairing.display().remaining, 0);
  assert.equal(pairing.attempt(event(current.pin)), undefined);
  const replacement = pairing.issue(bot);
  assert.notEqual(replacement.pin, current.pin);
  assert.equal(pairing.attempt(event(current.pin)), undefined);
  advance(1_001);
  assert.equal(pairing.attempt(event(replacement.pin)).senderId, route.senderId);
});

test('manual binding rejects other routes and old generations and survives restart', (t) => {
  const dir = temp(t);
  let store = new InstanceStore(dir);
  const event = { ...route, receivedAt: 2_000, text: 'hello', eventId: 'evt' };
  let generation;
  try {
    store.setBot(bot);
    const pairing = new Pairing(store, Buffer.alloc(32, 5), () => 1_000);
    assert.throws(() => pairing.manual({ ...route, senderId: '0' }));
    generation = pairing.manual(route).generation;
  } finally { store.close(); }
  store = new InstanceStore(dir);
  try {
    assert.equal(InstanceStore.status(dir).bound, true);
    assert.equal(authorizeOwner(store, event, generation).senderId, route.senderId);
    for (const candidate of [{ senderId: '654321' }, { dmId: '654321' }, { botId: '654321' },
      { sentAt: 0 }, { receivedAt: 0 }]) assert.equal(authorizeOwner(store, { ...event, ...candidate }, generation), undefined);
    store.unbind();
    const rebound = new Pairing(store, Buffer.alloc(32, 5), () => 1_000).manual(route);
    assert.ok(rebound.generation > generation);
    assert.equal(authorizeOwner(store, event, generation), undefined);
    assert.equal(authorizeOwner(store, event, rebound.generation).generation, rebound.generation);
  } finally { store.close(); }
});

test('Unix secret store uses exclusive private files, forbids wide permissions and refuses symlinks', {
  skip: process.platform === 'win32',
}, (t) => {
  const dir = temp(t);
  // macOS tmpdir may be reached through /var; the vault accepts only real path components.
  const path = join(process.platform === 'darwin' && dir.startsWith('/var/') ? '/private' + dir : dir, 'secrets');
  const vault = new SecretStore(path);
  const ref = vault.save('fake-private-key-18');
  assert.equal(lstatSync(path).mode & 0o777, 0o700);
  const file = join(path, ref);
  assert.equal(lstatSync(file).mode & 0o777, 0o600);
  assert.equal(readFileSync(file, 'utf8'), 'fake-private-key-18');
  assert.deepEqual(vault.pairingKey(), new SecretStore(path).pairingKey());
  chmodSync(file, 0o644);
  assert.throws(() => vault.read(ref), /0600/);
  const symlink = '01020304-0000-0000-0000-010203040506';
  symlinkSync(file, join(path, symlink));
  assert.throws(() => vault.read(symlink));
  writeFileSync(join(dir, 'target'), 'content');
  symlinkSync(path, join(dir, 'linked'));
  assert.throws(() => new SecretStore(join(dir, 'linked')).save('different-token'), /symbolic links/);
  chmodSync(path, 0o755);
  assert.throws(() => vault.save('different-token'), /private data directory/);
});

test('Windows secret store round-trips DPAPI on a Unicode path and rejects an inherited ACL', {
  skip: process.platform !== 'win32',
}, (t) => {
  const dir = temp(t);
  const path = join(dir, '私有凭据');
  const vault = new SecretStore(path);
  const secret = 'fake-private-key-18';
  const ref = vault.save(secret);
  const file = join(path, ref);
  const protectedBytes = readFileSync(file);
  assert.ok(!protectedBytes.includes(Buffer.from(secret)));
  assert.equal(new SecretStore(path).read(ref), secret);
  vault.verifyPermissions(ref);
  assert.deepEqual(vault.pairingKey(), new SecretStore(path).pairingKey());

  const copyRef = '01020304-0000-0000-0000-010203040506';
  writeFileSync(join(path, copyRef), protectedBytes);
  assert.throws(() => vault.verifyPermissions(copyRef), /ACL verification/);
  assert.throws(() => vault.read(copyRef), /ACL verification/);
});
