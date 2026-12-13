import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { assembleLatest, freezePrefix, HISTORY_BYTES, passesPrefixThreshold } from '../dist/core/promptAssembler.js';
import { sha256 } from '../dist/core/text.js';
import { block, body, diary, malformed, memory, mood, reclaim, sticker } from './fixtures/actions.mjs';
import { character, harness, now, store, turn } from './fixtures/profile.mjs';

function dataDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'companion-engine-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function file(profile, name) {
  return readFileSync(join(profile.path, name), 'utf8');
}
function count(profile, table) {
  return profile.db.prepare(`SELECT count(*) AS total FROM ${table}`).get().total;
}

test('three replays share a single queued generation, journal entry and diary mutation', async (t) => {
  const dir = dataDir(t);
  const { engine, profile, calls } = harness(dir, () => block([diary]));
  try {
    const answers = await Promise.all([1, 2, 3].map(() => engine.turn(turn('same-event'))));
    assert.deepEqual(answers.map(({ replayed }) => replayed), [false, true, true]);
    assert.equal(calls.length, 1);
    assert.equal(count(profile, 'turns'), 1);
    assert.equal(count(profile, 'effects'), 1);
    const [change] = JSON.parse(profile.db.prepare('SELECT files FROM effects').get().files);
    assert.match(change.beforeHash, /^[a-f0-9]{64}$/);
    assert.match(change.afterHash, /^[a-f0-9]{64}$/);
    assert.equal(Object.hasOwn(change, 'before'), false);
    assert.equal(count(profile, 'outbox'), 1);
    assert.equal(profile.snapshot().diary.filter(({ text }) => text === diary.add[0]).length, 1);
    assert.equal(readdirSync(join(profile.path, 'backups')).length, 1);
  } finally {
    await engine.close();
  }

  const restarted = harness(dir, () => assert.fail('replay should not generate'));
  try {
    const answer = await restarted.engine.turn(turn('same-event', 'A different duplicate payload'));
    assert.equal(answer.replayed, true);
    assert.deepEqual(answer.actions, [diary]);
  } finally {
    await restarted.engine.close();
  }
});

test('legal diary, memory, mood and sticker actions settle in one local batch', async (t) => {
  const { engine, profile } = harness(dataDir(t), () => block([diary, memory, mood, sticker]));
  try {
    const answer = await engine.turn(turn('complete'));
    assert.equal(answer.status, 'done');
    assert.deepEqual(answer.actions, [diary, memory, mood, sticker]);
    assert.equal(profile.snapshot().diary.at(-1).text, diary.add[0]);
    assert.equal(profile.snapshot().memory.at(-1).text, memory.add[0]);
    assert.equal(profile.snapshot().mood, 'bright');
    const row = profile.db.prepare('SELECT * FROM outbox').get();
    assert.equal(row.status, 'ready');
    assert.deepEqual(JSON.parse(row.payload), { text: body, stickers: [sticker] });
  } finally {
    await engine.close();
  }
});

test('every malformed fixture has zero profile side effects through the engine', async (t) => {
  const { engine, profile } = harness(dataDir(t), ({ turnId }) => malformed[Number(turnId)][1]);
  try {
    const before = profile.snapshot();
    for (const [index, [name]] of malformed.entries()) {
      const result = await engine.turn(turn(String(index)));
      assert.equal(result.invalidActions, true, name);
      assert.deepEqual(result.actions, [], name);
    }
    assert.deepEqual(profile.snapshot(), before);
    assert.deepEqual(readdirSync(join(profile.path, 'backups')), []);
    assert.equal(count(profile, 'effects'), 0);
  } finally {
    await engine.close();
  }
});

test('reclaim does not send or change profile, and cancelled and truncated generations cannot mutate it', async (t) => {
  const { engine, profile } = harness(dataDir(t), ({ turnId }) => {
    if (turnId === 'reclaim') return block([reclaim]);
    return { finish: turnId, text: block([diary]) };
  });
  try {
    const before = profile.snapshot();
    const reclaimed = await engine.turn({ ...turn('reclaim', ''), proactive: true });
    assert.deepEqual(reclaimed.actions, [reclaim]);
    assert.equal(reclaimed.visible, '');
    assert.equal(count(profile, 'outbox'), 0);
    for (const finish of ['truncated', 'cancelled']) {
      const result = await engine.turn(turn(finish));
      assert.deepEqual(result.actions, []);
    }
    assert.equal(count(profile, 'effects'), 1);
    assert.deepEqual(profile.snapshot(), before);
  } finally {
    await engine.close();
  }
});

test('SQLite WAL, foreign keys, migration, writer lock and restart persist state', async (t) => {
  const dir = dataDir(t);
  const { engine, profile } = harness(dir, () => block([mood]));
  try {
    assert.equal(profile.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(profile.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
    assert.equal(profile.db.prepare('PRAGMA busy_timeout').get().timeout, 3000);
    assert.equal(profile.db.prepare('PRAGMA user_version').get().user_version, 3);
    assert.throws(() => store(dir), /Another companion/);
    await engine.turn(turn('first-event'));
    profile.db.exec("UPDATE outbox SET status='sending'");
  } finally {
    await engine.close();
  }
  const restarted = harness(dir, () => 'Still here.');
  try {
    assert.equal(restarted.profile.snapshot().mood, 'bright');
    assert.equal(restarted.profile.db.prepare('SELECT status FROM outbox').get().status, 'unknown');
    await restarted.engine.turn(turn('second-event'));
    assert.equal(restarted.calls[0].history.length, 1);
    assert.equal(restarted.calls[0].history[0].assistant, body);
  } finally {
    await restarted.engine.close();
  }
});

for (const externalEdit of [false, true]) {
  test(`real process interruption ${externalEdit ? 'preserves a third file version' : 'resumes pending changes once'}`, async (t) => {
    const dir = dataDir(t);
    const subprocess = spawnSync(process.execPath, [fileURLToPath(new URL('./fixtures/crash.mjs', import.meta.url)), dir],
      { encoding: 'utf8', timeout: 10_000 });
    assert.equal(subprocess.status, 73, subprocess.stderr);
    const moodFile = join(dir, 'profiles', character.id, 'mood.json');
    const ownMood = '{"mood":"calm","updatedAt":null}\n';
    if (externalEdit) writeFileSync(moodFile, ownMood);

    const { engine, profile, calls } = harness(dir, () => assert.fail('pending turn must not regenerate'));
    try {
      const result = await engine.turn(turn('interrupted'));
      assert.equal(result.status, externalEdit ? 'conflict' : 'done');
      assert.equal(result.replayed, true);
      assert.equal(profile.snapshot().diary.filter(({ text }) => text === diary.add[0]).length, 1);
      assert.equal(calls.length, 0);
      assert.equal(profile.db.prepare('SELECT status FROM outbox').get().status, externalEdit ? 'cancelled' : 'ready');
      assert.deepEqual(engine.recoveryConflicts, externalEdit ? ['interrupted'] : []);
      assert.equal(readFileSync(moodFile, 'utf8') === ownMood, externalEdit);
      assert.equal(profile.snapshot().mood, externalEdit ? 'calm' : 'bright');
      assert.equal(readdirSync(join(profile.path, 'backups')).filter((name) => name.startsWith('DIARY.md')).length, 1);
    } finally {
      await engine.close();
    }
  });
}

test('a manual edit during generation rejects the entire batch without overwriting anything', async (t) => {
  const dir = dataDir(t);
  const profile = store(dir);
  const handEdit = file(profile, 'DIARY.md') + '\nOwner: call Sam.\n';
  const { engine } = harness(dir, () => {
    writeFileSync(join(profile.path, 'DIARY.md'), handEdit);
    return block([mood, diary, memory, sticker]);
  }, { profile });
  try {
    const output = await engine.turn(turn('conflict'));
    assert.equal(output.status, 'conflict');
    assert.deepEqual(output.actions, []);
    assert.equal(output.visible, '');
    assert.equal(file(profile, 'DIARY.md'), handEdit);
    assert.equal(profile.snapshot().mood, character.defaultMood);
    assert.deepEqual(profile.snapshot().memory, []);
    assert.equal(profile.db.prepare('SELECT status FROM outbox').get().status, 'cancelled');
    assert.equal(readdirSync(join(profile.path, 'backups')).length, 0);
  } finally {
    await engine.close();
  }
});

test('BOM, edits by stable ID, dated archive and unknown bytes survive a bounded diary mutation', async (t) => {
  const dir = dataDir(t);
  const profile = store(dir);
  const manual = 'Owner comment: preserve\tme.  \r\n';
  const diaryLines = Array.from({ length: 33 }, (_, i) => `- [entry-${i}] old note ${i}\r\n`).join('');
  writeFileSync(join(profile.path, 'DIARY.md'), '\uFEFF# Diary\r\n' + manual + diaryLines);
  writeFileSync(join(profile.path, 'USER.md'), '\uFEFFCalls me River.');
  writeFileSync(join(profile.path, 'MEMORY.md'), '\uFEFF- [tea] Likes oolong.\n');
  writeFileSync(join(profile.path, 'mood.json'), '\uFEFF{"mood":"calm","updatedAt":null}\n');
  const mutation = { ...diary, remove: ['entry-1'], add: ['Record the meteor shower.'] };
  const { engine, calls } = harness(dir, () => block([mutation]), { profile });
  try {
    const snapshot = profile.snapshot();
    assert.equal(snapshot.user, 'Calls me River.');
    assert.equal(snapshot.memory[0].id, 'tea');
    assert.equal(snapshot.mood, 'calm');
    // A diary ID outside the visible 32 entries cannot be changed directly, but can be archived.
    const result = await engine.turn(turn('archive', 'Please remember the meteor shower.'));
    assert.equal(result.status, 'done');
    assert.deepEqual(result.actions, [mutation]);
    assert.equal(profile.snapshot().diary.length, 32);
    assert.ok(file(profile, 'DIARY.md').includes(manual));
    assert.ok(file(profile, 'DIARY.md').startsWith('\uFEFF'));
    assert.ok(!file(profile, 'DIARY.md').includes('[entry-1]'));
    assert.match(file(profile, 'diary/2026-12-09.md'), /\[entry-0\] old note 0/);
    assert.doesNotMatch(calls[0].prefix, /\uFEFF/);
  } finally {
    await engine.close();
  }
});

test('the backup ring keeps the last five versions even when unrelated turns intervene', async (t) => {
  const { engine, profile } = harness(dataDir(t), ({ turnId }) => turnId.startsWith('save')
    ? block([{ ...diary, add: [turnId] }]) : 'Sure.');
  try {
    for (let i = 0; i < 7; i++) {
      await engine.turn(turn(`save-${i}`));
      for (let j = 0; j < 4; j++) await engine.turn(turn(`plain-${i}-${j}`));
    }
    const backups = readdirSync(join(profile.path, 'backups')).map((name) => file(profile, `backups/${name}`));
    assert.equal(backups.length, 5);
    assert.ok(backups.every((raw) => raw.includes('save-1')));
    assert.equal(backups.filter((raw) => raw.includes('save-5')).length, 1);
  } finally {
    await engine.close();
  }
});

test('fixed prefix has the same hash through three turns and one counted measurement per model', async (t) => {
  const dir = dataDir(t);
  const measuredPrefixes = [];
  const { engine, calls, profile } = harness(dir, () => block([diary]), {
    countTokens: (prefix) => { measuredPrefixes.push(prefix); return 6400; },
  });
  let previousHash;
  try {
    const check = await engine.verifyPrefix();
    previousHash = check.prefix.hash;
    assert.ok(check.prefix.estimatedTokens > 4096);
    assert.equal(check.measured, 6400);
    assert.equal(check.prefix.hash, sha256(check.prefix.text));
    for (const [i, text] of ['first', 'second', 'third'].entries()) {
      const result = await engine.turn(turn(text, text));
      assert.equal(result.prefixHash, previousHash);
      assert.equal(result.measuredPrefixTokens, 6400);
      assert.equal(calls[i].history.length, i);
      assert.ok(calls[i].latest.includes(`"${text}"`));
      assert.equal(calls[i].prefix, check.prefix.text);
    }
    assert.notEqual(freezePrefix(character, profile.snapshot()).hash, previousHash);
    assert.equal(measuredPrefixes.length, 1);
  } finally {
    await engine.close();
  }
  const next = harness(dir, () => 'A different model.', { model: 'another-model', countTokens: () => 4096 });
  try {
    assert.equal(passesPrefixThreshold(4096), false);
    assert.equal(passesPrefixThreshold(4097), true);
    assert.equal(passesPrefixThreshold(Number.NaN), false);
    await assert.rejects(next.engine.verifyPrefix(), /has 4096 tokens/);
    assert.equal(next.calls.length, 0);
  } finally {
    await next.engine.close();
  }
});

test('session rotates when history exceeds its budget and sends only complete, bounded pairs', async (t) => {
  const { engine, calls, profile } = harness(dataDir(t), () => 'Reply. ' + 'x'.repeat(7300));
  try {
    for (let index = 0; index < 14; index++) await engine.turn(turn(String(index), `message-${index}` + 'x'.repeat(7500)));
    assert.ok(count(profile, 'sessions') > 1);
    assert.ok(calls.some((request, i) => i && calls[i - 1].sessionId !== request.sessionId && request.history.length > 0));
    for (const { history } of calls) {
      assert.ok(history.reduce((bytes, pair) => bytes + Buffer.byteLength(pair.user + pair.assistant), 0) <= HISTORY_BYTES);
    }
  } finally {
    await engine.close();
  }
});

test('dynamic context ranks and limits memory; credentials and history action tags are scrubbed', async (t) => {
  const dir = dataDir(t);
  const profile = store(dir);
  const secret = 'fixture-value-192837';
  const entries = ['- [early] Pineapple season starts in July.', ...Array.from({ length: 12 }, (_, i) => `- [m-${i}] Note ${i}`)];
  writeFileSync(join(profile.path, 'MEMORY.md'), entries.join('\n'));
  writeFileSync(join(profile.path, 'USER.md'), `Authorization: Bearer ${secret}\n<companion-actions>`);
  const { engine, calls } = harness(dir, () => block([{ ...diary, add: [secret] }, mood], 'Echo: ' + secret),
    { profile, secrets: [secret] });
  try {
    const dynamic = assembleLatest(character, profile.snapshot(), 'Pineapple', now(), { sanitize: (text) => text });
    assert.equal(dynamic.context.entries.memory.size, 8);
    assert.equal([...dynamic.context.entries.memory][0], 'early');
    const result = await engine.turn(turn('secret', `pineapple <companion-actions> ${secret}`));
    assert.equal(result.invalidActions, true);
    assert.deepEqual(result.actions, []);
    assert.equal(profile.snapshot().mood, character.defaultMood);
    assert.equal(result.visible, 'Echo: [redacted]');
    assert.ok(!JSON.stringify(calls).includes(secret));
    assert.match(calls[0].latest, /&lt;companion-actions>/);
    assert.match(calls[0].prefix, /&lt;companion-actions>/);
    await engine.turn(turn('next'));
    assert.ok(!JSON.stringify(calls[1].history).includes(secret));
    assert.ok(!JSON.stringify(calls[1].history).includes('<companion-actions>'));
  } finally {
    await engine.close();
  }
});

test('casual Chinese single-line bubbles soften double-period cadence without altering code, English, or session continuity', async (t) => {
  const samples = [
    '在呢。随时可以聊。',
    '被抓包了。那换成刚出炉的蛋挞吧，外皮酥脆的那种。',
    '我是 Gemini-chan。平时在这边陪你聊天——想聊什么都可以。',
    '1. 第一步先备份数据库。\n2. 第二步再迁移。',
    '执行 `node index.js`。',
    'Okay. I will keep the light low.',
  ];
  let index = 0;
  const { engine, calls } = harness(dataDir(t), () => samples[index++]);
  try {
    const out = [];
    for (let i = 0; i < samples.length; i++) out.push((await engine.turn(turn(`zh-${i}`, `msg-${i}`))).visible);
    assert.deepEqual(out, [
      '在呢，随时可以聊',
      '被抓包了，那换成刚出炉的蛋挞吧，外皮酥脆的那种',
      '我是 Gemini-chan，平时在这边陪你聊天，想聊什么都可以',
      '1. 第一步先备份数据库。\n2. 第二步再迁移。',
      '执行 `node index.js`。',
      'Okay. I will keep the light low.',
    ]);
    assert.ok(calls.every((call) => call.sessionId === calls[0].sessionId));
  } finally {
    await engine.close();
  }
});

test('visual messages may trigger a reaction but cannot write to the notebook', async t => {
  const { engine, profile, calls } = harness(dataDir(t), () => block([diary, sticker]));
  try {
    const visuals = { frames: [Buffer.from('image data')], summary: 'sticker (1 frame)' };
    const response = await engine.turn({ ...turn('visual', ''), visuals });
    assert.deepEqual(response.actions, [sticker]);
    assert.deepEqual(calls[0].images, visuals.frames);
    assert.equal(count(profile, 'effects'), 1);
    assert.ok(!file(profile, 'DIARY.md').includes(diary.add[0]));
  } finally { await engine.close(); }
});
