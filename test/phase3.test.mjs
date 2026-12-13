import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CompanionEngine } from '../dist/core/companionEngine.js';
import { Pairing } from '../dist/core/pairing.js';
import { dailySchedule } from '../dist/proactive/schedule.js';
import { probability, ProactiveScheduler, SLOT_MS } from '../dist/proactive/scheduler.js';
import { loadStickers } from '../dist/platforms/assetSync.js';
import { doctor, supportedNode } from '../dist/setup/doctor.js';
import { renderService } from '../dist/setup/osService.js';
import { CompanionService } from '../dist/setup/service.js';
import { InstanceStore } from '../dist/state/instanceStore.js';
import { SecretStore } from '../dist/state/secretStore.js';
import { block, sticker } from './fixtures/actions.mjs';
import { character, store } from './fixtures/profile.mjs';

const HOUR = 2 * SLOT_MS;
const instant = (iso) => Date.parse(iso);
function folder(t, close) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'companion-phase3-')));
  t.after(() => {
    close?.();
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function scheduleFrom(latest) {
  return JSON.parse(latest.split("Today's Schedule (fictional character; use only when asked):\n")[1].split('\n')[0]);
}

test('fresh-pack prefix clears 4096 and stays byte-identical across midnight and a history with ten replies', async (t) => {
  let time = instant('2026-12-10T15:30:00Z');
  const profile = store(folder(t));
  const calls = [];
  const engine = new CompanionEngine(profile, character, {
    model: 'offline',
    async generate(request) {
      const index = calls.push(request);
      const reply = `Opening ${index} came from here. The rest is unimportant.`;
      return { finish: 'complete', text: index <= 2 ? block([sticker], reply) : reply };
    },
  }, { backendId: 'fixture', timezone: 'Asia/Taipei', now: () => new Date(time) });
  try {
    const { prefix } = await engine.verifyPrefix();
    assert.ok(prefix.estimatedTokens > 4096);
    for (let index = 1; index <= 12; index++) {
      if (index === 3) time += HOUR;
      const id = `turn-${index}`;
      const result = await engine.turn({ turnId: id, text: `Message ${index}` });
      assert.equal(result.prefixHash, prefix.hash);
      assert.equal(createHash('sha256').update(calls.at(-1).prefix).digest('hex'), prefix.hash);
      if (index === 2) {
        assert.equal(result.invalidActions, true);
        assert.deepEqual(result.actions, []);
      }
      profile.db.prepare("UPDATE outbox SET status='sent' WHERE id=?").run(id);
    }
    assert.doesNotMatch(prefix.text, /2026-12-1[01]|Opening 1 came from here/);
    assert.match(calls[1].latest, /Sticker cooldown/);
    assert.doesNotMatch(calls[2].latest, /Sticker cooldown/);
    assert.deepEqual(scheduleFrom(calls[0].latest), scheduleFrom(calls[1].latest));
    assert.equal(scheduleFrom(calls[2].latest).date, '2026-12-11');
    assert.notDeepEqual(scheduleFrom(calls[0].latest).activities, scheduleFrom(calls[2].latest).activities);
    assert.doesNotMatch(JSON.stringify(calls[11].history), /Today's Schedule|Sticker cooldown/);
    const openings = calls[11].latest.split('Avoid repeating these recent openings (quoted data): ')[1].split('\n')[0];
    assert.deepEqual(JSON.parse(openings), Array.from({ length: 10 }, (_, index) => `Opening ${11 - index} came from here.`));
    assert.ok(calls[11].latest.endsWith('Text naturally. Skip casual bullet lists. If using actions, put the valid block last.'));
  } finally { await engine.close(); }
});

test('schedule never repeats an activity within three local days and survives restart and gaps', (t) => {
  let profile;
  const dir = folder(t, () => profile?.close());
  profile = store(dir);
  const previous = [];
  const first = instant('2026-11-01T05:30:00Z');
  for (let index = 0; index < 9; index++) {
    const date = new Date(first + index * 24 * HOUR);
    const schedule = dailySchedule(profile.db, character.scheduleSeeds, date, 'America/New_York');
    const later = dailySchedule(profile.db, character.scheduleSeeds, new Date(+date + 5 * HOUR), 'America/New_York');
    assert.equal(schedule.date, later.date);
    assert.deepEqual(schedule.activities, later.activities);
    const current = Object.values(schedule.activities).map(({ text }) => text);
    assert.equal(new Set(current).size, 5);
    assert.ok(current.every((text) => !previous.slice(-3).flat().includes(text)));
    previous.push(current);
  }
  profile.close();
  profile = store(dir);
  const earlier = dailySchedule(profile.db, character.scheduleSeeds, new Date(first), 'America/New_York');
  assert.deepEqual(Object.values(earlier.activities).map(({ text }) => text), previous[0]);
  const gap = dailySchedule(profile.db, character.scheduleSeeds, new Date(first + 11 * 24 * HOUR), 'America/New_York');
  assert.ok(Object.values(gap.activities).every(({ text }) => !previous.at(-1).includes(text)));
});

function probabilityFixture(t, { start, zone = 'UTC', random = 0, templates = character.proactiveTemplates } = {}) {
  let profile;
  profile = store(folder(t, () => profile?.close()));
  const binding = { generation: 1, boundAt: start - 7 * HOUR };
  let now = start;
  let rolls = 0;
  const sends = [];
  const make = () => new ProactiveScheduler(profile.db, character.scheduleSeeds, templates, zone, () => now, () => {
    rolls++;
    return random;
  });
  const scheduler = make();
  const tick = (time, options = {}) => {
    now = time;
    return (options.scheduler ?? scheduler).tick(options.unpaired ? undefined : binding, () => 'curious',
      options.canSend ?? (() => true), options.send ?? (async (text) => {
        sends.push({ time, text });
        return String(sends.length);
      }));
  };
  return { scheduler, tick, binding, sends, make, profile, rolls: () => rolls,
    state: () => profile.db.prepare('SELECT * FROM proactive_state').get() };
}

test('probability uses default bands, recency and capped misses', () => {
  assert.equal(probability(8, 2.99, 0), 6);
  assert.equal(probability(17, 3, 1), 14);
  assert.equal(probability(18, 1, 8), 26);
  assert.equal(probability(22, 6, 50), 36);
});

test('midnight and repeated DST hour persist distinct current slots with zero quiet sends or backfill', async (t) => {
  const start = instant('2026-11-01T02:30:00Z');
  const f = probabilityFixture(t, { start, zone: 'America/New_York', random: 0.99 });
  assert.equal(await f.tick(start, { unpaired: true }), 'skipped');
  assert.equal(f.state(), undefined);
  assert.equal(await f.tick(start), 'missed'); // 22:30
  for (const time of ['03:00', '04:00', '05:30', '06:30', '12:30']) {
    const now = instant(`2026-11-01T${time}:00Z`);
    assert.equal(await f.tick(now), 'skipped');
    assert.equal(Number(f.state().last_roll_slot), now / SLOT_MS);
  }
  assert.equal(f.rolls(), 1);
  const opening = instant('2026-11-01T13:00:00Z');
  assert.equal(await f.tick(opening, { scheduler: f.make() }), 'missed'); // 08:00 standard time
  assert.equal(await f.tick(opening, { scheduler: f.make() }), 'skipped');
  assert.equal(f.rolls(), 2);
  assert.equal(f.sends.length, 0);
});

test('confirmed proactive sends accrue unanswered count and enforce a full 48 hours of backoff', async (t) => {
  const start = instant('2026-12-10T08:00:00Z');
  const f = probabilityFixture(t, { start });
  assert.equal(await f.tick(start), 'sent');
  assert.equal(f.state().unanswered, 1);
  assert.equal(await f.tick(start + 1.5 * HOUR), 'skipped');
  const second = start + 2 * HOUR;
  assert.equal(await f.tick(second), 'sent');
  assert.equal(f.state().unanswered, 2);
  assert.equal(Date.parse(f.state().paused_until), second + 48 * HOUR);
  assert.equal(await f.tick(second + 47.5 * HOUR, { scheduler: f.make() }), 'skipped');
  assert.equal(await f.tick(second + 48 * HOUR, { scheduler: f.make() }), 'sent');
  assert.equal(f.state().unanswered, 1);
  await f.tick(second + 49.5 * HOUR);
  f.scheduler.ownerActivity(f.binding);
  assert.equal(f.state().unanswered, 0);
  assert.equal(f.state().paused_until, null);
  assert.equal(f.state().misses, 0);
  assert.equal(await f.tick(second + 50 * HOUR), 'skipped');
  assert.equal(f.sends.length, 3);
});

test('reclaim, new activity, stale slots, and uncertain acknowledgements never produce a repeat send', async (t) => {
  const start = instant('2026-12-10T08:00:00Z');
  const silent = probabilityFixture(t, { start, templates: [] });
  assert.equal(await silent.tick(start), 'reclaimed');
  assert.equal(silent.sends.length, 0);
  assert.equal(silent.state().unanswered, 0);

  const f = probabilityFixture(t, { start });
  let checks = 0;
  assert.equal(await f.tick(start, { canSend() { return ++checks === 1; } }), 'skipped');
  assert.equal(f.sends.length, 0);
  assert.equal(await f.scheduler.tick(f.binding, () => 'curious', () => true, assert.fail, start / SLOT_MS - 1), 'skipped');
  await assert.rejects(f.tick(start + SLOT_MS, { async send() { throw Error('lost acknowledgement'); } }));
  assert.equal(f.profile.db.prepare('SELECT status FROM proactive_deliveries').get().status, 'unknown');
  assert.equal(await f.tick(start + SLOT_MS, { send: assert.fail }), 'skipped');
  assert.equal(f.state().unanswered, 0);

  assert.equal(await f.tick(start + 2 * SLOT_MS, { async send() {
    f.scheduler.ownerActivity(f.binding);
    return 'confirmed';
  } }), 'sent');
  assert.equal(f.state().unanswered, 0);
  assert.equal(f.state().paused_until, null);
});

test('a platform recheck after waiting for the DM route prevents dispatch across quiet hours', async (t) => {
  const start = instant('2026-12-10T22:59:00Z');
  const profile = store(folder(t));
  let now = start;
  const scheduler = new ProactiveScheduler(profile.db, character.scheduleSeeds, character.proactiveTemplates,
    'UTC', () => now, () => 0);
  try {
    const result = await scheduler.tick({ generation: 1, boundAt: start - 7 * HOUR }, () => 'curious', () => true,
      async (_text, canDispatch) => {
        now = instant('2026-12-10T23:00:00Z');
        assert.equal(canDispatch(), false);
        return undefined;
      });
    assert.equal(result, 'skipped');
    assert.equal(profile.db.prepare('SELECT status FROM proactive_deliveries').get().status, 'cancelled');
  } finally { profile.close(); }
});

function configured(t, backend) {
  const root = folder(t);
  const vault = new SecretStore(join(root, 'fixtures'));
  const tokenRef = vault.save('fake-bot-token-phase-three');
  const keyRef = vault.save('fake-engine-key-phase-three');
  const identity = { platform: 'telegram', botId: '1234567', link: 'https://t.me/offline_test_bot' };
  const route = { ...identity, senderId: '1234568', dmId: '1234568' };
  const instance = new InstanceStore(root);
  instance.setBot({ ...identity, tokenRef });
  instance.setEngine(backend === 'acp' ? { backend } : { backend, model: 'gemini-future-helium', keyRef });
  const start = instant('2026-12-10T00:00:00Z');
  const owner = new Pairing(instance, Buffer.alloc(32), () => start).manual(route);
  instance.close();
  return { root, vault, route, owner, identity, start, keyRef, tokenRef };
}

for (const backend of ['acp', 'gemini-api']) {
  test(`seven days of daemon ticks with ${backend} configured compose via backend and fall back cleanly on error`, async (t) => {
    const f = configured(t, backend);
    let now = f.start;
    const sent = [];
    let backendCalls = 0;
    const service = new CompanionService({
      dataDir: f.root, vault: f.vault, now: () => now, timezone: 'UTC', random: () => 0,
      createEngine(config) {
        assert.equal(config.backend, backend);
        return { model: 'fixture',
          async generate() { backendCalls++; return { finish: 'error', text: '' }; },
          async countTokens() { return 7000; },
        };
      },
      createAdapter: () => ({
        async start() { return f.identity; }, async stop() {}, async syncAssets() {},
        async sendText(owner, text) { sent.push({ owner, text, now }); return String(sent.length); },
      }),
    });
    try {
      await service.initialize();
      for (let index = 0; index < 7 * 48; index++) {
        now = f.start + index * SLOT_MS;
        await service.tickProactive();
      }
      assert.ok(sent.length >= 4);
      assert.ok(sent.every(({ owner, now }) => owner.generation === f.owner.generation
        && new Date(now).getUTCHours() >= 8 && new Date(now).getUTCHours() < 23));
      assert.ok(sent.every(({ text }) => character.proactiveTemplates.some((template) => template.text === text)));
      assert.ok(backendCalls >= sent.length);
    } finally { await service.close(); }
  });
}

test('a new authenticated DM arriving before a queued tick clears backoff and prevents imminent proactive delivery', async (t) => {
  const f = configured(t, 'gemini-api');
  let now = f.start + 8 * HOUR;
  let receive;
  const sent = [];
  const service = new CompanionService({
    dataDir: f.root, vault: f.vault, now: () => now, timezone: 'UTC', random: () => 0,
    createEngine: () => ({ model: 'fake', async generate() { return { finish: 'complete', text: 'Owner reply' }; } }),
    createAdapter: () => ({
      async start(onEvent) { receive = onEvent; return f.identity; }, async stop() {}, async syncAssets() {},
      async sendText(_owner, text) { sent.push(text); return String(sent.length); },
    }),
  });
  try {
    await service.initialize();
    await service.tickProactive();
    now += 4 * HOUR;
    await service.tickProactive();
    assert.equal(sent.length, 2);
    const event = { ...f.route, eventId: 'owner-event', receivedAt: now, text: 'hello' };
    const queued = service.tickProactive();
    receive(event);
    await queued;
    await service.tickProactive(); // queued after the owner reply
    assert.deepEqual(sent.slice(2), ['Owner reply']);
    now += 4 * HOUR;
    receive(event); // a replay must not reset the first new unanswered count
    await service.tickProactive();
    assert.equal(sent.length, 4);
    now += 4 * HOUR;
    await service.tickProactive();
    assert.equal(sent.length, 5);
    now = f.start + 32 * HOUR;
    await service.tickProactive();
    assert.equal(sent.length, 5);
    await service.unbind();
    now += 5 * HOUR;
    await service.tickProactive();
    assert.equal(sent.length, 5);
  } finally { await service.close(); }
});

test('version 1 profiles migrate without disturbing turns or settings', (t) => {
  const dir = folder(t);
  const profile = store(dir);
  const path = join(profile.path, 'sessions.sqlite');
  profile.db.prepare('INSERT INTO prefix_measurements VALUES (?, ?, ?)').run('model', 'hash', 5000);
  profile.db.exec(`DROP TABLE daily_schedules; DROP TABLE proactive_deliveries;
    ALTER TABLE proactive_state DROP COLUMN generation; ALTER TABLE proactive_state DROP COLUMN activity_event;
    PRAGMA user_version=1`);
  profile.close();
  const migrated = store(dir);
  try {
    assert.equal(migrated.db.prepare('PRAGMA user_version').get().user_version, 3);
    assert.equal(migrated.db.prepare('SELECT token_count FROM prefix_measurements').get().token_count, 5000);
    assert.equal(migrated.db.prepare('SELECT count(*) AS count FROM daily_schedules').get().count, 0);
  } finally { migrated.close(); }
});

test('both platforms load all eighteen numbered stickers and emoji fallbacks in manifest order', () => {
  for (const platform of ['telegram', 'discord']) {
    const entries = loadStickers(platform);
    assert.equal(entries.length, 18);
    assert.deepEqual(entries.map(({ id }) => id), [...character.assets.keys()]);
    assert.equal(entries[0].id, '01_star_salute');
    assert.equal(entries.at(-1).id, '18_star_pillow_gn');
    assert.ok(entries.every(({ id, emoji, variant }) => emoji === character.assets.get(id) && variant));
  }
});

test('OS service templates quote paths and use per-user background launch modes', () => {
  const unix = { executable: '/usr/local/bin/node', entry: '/apps/a & b/index.js',
    dataDir: '/Users/Test App/data%$"\\folder', searchPath: '/usr/local/bin:/usr/bin:/apps/a & b' };
  const mac = renderService('darwin', unix);
  assert.match(mac, /<string>com\.gemini-chan\.companion<\/string>/);
  assert.match(mac, /<string>\/apps\/a &amp; b\/index\.js<\/string>/);
  assert.match(mac, /data%\$&quot;/);
  const linux = renderService('linux', unix);
  assert.ok(linux.includes('ExecStart="/usr/local/bin/node" "/apps/a & b/index.js" "start" "--managed" "--data-dir"'));
  assert.ok(linux.includes('data%%$$\\"\\\\folder'));
  assert.match(linux, /WantedBy=default\.target/);
  const windows = renderService('win32', { executable: 'C:\\Program Files\\nodejs\\node.exe',
    entry: 'C:\\Users\\Night Sky\\index.js', dataDir: 'C:\\App Data\\', searchPath: '' });
  assert.equal(windows, '"C:\\Users\\Night Sky\\index.js" "start" "--managed" "--data-dir" "C:\\App Data\\\\"');
  const task = readFileSync(new URL('../scripts/service.ps1', import.meta.url), 'utf8');
  assert.match(task, /-LogonType Interactive -RunLevel Limited/);
  assert.match(task, /-AtLogOn -User/);
  assert.ok(readFileSync(new URL('../scripts/install.ps1', import.meta.url), 'utf8').startsWith('\uFEFF'));
  assert.throws(() => renderService('linux', { ...unix, dataDir: '/bad\npath' }));
});

test('doctor checks fixture permissions without reading or leaking credentials, refs, or error text', async (t) => {
  const { root, vault, tokenRef, keyRef } = configured(t, 'gemini-api');
  const options = { vault, serviceStatus: async () => 'stopped' };
  const healthy = await doctor(root, options);
  assert.match(healthy, /Node\.js .*: supported/);
  assert.match(healthy, /Antigravity CLI:/);
  assert.match(healthy, /Credential permissions: private/);
  assert.match(healthy, /Owner: paired/);
  assert.match(healthy, /Background service: stopped/);
  assert.equal(supportedNode('22.13.9'), false);
  assert.equal(supportedNode('22.14.0'), true);
  if (process.platform !== 'win32') {
    chmodSync(join(vault.path, keyRef), 0o644);
    assert.match(await doctor(root, options), /Credential permissions: check failed/);
  }
  const secret = 'fake-sensitive-key-in-raw-error';
  const failed = await doctor(root, { ...options, vault: { verifyPermissions() { throw new Error(secret); } } });
  assert.match(failed, /Credential permissions: check failed/);
  for (const value of [tokenRef, keyRef, secret, 'fake-bot-token-phase-three', 'fake-engine-key-phase-three']) {
    assert.ok(!healthy.includes(value) && !failed.includes(value));
  }
});


test('Gemini API setup defaults to Flash Lite and accepts a future model ID without exposing the key', async (t) => {
  const root = folder(t);
  const vault = new SecretStore(join(root, 'fake-secrets'));
  const secret = 'fake-gemini-key-phase-three';
  const service = new CompanionService({ dataDir: root, vault });
  try {
    await service.setEngine('gemini-api', undefined, secret);
    assert.equal(service.status().engine.model, 'gemini-3.5-flash-lite');
    assert.deepEqual(service.status().models, ['gemini-3.5-flash-lite', 'gemini-4-hydrogen']);
    await service.setEngine('gemini-api', 'gemini-future-helium', '');
    assert.equal(service.status().engine.model, 'gemini-future-helium');
    await assert.rejects(service.setEngine('gemini-api', secret, ''), /valid Gemini model ID/);
    await assert.rejects(service.setEngine('gemini-api', '../private', ''), /valid Gemini model ID/);
    assert.ok(!JSON.stringify(service.status()).includes(secret));
  } finally { await service.close(); }
});
