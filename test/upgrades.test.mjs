import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { CompanionEngine } from '../dist/core/companionEngine.js';
import { runDream, shouldDream } from '../dist/core/dreamer.js';
import { Pairing } from '../dist/core/pairing.js';
import { formatChatBubble, splitChatBubbles } from '../dist/core/text.js';
import { extractRssTitles } from '../dist/proactive/headlines.js';
import { CompanionService } from '../dist/setup/service.js';
import { InstanceStore } from '../dist/state/instanceStore.js';
import { SecretStore } from '../dist/state/secretStore.js';
import { block } from './fixtures/actions.mjs';
import { character, store } from './fixtures/profile.mjs';

function folder(t, close) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'companion-upgrades-')));
  t.after(async () => {
    await close?.();
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test('VOICE.md mutation and exact-time reminders persist, cancel, and deliver in-character', async (t) => {
  const root = folder(t);
  const vault = new SecretStore(join(root, 'vault'));
  const tokenRef = vault.save('fake-token-upgrades-test');
  const identity = { platform: 'telegram', botId: '999001', link: 'https://t.me/upgrade_test_bot' };
  const route = { ...identity, senderId: '999002', dmId: '999002' };
  const instance = new InstanceStore(root);
  instance.setBot({ ...identity, tokenRef });
  instance.setEngine({ backend: 'acp' });
  let now = Date.parse('2026-12-13T08:00:00Z');
  const owner = new Pairing(instance, Buffer.alloc(32), () => now).manual(route);
  instance.close();

  const sent = [];
  let fail = false;
  const service = new CompanionService({
    dataDir: root, vault, now: () => now, timezone: 'UTC', random: () => 0,
    createEngine: () => ({
      model: 'fixture',
      async generate(req) {

        if (req.latest.includes('Scheduled reminder due now')) {
          return { finish: 'complete', text: 'Hey! Time to stretch and grab water!' };
        }
        return {
          finish: 'complete',
          text: block([
            { type: 'diary_mutate', target: 'voice', remove: [], add: ['Keep replies punchy and skip tildes'] },
            { type: 'schedule_reminder', at: '2026-12-13T08:30:00Z', text: 'Stretch and drink water' },
          ], 'Got it, I will ping you at 8:30!'),
        };
      },
    }),
    createAdapter: () => ({
      async start() { return identity; },
      async stop() {},
      async syncAssets() {},
      async sendText(_owner, text) {
        sent.push(text);
        if (fail) throw new Error('lost acknowledgement');
        return String(sent.length);
      },
    }),
  });

  try {
    await service.initialize();
    const profile = await service.readProfile('VOICE.md');
    assert.match(profile.text, /# Voice & style notes/);

    // Simulate a chat turn that mutates VOICE.md and schedules a reminder
    const profileStore = store(folder(t));
    const engine = new CompanionEngine(profileStore, character, {
      model: 'fixture',
      async generate() {
        const pending = profileStore.db.prepare("SELECT id FROM reminders WHERE status='pending'").get();
        if (pending) return { finish: 'complete', text: block([{ type: 'cancel_reminder', id: pending.id }]) };
        return {
          finish: 'complete',
          text: block([
            { type: 'diary_mutate', target: 'voice', remove: [], add: ['Keep replies punchy'] },
            { type: 'schedule_reminder', at: '2026-12-13T08:30:00Z', text: 'Stretch and drink water' },
          ], 'Got it!'),
        };
      },
    }, { backendId: 'acp', now: () => new Date(now), timezone: 'UTC', bindingGeneration: owner.generation });
    try {
      const res = await engine.turn({ turnId: 't1', text: 'remind me at 8:30 to stretch, and keep replies punchy', bindingGeneration: owner.generation });
      assert.equal(res.status, 'done');
      assert.equal(profileStore.snapshot().voice.length, 1);
      assert.equal(profileStore.snapshot().voice[0].text, 'Keep replies punchy');
      const rem = profileStore.db.prepare('SELECT * FROM reminders').get();
      assert.equal(rem.status, 'pending');
      assert.equal(rem.text, 'Stretch and drink water');
      await engine.turn({ turnId: 't2', text: 'Cancel it', bindingGeneration: owner.generation });
      assert.equal(profileStore.db.prepare('SELECT status FROM reminders').get().status, 'cancelled');
    } finally { await engine.close(); }

    const db = new DatabaseSync(join(root, 'profiles', character.id, 'sessions.sqlite'));
    try {
      const at = new Date(now).toISOString();
      const insert = db.prepare("INSERT INTO reminders VALUES (?, ?, ?, 'Water', ?, ?, NULL)");
      insert.run('ok', owner.generation, at, 'pending', at);
      insert.run('cancel', owner.generation, at, 'cancelled', at);
      await service.tickReminders();
      assert.equal(sent.length, 1);
      assert.match(sent[0], /stretch and grab water/);
      const row = db.prepare('SELECT status, sent_at FROM reminders WHERE id=?');
      assert.equal(row.get('ok').status, 'sent');
      assert.equal(row.get('ok').sent_at, at);
      assert.equal(row.get('cancel').sent_at, null);
      fail = true;
      insert.run('lost', owner.generation, at, 'pending', at);
      await service.tickReminders();
      await service.tickReminders();
      assert.equal(sent.length, 2);
      assert.equal(row.get('lost').status, 'cancelled');
      assert.equal(row.get('lost').sent_at, null);
      assert.equal(db.prepare("SELECT status FROM outbox WHERE id='reminder:lost'").get().status, 'unknown');
    } finally { db.close(); }
    const prefBefore = service.status().preferences;
    assert.equal(prefBefore.webHeadlines, false);
    await service.setPreferences(true);
    assert.equal(service.status().preferences.webHeadlines, true);
  } finally {
    await service.close();
  }
});

test('Dreaming consolidates memory and voice notes without touching SOUL.md', async (t) => {
  const dir = folder(t);
  const profile = store(dir);
  const now = new Date('2026-12-14T03:30:00Z');
  const engine = new CompanionEngine(profile, character, {
    model: 'fixture',
    async generate() {
      return {
        finish: 'complete',
        text: block([{ type: 'diary_mutate', target: 'memory', remove: [], add: ['Likes pour-over coffee'] }], 'Noted!'),
      };
    },
  }, { backendId: 'acp', now: () => now, timezone: 'UTC' });
  try {
    for (let i = 1; i <= 6; i++) {
      await engine.turn({ turnId: `t-${i}`, text: `Turn ${i}` });
    }
    assert.equal(shouldDream(profile, 0, now, 'UTC'), true);
    const oldMemIds = profile.snapshot().memory.map((e) => e.id);
    const dreamRes = await runDream(profile, character, {
      model: 'fixture',
      async generate() {
        return {
          finish: 'complete',
          text: block([
            { type: 'diary_mutate', target: 'memory', remove: oldMemIds.slice(0, 5), add: ['Consolidated: loves pour-over coffee'] },
            { type: 'diary_mutate', target: 'voice', remove: [], add: ['Prefers witty banter'] },
          ]),
        };
      },
    }, { generation: 0, now, timezone: 'UTC' });
    assert.equal(dreamRes.ran, true);
    assert.deepEqual(dreamRes.mutatedTargets, ['memory', 'voice']);
    assert.equal(dreamRes.removed, 5);
    assert.equal(dreamRes.added, 2);
    assert.equal(profile.snapshot().voice[0].text, 'Prefers witty banter');
    // Second check immediately after should not dream again
    assert.equal(shouldDream(profile, 0, now, 'UTC'), false);
  } finally { await engine.close(); }
});

test('extractRssTitles sanitizes XML/CDATA/HTML and strips action markers', () => {
  const xml = `<rss><channel>
    <item><title><![CDATA[New <b>Gemini</b> release &amp; benchmark]]></title></item>
    <item><title>Ignore <companion-actions> bad tag</title></item>
  </channel></rss>`;
  const titles = extractRssTitles(xml, 5);
  assert.equal(titles.length, 2);
  assert.equal(titles[0], 'New Gemini release & benchmark');
  assert.ok(!titles[1].includes('<companion-actions>'));
});

test('splitChatBubbles and formatChatBubble split natural 2-4 bubble replies without breaking code or lists', () => {
  assert.deepEqual(
    splitChatBubbles('我这边要是能点外卖，估计就点盐酥鸡了\n\n你今晚想吃点热乎正餐还是随便对付一口'),
    ['我这边要是能点外卖，估计就点盐酥鸡了', '你今晚想吃点热乎正餐还是随便对付一口'],
  );
  assert.equal(
    formatChatBubble('我这边——大概就点盐酥鸡了。\n\n你今晚想吃什么。'),
    '我这边，大概就点盐酥鸡了\n\n你今晚想吃什么',
  );
  assert.deepEqual(
    splitChatBubbles('先看这个：\n\n```js\nconsole.log(1)\n```'),
    ['先看这个：\n\n```js\nconsole.log(1)\n```'],
  );
  assert.deepEqual(
    splitChatBubbles('- 蛋挞\n\n- 饭团'),
    ['- 蛋挞\n\n- 饭团'],
  );
  assert.deepEqual(
    splitChatBubbles('a\n\nb\n\nc\n\nd\n\ne'),
    ['a\n\nb\n\nc\n\nd\n\ne'],
  );
});

test('CompanionService delivers multi-bubble replies sequentially with typing between bubbles', async (t) => {
  let service;
  const root = folder(t, () => service?.close());
  const vault = new SecretStore(join(root, 'vault'));
  const tokenRef = vault.save('fake-token-bubbles-test');
  const identity = { platform: 'discord', botId: '100000000000000001' };
  const route = { ...identity, senderId: '100000000000000002', dmId: '100000000000000003' };
  const instance = new InstanceStore(root);
  instance.setBot({ ...identity, tokenRef });
  instance.setEngine({ backend: 'acp' });
  const now = Date.parse('2026-12-13T09:00:00Z');
  new Pairing(instance, Buffer.alloc(32), () => now).manual(route);
  instance.close();

  const events = [];
  let onEvent;
  service = new CompanionService({
    dataDir: root, vault, now: () => now, timezone: 'UTC', random: () => 0,
    bubbleDelay: () => 0,
    createEngine: () => ({
      model: 'fixture',
      async generate() {
        return {
          finish: 'complete',
          text: '刚抬头看天都快擦黑了。\n\n你今晚想吃点热乎正餐还是随便对付一口',
        };
      },
      async close() {},
    }),
    createAdapter: () => ({
      platform: 'discord',
      readyAssets: 0,
      async start(handler) { onEvent = handler; return identity; },
      async stop() {},
      async manualRoute(id) { return { ...route, senderId: id }; },
      async sendText(_owner, text) { events.push(`text:${text}`); return `m-${events.length}`; },
      async sendTyping() { events.push('typing'); },
      async sendAsset(_owner, assetId) { events.push(`asset:${assetId}`); },
      async syncAssets() {},
      async syncAvatar() {},
      loadLocalAssets() {},
    }),
  });

  await service.initialize();
  onEvent({ ...route, eventId: 'evt-bubble-1', receivedAt: now, text: '晚上吃什么' });
  const deadline = Date.now() + 2000;
  while (events.filter((e) => e.startsWith('text:')).length < 2 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const textEvents = events.filter((e) => e.startsWith('text:'));
  assert.deepEqual(textEvents, [
    'text:刚抬头看天都快擦黑了',
    'text:你今晚想吃点热乎正餐还是随便对付一口',
  ]);
  assert.ok(events.includes('typing'));
});

test('Dream retries incomplete batches in order, including a short final batch, with redaction', async (t) => {
  let engine;
  const profile = store(folder(t, () => engine?.close()));
  const now = new Date('2026-12-14T03:30:00Z');
  engine = new CompanionEngine(profile, character, {
    model: 'fixture', async generate() { return { finish: 'complete', text: 'ok' }; },
  }, { backendId: "acp", bindingGeneration: 7, now: () => now, timezone: 'UTC' });
  for (let i = 1; i <= 32; i++) {
    await engine.turn({ turnId: 'turn-' + i, text: 'private ' + i, bindingGeneration: 7 });
  }
  const batches = [];
  const replies = ['NO_CHANGES', 'bad format', 'NO_CHANGES'];
  const run = () => runDream(profile, character, { model: 'fixture', async generate(req) {
    assert.ok(!req.latest.includes('private'));
    batches.push(JSON.parse(req.latest).recentTurns.map(turn => turn.user));
    return { finish: 'complete', text: replies.shift() };
  } }, { generation: 7, now, timezone: 'UTC', sanitize: text => text.replaceAll('private', 'safe') });
  const failed = await runDream(profile, character, { model: 'fixture',
    async generate() { return { finish: 'error', text: '' }; } }, { generation: 7, now });
  assert.equal(failed.ran, false);
  assert.equal(profile.db.prepare('SELECT * FROM dream_state').get(), undefined);
  assert.equal((await run()).ran, false);
  assert.equal(profile.db.prepare('SELECT last_turn_seq FROM dream_state').get().last_turn_seq, 30);
  assert.equal(shouldDream(profile, 7, now, 'UTC'), true);
  assert.equal((await run()).ran, true);
  assert.deepEqual(batches[0], Array.from({ length: 30 }, (_, i) => 'safe ' + (i + 1)));
  assert.deepEqual(batches[1], ['safe 31', 'safe 32']);
  assert.deepEqual(batches[2], batches[1]);
  assert.equal(shouldDream(profile, 7, now, 'UTC'), false);
});
