import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { realpathSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { AntigravityACPProvider } from '../dist/backends/antigravityAcp.js';
import { initializeAgyIsolation, isSupportedAgyVersion, ISOLATED_CLI_DIR } from '../dist/backends/agyIsolation.mjs';

const mock = fileURLToPath(new URL('./fixtures/acp-mock.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const request = (latest, extra = {}) => ({
  prefix: 'fixed persona', latest, turnId: latest, sessionId: 'local-conversation', history: [], ...extra,
});

function fixture(t, mode = 'normal', timeoutMs = 3000) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "companion-acp-test-")));
  const previousHome = process.env.HOME;
  const previousProfile = process.env.USERPROFILE;
  process.env.HOME = root;
  if (process.platform === 'win32') process.env.USERPROFILE = root;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousProfile;
    rmSync(root, { recursive: true, force: true });
  });
  const trace = join(root, 'trace.jsonl');
  const binary = join(root, 'agy');
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  writeFileSync(binary, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(mock)} ${quote(trace)} ${quote(mode)} "$@"\n`,
    { mode: 0o700 });
  const global = join(root, '.gemini', 'antigravity-cli');
  mkdirSync(global, { recursive: true });
  writeFileSync(join(global, 'settings.json'), '{"global":"leave this alone"}\n');
  const isolated = join(global, ISOLATED_CLI_DIR);
  const provider = new AntigravityACPProvider({ executable: binary, sandboxRoot: root, timeoutMs });
  return { root, trace, global, isolated, provider };
}
function traceEvents(f) {
  return readFileSync(f.trace, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
}

test('isolated settings have exact private modes and global settings remain intact', async (t) => {
  const f = fixture(t);
  const flag = await initializeAgyIsolation(f.root);
  assert.equal(flag, `--cli_dir_name=${ISOLATED_CLI_DIR}`);
  const path = join(f.isolated, 'settings.json');
  if (process.platform !== 'win32') {
    assert.equal(statSync(f.isolated).mode & 0o777, 0o700);
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }
  assert.equal(readFileSync(join(f.global, 'settings.json'), 'utf8'), '{"global":"leave this alone"}\n');
  assert.equal(await initializeAgyIsolation(f.root), flag);
  const settings = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, '\uFEFF' + JSON.stringify(settings, null, 2) + '\n');
  assert.equal(await initializeAgyIsolation(f.root), flag);
  writeFileSync(path, '{"agentMode":"allow everything"}\n');
  await assert.rejects(initializeAgyIsolation(f.root), /verified policy/);
  assert.equal(readFileSync(path, 'utf8'), '{"agentMode":"allow everything"}\n');
});

test('ACP child does not start when isolation settings point to a symlink', { skip: process.platform === 'win32' }, async (t) => {
  const f = fixture(t);
  mkdirSync(f.isolated, { mode: 0o700 });
  symlinkSync(join(f.global, 'settings.json'), join(f.isolated, 'settings.json'));
  try {
    assert.equal((await f.provider.generate(request('hi'))).finish, 'error');
    assert.ok(!readdirSync(f.root).includes('trace.jsonl'));
  } finally {
    await f.provider.close();
  }
});

test('ACP parses split frames, rejects callbacks, and filters late chunks from the previous session',
  { skip: process.platform === 'win32' }, async (t) => {
    const f = fixture(t);
    const keys = ['GEMINI_API_KEY', 'TELEGRAM_BOT_TOKEN', 'DISCORD_BOT_TOKEN'];
    const prior = keys.map((key) => process.env[key]);
    keys.forEach((key) => { process.env[key] = 'fixture-secret-do-not-forward'; });
    try {
      const history = [{ user: 'historical user', assistant: 'historical assistant' }];
      const first = await f.provider.generate(request('hello', { history }));
      assert.deepEqual(first, { finish: 'complete', text: 'Hello ✨ again.' });
      const second = await f.provider.generate(request('only this is new', {
        history: [...history, { user: 'hello', assistant: first.text }],
      }));
      assert.deepEqual(second, { finish: 'complete', text: 'Still here.' });
      const events = traceEvents(f);
      const prompts = events.filter((event) => event.method === 'session/prompt');
      assert.equal(prompts[0].pid, prompts[1].pid);
      assert.notEqual(prompts[0].sessionId, prompts[1].sessionId);
      assert.match(prompts[0].prompt, /^fixed persona/);
      assert.match(prompts[0].prompt, /historical assistant/);
      assert.match(prompts[1].prompt, /^fixed persona[\s\S]*Hello ✨ again\.[\s\S]*only this is new$/);
      assert.deepEqual(events.filter((event) => event.callback).map((event) => event.callback).sort(),
        ['conflicting', 'deny', 'foreign', 'no-deny', 'unknown']);
    } finally {
      await f.provider.close();
      keys.forEach((key, index) => {
        if (prior[index] === undefined) delete process.env[key];
        else process.env[key] = prior[index];
      });
    }
    assert.ok(!readdirSync(f.root).some((name) => name.startsWith('gemini-chan-acp-')));
  },
);

test('ACP timeout emits cancellation, discards late chunks and rebuilds the process with history',
  { skip: process.platform === 'win32' }, async (t) => {
    const f = fixture(t, 'normal', 1500);
    try {
      assert.deepEqual(await f.provider.generate(request('hang')), { finish: 'error', text: '' });
      const next = await f.provider.generate(request('rebuild', { history: [{ user: 'u', assistant: 'a' }] }));
      assert.deepEqual(next, { finish: 'complete', text: 'Hello ✨ again.' });
      const events = traceEvents(f);
      const prompts = events.filter((event) => event.method === 'session/prompt');
      assert.notEqual(prompts[0].pid, prompts[1].pid);
      assert.ok(events.some((event) => event.method === 'session/cancel' && event.pid === prompts[0].pid));
      assert.match(prompts[1].prompt, /"assistant":"a"/);
    } finally {
      await f.provider.close();
    }
  },
);

for (const [message, finish, text] of [
  ['bad frame', 'error', ''], ['oversized frame', 'error', ''], ['truncated', 'truncated', 'Partial line.'],
]) {
  test(`ACP handles ${message}`, { skip: process.platform === 'win32' }, async (t) => {
    const f = fixture(t);
    try {
      assert.deepEqual(await f.provider.generate(request(message)), { finish, text });
    } finally {
      await f.provider.close();
    }
  });
}

test('an unverified agy version receives no prompt', { skip: process.platform === 'win32' }, async (t) => {
  const f = fixture(t, 'version');
  try {
    assert.equal((await f.provider.generate(request('must be withheld'))).finish, 'error');
    assert.deepEqual(traceEvents(f).map((event) => event.method), ['initialize']);
  } finally {
    await f.provider.close();
  }
});

test('CLI completes three piped local turns with stable hashes over mock ACP',
  { skip: process.platform === 'win32' }, (t) => {
    const f = fixture(t, 'cli');
    const env = { ...process.env, PATH: f.root + delimiter + process.env.PATH };
    const result = spawnSync(process.execPath, [cli, 'chat', '--backend', 'acp', '--data-dir', join(f.root, 'data')],
      { env, input: 'Hello.\nHow are you?\nGoodnight.\n/exit\n', encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Gemini-chan> Hello ✨ again\./);
    assert.match(result.stdout, /diary: \+1, -0 \| mood: bright \| sticker: 🤩 \(05_eureka_sparkle\)/);
    assert.doesNotMatch(result.stdout, /companion-actions/);
    assert.equal(result.stdout.match(/Gemini-chan>/g)?.length, 3);
    const hashes = [...result.stdout.matchAll(/Prefix SHA-256 ([a-f0-9]{64})/g)].map((match) => match[1]);
    assert.equal(hashes.length, 3);
    assert.equal(new Set(hashes).size, 1);
    assert.equal(traceEvents(f).filter(({ method }) => method === 'initialize').length, 1);
  },
);

test('the terminal displays a recovered ready turn once', (t) => {
  const f = fixture(t);
  const dir = join(f.root, 'data');
  const crash = fileURLToPath(new URL('./fixtures/crash.mjs', import.meta.url));
  const interrupted = spawnSync(process.execPath, [crash, dir], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(interrupted.status, 73, interrupted.stderr);
  const start = () => spawnSync(process.execPath, [cli, 'chat', '--backend', 'acp', '--data-dir', dir],
    { input: '/exit\n', encoding: 'utf8', timeout: 10_000 });
  const recovered = start();
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.match(recovered.stdout, /Gemini-chan> Okay, I heard you\./);
  assert.match(recovered.stdout, /diary: \+1, -0 \| mood: bright/);
  const restarted = start();
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.doesNotMatch(restarted.stdout, /Gemini-chan>/);
});

test('only stable supported 1.x builds at or above 1.5.27 pass the ACP version gate', () => {
  for (const value of ['1.5.27', '1.5.28', '1.5.99+build.2', '1.6.0', '1.6.1+build.1', '1.12.0']) {
    assert.equal(isSupportedAgyVersion(value), true);
  }
  for (const value of ['1.4.99', '1.5.26', '1.5.28-rc.1', '1.6.0-rc.1', '1.5.028', '1.06.0', '1.5.28\n', '2.0.0']) {
    assert.equal(isSupportedAgyVersion(value), false);
  }
});

test('ACP warm selects Hydrogen Medium, shares its handshake with generate, and rebuilds after idle exit',
  { skip: process.platform === 'win32' }, async (t) => {
    const f = fixture(t, 'model-exit');
    try {
      const warm = f.provider.warm();
      assert.equal(warm, f.provider.warm());
      const turn = f.provider.generate(request('first', { history: [{ user: 'earlier', assistant: 'stored' }] }));
      await warm;
      assert.equal(f.provider.model, 'agy-1.5.28');
      assert.equal(f.provider.activeModel, 'gemini-4-hydrogen-medium');
      assert.equal((await turn).finish, 'complete');
      let events = traceEvents(f);
      assert.deepEqual(events.filter(({ method }) => method).map(({ method }) => method),
        ['initialize', 'session/new', 'session/set_model', 'session/prompt']);
      assert.equal(events.find(({ modelId }) => modelId).modelId, 'gemini-4-hydrogen-medium');
      assert.match(events.find(({ prompt }) => prompt).prompt, /fixed persona[\s\S]*stored[\s\S]*first/);
      const oldPid = events[0].pid;
      const end = Date.now() + 2000;
      while (Date.now() < end) {
        try { process.kill(oldPid, 0); } catch (error) {
          if (error.code === 'ESRCH') break;
          throw error;
        }
        await delay(20);
      }
      assert.throws(() => process.kill(oldPid, 0), { code: 'ESRCH' });
      assert.equal((await f.provider.generate(request('next', { history: [{ user: 'first', assistant: 'remember me' }] }))).finish, 'complete');
      events = traceEvents(f);
      const prompts = events.filter(({ method }) => method === 'session/prompt');
      assert.notEqual(prompts[1].pid, oldPid);
      assert.match(prompts[1].prompt, /fixed persona[\s\S]*remember me[\s\S]*next/);
    } finally { await f.provider.close(); }
  });

for (const [mode, model, selected] of [
  ['model-fallback', 'gemini-4-hydrogen-low', 'gemini-4-hydrogen-low'],
  ['model-legacy', 'gemini-4-neon-high', 'gemini-4-hydrogen-medium'],
]) {
  test(`ACP warm alone sends no prompt (${mode})`, { skip: process.platform === 'win32' }, async (t) => {
    const f = fixture(t, mode);
    try {
      await f.provider.warm();
      assert.equal(f.provider.activeModel, model);
      assert.deepEqual(traceEvents(f).map(({ method }) => method), ['initialize', 'session/new', 'session/set_model']);
      assert.equal(traceEvents(f).at(-1).modelId, selected);
    } finally { await f.provider.close(); }
  });
}

for (const [mode, finish, expectedPrompts] of [
  ['model-missing-plan', 'complete', 2],
  ['model-missing-plan-persistent', 'error', 2],
  ['model-missing-plan-quoted', 'complete', 1],
]) {
  test(`ACP treats only the standalone plan-model warning as a backend failure (${mode})`,
    { skip: process.platform === 'win32' }, async (t) => {
      const f = fixture(t, mode);
      try {
        await f.provider.warm();
        const history = [
          { user: 'earlier', assistant: 'good history' },
          { user: 'bad turn', assistant: '⚠ failed to construct executor: plan model not specified; you must specify a valid model' },
        ];
        const result = await f.provider.generate(request('dinner idea', { history }));
        assert.equal(result.finish, finish);
        if (finish === 'error') assert.equal(result.text, '');
        else if (expectedPrompts === 1) assert.match(result.text, /^The warning was:/);
        else assert.equal(result.text, 'Recovered reply.');
        const events = traceEvents(f);
        const prompts = events.filter(({ method }) => method === 'session/prompt');
        assert.equal(prompts.length, expectedPrompts);
        for (const { prompt } of prompts) {
          assert.match(prompt, /fixed persona[\s\S]*good history[\s\S]*dinner idea/);
          assert.doesNotMatch(prompt, /bad turn|failed to construct executor/);
        }
        const selections = events.filter(({ method }) => method === 'session/set_model');
        assert.equal(selections.length, expectedPrompts - 1);
        if (expectedPrompts === 2) {
          assert.notEqual(prompts[0].pid, prompts[1].pid);
          assert.equal(selections[0].pid, prompts[1].pid);
          assert.equal(selections[0].modelId, 'gemini-4-hydrogen-medium');
        }
      } finally { await f.provider.close(); }
    });
}

test('closing ACP cancels an unfinished warm handshake and removes its sandbox',
  { skip: process.platform === 'win32', timeout: 3000 }, async (t) => {
    const f = fixture(t, 'model-hang', 60_000);
    const warm = assert.rejects(f.provider.warm());
    try {
      while (!readdirSync(f.root).includes('trace.jsonl')) await delay(10);
    } finally {
      await f.provider.close();
      await warm;
    }
    assert.equal(traceEvents(f).some(({ method }) => method === 'session/prompt'), false);
    assert.ok(!readdirSync(f.root).some((name) => name.startsWith('gemini-chan-acp-')));
  });

test('ACP rejects a symlink or group-writable sandbox root', { skip: process.platform === 'win32' }, async (t) => {
  const f = fixture(t);
  const link = join(f.root, 'sandbox-link');
  symlinkSync(f.root, link);
  const linked = new AntigravityACPProvider({ executable: join(f.root, 'agy'), sandboxRoot: link });
  try {
    await assert.rejects(linked.warm(), /private data directory/);
    chmodSync(f.root, 0o770);
    await assert.rejects(f.provider.warm(), /private data directory/);
    assert.ok(!readdirSync(f.root).includes('trace.jsonl'));
  } finally {
    chmodSync(f.root, 0o700);
    await linked.close();
    await f.provider.close();
  }
});

test('manual dream uses the current pairing and redacts configured credentials', { skip: process.platform === 'win32' }, async (t) => {
  const f = fixture(t, 'dream');
  const { InstanceStore } = await import('../dist/state/instanceStore.js');
  const { SecretStore, secretDirectory } = await import('../dist/state/secretStore.js');
  const { Pairing } = await import('../dist/core/pairing.js');
  const { harness } = await import('./fixtures/profile.mjs');
  const dir = join(f.root, 'data');
  const instance = new InstanceStore(dir);
  const token = 'fictional-local-credential';
  const vault = new SecretStore(secretDirectory(dir));
  const identity = { platform: 'telegram', botId: '901001', link: 'https://t.me/test_bot' };
  instance.setBot({ ...identity, tokenRef: vault.save(token) });
  const owner = new Pairing(instance, Buffer.alloc(32)).manual({ ...identity, senderId: '901002', dmId: '901002' });
  instance.close();
  const { engine, profile } = harness(dir, () => 'hello');
  await engine.turn({ turnId: 'seed', text: 'paired message ' + token });
  profile.db.prepare('UPDATE turns SET binding_generation=?').run(owner.generation);
  await engine.close();
  const result = spawnSync(process.execPath, [cli, 'dream', '--backend', 'acp', '--data-dir', dir],
    { env: { ...process.env, PATH: f.root + delimiter + process.env.PATH }, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  const prompt = traceEvents(f).find(event => event.prompt).prompt;
  assert.match(prompt, /paired message \[redacted\]/);
  assert.ok(!prompt.includes(token));
});

test('ACP sends visual content only on the current turn when supported',
  { skip: process.platform === 'win32' }, async (t) => {
    const { provider } = fixture(t, 'visual');
    try {
      const images = ['one', 'two'].map(text => Buffer.from(text));
      assert.equal((await provider.generate(request('photos', { images }))).text, 'OK');
      assert.equal((await provider.generate(request('follow up'))).text, 'OK');
    } finally { await provider.close(); }
  });
