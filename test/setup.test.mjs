import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { request as nodeRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { redact } from '../dist/core/text.js';
import { CompanionService } from '../dist/setup/service.js';
import { startSetupServer } from '../dist/setup/server.js';
import { SecretStore } from '../dist/state/secretStore.js';
import { InstanceStore } from '../dist/state/instanceStore.js';

const ENGINE_KEY = 'fake-gemini-key-not-for-output';
const BOT_KEY = 'fake-telegram-token-not-for-output';
const FAILING_KEY = 'fake-failed-request-never-log';
const TELEGRAM_URL = 'https://api.telegram.org/file/bot12345:short-secret/getMe';
const AUTH_VALUE = 'very_sensitive_header';
const fixtureModel = 'gemini-3.5-flash-lite';

function mockPlatform(platform, token, captures) {
  const identity = { platform, botId: platform === 'telegram' ? '1234567' : '111111111111111111',
    link: platform === 'telegram' ? 'https://t.me/test_bot' : 'https://discord.com/oauth2/authorize?client_id=111111111111111111' };
  const mock = {
    ...identity,
    async start(onEvent) {
      if (token === FAILING_KEY) throw new Error(token + TELEGRAM_URL + AUTH_VALUE);
      mock.onEvent = onEvent;
      return identity;
    },
    async stop() { mock.stopped = true; },
    async manualRoute(senderId) { return { ...identity, senderId, dmId: senderId }; },
    async sendText(owner, text) { captures.sends.push({ owner, text }); return '900'; },
    async sendAsset() {},
    async syncAssets() {},
  };
  captures.adapters.push(mock);
  return mock;
}

function dataDir(t, close) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'companion-setup-')));
  t.after(async () => {
    await close?.();
    rmSync(root, { force: true, recursive: true });
  });
  return root;
}

async function setup(t, now, overrides = {}) {
  let service;
  let server;
  const dir = dataDir(t, async () => {
    try { await server?.close(); } finally { await service?.close(); }
  });
  const captures = { sends: [], requests: [], logs: [], adapters: [] };
  service = new CompanionService({
    dataDir: dir, vault: new SecretStore(join(dir, 'fake-secrets')),
    createAdapter: (platform, token) => mockPlatform(platform, token, captures),
    createEngine: () => ({
      model: fixtureModel,
      async generate(request) {
        captures.requests.push(request);
        if (request.latest.includes('trigger-failure')) throw new Error(ENGINE_KEY + BOT_KEY + TELEGRAM_URL);
        return { text: `Reply ${BOT_KEY} Authorization: Bearer ${AUTH_VALUE} ${TELEGRAM_URL}`, finish: 'complete' };
      },
    }),
    log: (line) => captures.logs.push(line),
    detectAgy: async () => false,
    ...overrides,
  });
  await service.initialize();
  server = await startSetupServer(service, 0, now);
  const ticket = new URLSearchParams(new URL(server.url).hash.slice(1)).get('ticket');
  function req(path, { method = 'GET', headers = {}, data } = {}) {
    return new Promise((resolve, reject) => {
      const req = nodeRequest(new URL(path, server.origin), { method, headers: { ...headers } }, (res) => {
        let content = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { content += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: content,
          json: () => JSON.parse(content) }));
      });
      req.on('error', reject);
      req.end(data === undefined ? undefined : JSON.stringify(data));
    });
  }
  const exchange = () => req('/api/bootstrap', { method: 'POST', data: { ticket },
    headers: { Origin: server.origin, 'Content-Type': 'application/json' } });
  async function authenticate() {
    const response = await exchange();
    assert.equal(response.status, 200, response.body);
    const cookie = response.headers['set-cookie'][0].split(';')[0];
    const csrf = response.json().csrf;
    const headers = { Cookie: cookie, Origin: server.origin, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' };
    const post = (path, data, overrides = {}) => req(path, { method: 'POST', data, headers: { ...headers, ...overrides } });
    const get = (path) => req(path, { headers: { Cookie: cookie } });
    return { post, get, cookie, csrf };
  }
  return { dir, service, server, captures, req, exchange, authenticate };
}

const direct = (adapter, text, id = '42', from = '456789') => ({
  platform: adapter.platform, botId: adapter.botId, eventId: id, senderId: from,
  dmId: from, text, receivedAt: Date.now(),
});

test('loopback wizard enforces Host, exact Origin, same-origin fetch, media type, session cookie and CSRF', async (t) => {
  const { authenticate, exchange, req, server } = await setup(t);
  const page = await req('/');
  assert.equal(page.status, 200);
  assert.match(page.body, /Regenerate PIN/);
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(page.headers['cache-control'], 'no-store, max-age=0');
  assert.equal(page.headers['access-control-allow-origin'], undefined);
  assert.equal((await req('/app.js')).status, 200);
  assert.equal((await req('/api/status')).status, 401);
  assert.equal((await req('/', { headers: { Host: 'rebound.example' } })).status, 403);
  assert.equal((await req('/api/bootstrap', { method: 'POST', data: {}, headers: { Origin: 'null' } })).status, 403);
  const { post, get, cookie } = await authenticate();
  assert.equal((await exchange()).status, 403, 'the ticket is single-use');
  for (const headers of [
    { Origin: 'https://evil.example' },
    { Origin: 'null' },
    { Origin: '' },
    { Origin: server.origin + '/' },
    { Host: '127.0.0.1' },
    { 'Sec-Fetch-Site': 'same-site' },
    { 'X-CSRF-Token': '' },
    { 'X-CSRF-Token': 'x'.repeat(43) },
  ]) assert.equal((await post('/api/unbind', { confirm: true }, headers)).status, 403);
  assert.equal((await post('/api/unbind', { confirm: true }, { Cookie: '' })).status, 401);
  assert.equal((await post('/api/unbind', { confirm: true }, { 'Content-Type': 'application/x-www-form-urlencoded' })).status, 415);
  const noOrigin = await req('/api/unbind', { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    data: { confirm: true } });
  assert.equal(noOrigin.status, 403);
  assert.equal((await get('/api/unbind')).status, 404);
  assert.equal((await post('/api/stickers/sync', {}, { 'X-CSRF-Token': '' })).status, 403);
  assert.equal((await post('/api/stickers/sync', {}, { Cookie: '' })).status, 401);
  assert.equal((await post('/api/stickers/sync', {})).status, 409);
});

test('update preferences and dismissals persist, and update actions require the local session', async (t) => {
  let calls = 0;
  const { authenticate, req, dir, service } = await setup(t, undefined, {
    updateFetcher: async () => {
      calls++;
      return Response.json([{ tag_name: 'v12.0.0', draft: false, prerelease: false, assets: [] }]);
    },
  });
  const { post, get } = await authenticate();
  assert.equal((await req('/api/updates/check', { method: 'POST', data: {} })).status, 403);
  assert.equal((await post('/api/updates/check', {}, { Cookie: '' })).status, 401);
  assert.equal((await post('/api/updates/check', {}, { 'X-CSRF-Token': '' })).status, 403);
  assert.equal((await get('/api/updates/check')).status, 404);
  const defaults = (await get('/api/status')).json().updates;
  assert.equal(defaults.automaticChecks, true);
  assert.equal(defaults.automaticInstall, false);
  assert.equal((await post('/api/updates/preferences', { automaticChecks: false, automaticInstall: true })).status, 400);
  assert.equal((await post('/api/updates/preferences', { automaticChecks: false, automaticInstall: false })).status, 200);
  assert.equal(calls, 0);
  assert.equal((await post('/api/updates/check', {})).status, 200);
  const available = (await get('/api/status')).json().updates.available;
  assert.equal(available.version, '12.0.0');
  assert.equal(available.installable, false);
  assert.equal((await post('/api/updates/install', {})).status, 409);
  assert.equal((await post('/api/updates/dismiss', { version: '0.1.0' })).status, 409);
  assert.equal((await post('/api/updates/dismiss', { version: available.version })).status, 200);
  assert.equal((await get('/api/status')).json().updates.dismissed, true);
  await service.close();
  const restarted = new InstanceStore(dir);
  try {
    assert.deepEqual(restarted.updatePreferences(), { automaticChecks: false, automaticInstall: false, dismissedVersion: '12.0.0' });
  } finally { restarted.close(); }
});

test('bootstrap ticket and established session expire', async (t) => {
  let clock = 1234567;
  const old = await setup(t, () => clock);
  clock += 300_000;
  assert.equal((await old.exchange()).status, 403);
  const fresh = await setup(t, () => clock);
  const response = await fresh.exchange();
  assert.equal(response.status, 200);
  assert.match(response.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/);
  const cookie = response.headers['set-cookie'][0].split(';')[0];
  clock += 8 * 60 * 60_000;
  assert.equal((await fresh.req('/api/status', { headers: { Cookie: cookie } })).status, 401);
});

test('wizard saves credentials, pairs by DM, routes only the owner and cancels old outbox on unbind', async (t) => {
  const { authenticate, captures, dir } = await setup(t);
  const { post, get } = await authenticate();
  const status = async () => (await get('/api/status')).json();
  const configure = await post('/api/engine', { backend: 'gemini-api', model: fixtureModel, key: ENGINE_KEY });
  assert.equal(configure.status, 200, configure.body);
  const connected = await post('/api/platform', { platform: 'telegram', token: BOT_KEY });
  assert.equal(connected.status, 200, connected.body);
  const prior = (await status()).pairing.pin;
  assert.equal((await post('/api/pin', {})).status, 200);
  const pin = (await status()).pairing.pin;
  assert.notEqual(prior, pin);
  const adapter = captures.adapters.at(-1);
  assert.equal(existsSync(join(dir, 'profiles')), false);
  adapter.onEvent(direct(adapter, 'not a PIN', 'bad'));
  assert.equal(existsSync(join(dir, 'profiles')), false);
  adapter.onEvent(direct(adapter, pin, 'pair'));
  adapter.onEvent(direct(adapter, pin, 'contender', '777777'));
  await post('/api/profile/open', { file: 'USER.md' }); // Joins the same queue.
  assert.equal((await status()).owner.senderId, '456789');
  assert.deepEqual(captures.requests, []);
  adapter.onEvent(direct(adapter, pin, 'pair'));
  adapter.onEvent(direct(adapter, 'alien', '11', '777777'));
  adapter.onEvent({ ...direct(adapter, 'old message', '12'), sentAt: 0 });
  adapter.onEvent(direct(adapter, 'owner message', '13'));
  adapter.onEvent(direct(adapter, 'owner message repeat', '13'));
  await post('/api/profile/open', { file: 'USER.md' });
  assert.equal(captures.requests.length, 1);
  assert.equal(captures.sends.length, 3);
  assert.match(captures.sends[0].text, /Open your local Gemini-chan setup page/);
  assert.match(captures.sends[1].text, /Paired with Gemini-chan/);
  assert.match(captures.sends[2].text, /Reply \[redacted\]/);
  const db = new DatabaseSync(join(dir, 'profiles', 'gemini-chan', 'sessions.sqlite'));
  try {
    assert.deepEqual({ ...db.prepare('SELECT event_id, binding_generation FROM turns').get() },
      { event_id: '13', binding_generation: 1 });
    assert.equal(db.prepare('SELECT status FROM outbox').get().status, 'sent');
    db.exec("UPDATE outbox SET status='ready'");
    assert.equal((await post('/api/unbind', { confirm: false })).status, 400);
    assert.equal((await post('/api/unbind', { confirm: true })).status, 200);
    assert.equal(adapter.stopped, true);
    assert.equal(db.prepare('SELECT status FROM outbox').get().status, 'cancelled');
    assert.equal((await post('/api/reconnect', {})).status, 200);
    assert.equal((await post('/api/manual', { senderId: '456789' })).status, 200);
    adapter.onEvent(direct(adapter, 'from stopped connection', '15'));
    captures.adapters.at(-1).onEvent(direct(adapter, 'from new connection', '16'));
    await post('/api/profile/open', { file: 'USER.md' });
    assert.equal(captures.requests.length, 2);
    assert.equal(db.prepare("SELECT binding_generation FROM turns WHERE event_id='16'").get().binding_generation, 3);
  } finally { db.close(); }
});

test('profile editor uses version checks, backups and bounded allowlisted files', async (t) => {
  const { authenticate, dir } = await setup(t);
  const { post, get } = await authenticate();
  for (const file of ['USER.md', 'DIARY.md', 'MEMORY.md']) {
    const original = await post('/api/profile/open', { file });
    assert.equal(original.status, 200);
    const before = original.json();
    const updated = await post('/api/profile', { file, version: before.version, text: before.text + '\nA local note.\n' });
    assert.equal(updated.status, 200, updated.body);
    const path = join(dir, 'profiles', 'gemini-chan');
    assert.equal(readFileSync(join(path, 'backups', `${file}.0.bak`), 'utf8'), before.text);
    writeFileSync(join(path, file), 'Edit made elsewhere.');
    assert.equal((await post('/api/profile', { file, version: before.version, text: 'Stale update' })).status, 409);
    assert.equal(readFileSync(join(path, file), 'utf8'), 'Edit made elsewhere.');
  }
  assert.equal((await post('/api/profile/open', { file: '../private/instance.sqlite' })).status, 400);
  assert.equal((await post('/api/profile', { file: 'mood.json', text: '{}', version: null })).status, 400);
  const current = (await post('/api/profile/open', { file: 'USER.md' })).json();
  assert.equal((await post('/api/profile', { file: 'USER.md', version: current.version, text: 'a'.repeat(33_000) })).status, 422);
});

test('fake credentials cannot leak in model input, failed request, error response, log, outbox or platform text', async (t) => {
  const { authenticate, captures, dir } = await setup(t);
  const { post, get } = await authenticate();
  assert.equal((await post('/api/engine', { backend: 'gemini-api', key: ENGINE_KEY, model: fixtureModel })).status, 200);
  assert.equal((await post('/api/platform', { platform: 'telegram', token: BOT_KEY })).status, 200);
  const rejected = await post('/api/platform', { platform: 'telegram', token: FAILING_KEY });
  assert.equal(rejected.status, 422);
  const creds = [ENGINE_KEY, BOT_KEY, FAILING_KEY, TELEGRAM_URL, AUTH_VALUE, 'short-secret'];
  const input = `${ENGINE_KEY} ${BOT_KEY} ${FAILING_KEY} ${TELEGRAM_URL} Authorization: Bearer ${AUTH_VALUE}`;
  const saved = (await post('/api/profile/open', { file: 'USER.md' })).json();
  assert.equal((await post('/api/profile', { file: 'USER.md', version: saved.version, text: input })).status, 422);
  assert.equal((await post('/api/manual', { senderId: '456789' })).status, 200);
  const adapter = captures.adapters.at(-1);
  adapter.onEvent(direct(adapter, input, 'evt1'));
  adapter.onEvent(direct(adapter, 'trigger-failure ' + input, 'evt2'));
  await post('/api/profile/open', { file: 'USER.md' });
  assert.equal(captures.requests.length, 2);
  assert.equal(captures.sends.length, 3);
  assert.deepEqual(captures.logs, ['Companion backend\n']);
  const db = new DatabaseSync(join(dir, 'profiles', 'gemini-chan', 'sessions.sqlite'), { readOnly: true });
  try {
    const publicData = JSON.stringify([
      rejected.body, captures.requests, captures.sends, captures.logs, (await get('/api/status')).json(),
      db.prepare('SELECT * FROM outbox').all(), db.prepare('SELECT user_text, assistant_text FROM turns').all(),
    ]);
    for (const secret of creds) assert.equal(publicData.includes(secret), false, 'a credential escaped');
    assert.equal(readdirSync(join(dir, 'fake-secrets')).length, 3, 'the failed staged token was removed');
  } finally { db.close(); }
  assert.equal(redact('Authorization: "Basic something" https://api.telegram.org/bot1:short/getMe'), 'Authorization: [redacted] [redacted]');
});

test('CLI starts isolated setup, reports status, rejects duplicate start and can unbind after stop', { timeout: 20_000 }, async (t) => {
  let child;
  let closed;
  const dir = dataDir(t, async () => {
    if (child?.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  const windows = process.platform === 'win32';
  const env = { ...process.env, [windows ? 'USERPROFILE' : 'HOME']: dir };
  const cli = (args) => spawn(process.execPath, ['dist/cli/index.js', ...args, '--data-dir', dir],
    { env, stdio: ['ignore', 'pipe', 'pipe'] });
  async function finished(child) {
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const [code] = await once(child, 'close');
    return { code, output };
  }
  const store = new InstanceStore(dir);
  try { store.setUpdatePreferences({ automaticChecks: false, automaticInstall: false }); }
  finally { store.close(); }

  child = cli(['start', '--port', '0']);
  closed = once(child, 'close');
  // The test body reports launch errors. Keep cleanup from leaving a rejected promise unobserved.
  closed.catch(() => {});
  const url = await new Promise((resolve, reject) => {
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const found = /http:\/\/127\.0\.0\.1:\d+\/#ticket=[\w-]{43}/.exec(output);
      if (found) resolve(found[0]);
    });
    closed.then(() => reject(new Error('CLI stopped before opening setup')), reject);
  });
  const page = await fetch(url);
  assert.equal(page.status, 200);
  await page.text();
  const status = (await finished(cli(['status']))).output;
  assert.match(status, /Owner: unpaired/);
  assert.match(status, /Stickers: pair a bot to sync/);
  assert.equal((await finished(cli(['start', '--port', '0']))).code, 1);
  assert.match((await finished(cli(['unbind']))).output, /running setup page/);
  assert.ok(child.kill('SIGTERM'));
  // Node terminates the Windows child directly. Unix runs the CLI’s signal handler.
  assert.deepEqual(await closed, windows ? [null, 'SIGTERM'] : [0, null]);
  const unbound = await finished(cli(['unbind']));
  assert.equal(unbound.code, 0);
  assert.match(unbound.output, /next paired account will inherit/);
});

test('service restart restores the owner and sends only ready output, never ambiguous sends', async (t) => {
  const { authenticate, captures, dir, service } = await setup(t);
  const { post } = await authenticate();
  assert.equal((await post('/api/engine', { backend: 'gemini-api', model: fixtureModel, key: ENGINE_KEY })).status, 200);
  assert.equal((await post('/api/platform', { platform: 'telegram', token: BOT_KEY })).status, 200);
  assert.equal((await post('/api/manual', { senderId: '456789' })).status, 200);
  const adapter = captures.adapters.at(-1);
  adapter.onEvent(direct(adapter, 'first stored turn', 'first'));
  adapter.onEvent(direct(adapter, 'second stored turn', 'second'));
  await post('/api/profile/open', { file: 'USER.md' });
  assert.equal(captures.sends.length, 3);
  assert.match(captures.sends[0].text, /Paired with Gemini-chan/);
  const path = join(dir, 'profiles', 'gemini-chan', 'sessions.sqlite');
  let db = new DatabaseSync(path);
  try {
    db.exec("UPDATE outbox SET status='ready', payload=json_object('text','Ready on restart','stickers',json_array()) WHERE turn_id=(SELECT id FROM turns WHERE event_id='first')");
    db.exec("UPDATE outbox SET status='sending', payload=json_object('text','Ambiguous on restart','stickers',json_array()) WHERE turn_id=(SELECT id FROM turns WHERE event_id='second')");
  } finally { db.close(); }
  await service.close();
  const restored = new CompanionService({
    dataDir: dir, vault: new SecretStore(join(dir, 'fake-secrets')),
    createAdapter: (platform, token) => mockPlatform(platform, token, captures),
    createEngine: () => ({ model: fixtureModel, async generate() { return { finish: 'complete', text: 'Restored reply' }; } }),
  });
  try {
    await restored.initialize();
    assert.equal(restored.status().owner.senderId, '456789');
    assert.equal(restored.status().connected, true);
    assert.equal(captures.sends.length, 4);
    assert.equal(captures.sends.at(-1).text, 'Ready on restart');
    db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.deepEqual(db.prepare("SELECT outbox.status FROM outbox JOIN turns ON turns.id=outbox.turn_id ORDER BY turns.seq").all().map((row) => row.status), ['sent', 'unknown']);
    } finally { db.close(); }
    captures.adapters.at(-1).onEvent(direct(captures.adapters.at(-1), 'after restart', 'third'));
    await restored.readProfile('USER.md');
    assert.equal(captures.sends.at(-1).text, 'Restored reply');
  } finally { await restored.close(); }
});

test('auto-configures detected ACP and pairs by Telegram deep link while a 60-second sync is pending',
  { timeout: process.platform === 'win32' ? 30_000 : 3500 }, async (t) => {
    const captures = { adapters: [], sends: [] };
    const prompts = [];
    let syncs = 0;
    let finished = false;
    let warmed = 0;
    const { service, authenticate } = await setup(t, undefined, {
      detectAgy: async () => true,
      createAdapter(platform, token) {
        const adapter = mockPlatform(platform, token, captures);
        adapter.loadLocalAssets = (manifest) => { adapter.loaded = manifest.length; };
        adapter.syncAssets = async (_owner, _manifest, db, signal) => {
          syncs++;
          try { await delay(60_000, undefined, { signal }); }
          finally {
            assert.equal(db.prepare('SELECT 1 AS ok').get().ok, 1, 'stop waits before closing SQLite');
            finished = true;
          }
        };
        return adapter;
      },
      createEngine: () => ({ model: 'fixture', async warm() { warmed++; },
        async generate(request) { prompts.push(request); return { text: 'First reply', finish: 'complete' }; } }),
    });
    const { get, post } = await authenticate();
    assert.equal((await get('/api/status')).json().engine.backend, 'acp');
    assert.equal((await post('/api/platform', { platform: 'telegram', token: BOT_KEY })).status, 200);
    const adapter = captures.adapters[0];
    const { pin } = service.status().pairing;
    adapter.onEvent(direct(adapter, '/start', 'help'));
    adapter.onEvent(direct(adapter, '/start', 'help-again'));
    const receivedAt = Date.now();
    adapter.onEvent({ ...direct(adapter, `/start@test_bot ${pin}`, 'pin'), receivedAt });
    adapter.onEvent({ ...direct(adapter, 'First hello', 'chat'), receivedAt });
    await service.readProfile('USER.md');
    assert.equal(finished, false);
    assert.equal(syncs, 1);
    assert.equal(warmed, 1);
    assert.equal(adapter.loaded, 18);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0].latest, /First hello/);
    assert.deepEqual(captures.sends.map(({ text }) => text), [
      'Hi! Open your local Gemini-chan setup page on your computer and tap the 1-click Pair button (or send the 6-digit PIN shown there).',
      'Paired with Gemini-chan! Everything is ready—say hi anytime to start chatting.',
      'First reply',
    ]);
    assert.equal((await get('/api/status')).json().stickers.syncing, true);
    assert.equal((await post('/api/stickers/sync', {})).status, 200);
    await service.setEngine('acp');
    assert.equal(syncs, 1);
    await service.unbind();
    assert.equal(finished, true);
    assert.equal(service.status().stickers.syncing, false);
  });

test('unsupported media, missing engine and long text get feedback, and captions get typing heartbeats',
  { timeout: process.platform === 'win32' ? 30_000 : 12_000 }, async (t) => {
    const captures = { adapters: [], sends: [] };
    let typing = 0;
    let typingSignal;
    let sentRequest;
    let began;
    const started = new Promise((resolve) => { began = resolve; });
    let finishTurn;
    const reply = new Promise((resolve) => { finishTurn = resolve; });
    t.after(() => finishTurn({ finish: 'cancelled', text: '' }));
    const { service } = await setup(t, undefined, {
      createAdapter(platform, token) {
        const adapter = mockPlatform(platform, token, captures);
        adapter.sendTyping = async (_owner, signal) => {
          typing++;
          typingSignal = signal;
        };
        return adapter;
      },
      createEngine: () => ({ model: 'fixture', async generate(request) { sentRequest = request; began(); return reply; } }),
    });
    try {
      await service.setBot('telegram', BOT_KEY);
      await service.manual('456789');
      assert.match(captures.sends[0].text, /One last step/);
      const [adapter] = captures.adapters;
      const picture = { ...direct(adapter, '', 'photo'), hasMedia: true };
      adapter.onEvent(picture);
      adapter.onEvent(picture);
      adapter.onEvent({ ...direct(adapter, '', 'sticker'), hasMedia: true });
      adapter.onEvent(direct(adapter, 'Can you reply?', 'missing'));
      adapter.onEvent(direct(adapter, 'x'.repeat(8193), 'long'));
      assert.deepEqual(captures.sends.slice(1).map(({ text }) => text), [
        'I can’t open this attachment. Try a photo, GIF, sticker or short video.',
        'Open your local Gemini-chan setup page and save an AI engine first.',
        'That message is too long. Please split it into shorter messages.',
      ]);
      assert.equal(typing, 0);
      await service.setEngine('gemini-api', fixtureModel, ENGINE_KEY);
      adapter.onEvent({ ...direct(adapter, 'Here is the caption', 'caption'), hasMedia: true });
      await started;
      assert.equal(typing, 1);
      assert.match(sentRequest.latest, /Here is the caption[\s\S]*Only the accompanying text is available/);
      await delay(4100);
      assert.equal(typing, 2);
      finishTurn({ text: 'Thanks for the caption', finish: 'complete' });
      await service.readProfile('USER.md');
      assert.equal(typingSignal.aborted, true);
      assert.equal(captures.sends.at(-1).text, 'Thanks for the caption');
      await delay(4100);
      assert.equal(typing, 2);
    } finally { finishTurn({ finish: 'cancelled', text: '' }); }
  });

test('countTokens failures deliver the normal fallback as a backend error, and sticker sync can be retried safely',
  async (t) => {
    const captures = { adapters: [], sends: [], logs: [] };
    let attempts = 0;
    const { authenticate, service, dir } = await setup(t, undefined, {
      log: (msg) => captures.logs.push(msg),
      createAdapter(platform, token) {
        const adapter = mockPlatform(platform, token, captures);
        adapter.syncAssets = async () => {
          if (++attempts === 1) throw new Error(TELEGRAM_URL + BOT_KEY);
          adapter.readyAssets = 18;
        };
        return adapter;
      },
      createEngine: () => ({
        model: fixtureModel,
        async countTokens() { throw new Error(ENGINE_KEY + TELEGRAM_URL); },
        async generate() { assert.fail('countTokens must succeed before generating'); },
      }),
    });
    const { get, post } = await authenticate();
    await service.setEngine('gemini-api', fixtureModel, ENGINE_KEY);
    await service.setBot('telegram', BOT_KEY);
    await service.manual('456789');
    await setImmediate();
    assert.equal((await get('/api/status')).json().stickers.error, 'NETWORK_ERROR');
    assert.equal((await post('/api/stickers/sync', {})).status, 200);
    await setImmediate();
    assert.deepEqual((await get('/api/status')).json().stickers, { ready: 18, total: 18, syncing: false });
    const [adapter] = captures.adapters;
    adapter.onEvent(direct(adapter, 'turn with failed count', 'count-failure'));
    await service.readProfile('USER.md');
    assert.equal(captures.sends.length, 2);
    assert.ok(captures.sends.at(-1).text);
    assert.deepEqual(captures.logs, ['Companion assets\n', 'Companion backend\n']);
    const db = new DatabaseSync(join(dir, 'profiles', 'gemini-chan', 'sessions.sqlite'), { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT status FROM outbox').get().status, 'sent');
      assert.equal(JSON.parse(db.prepare('SELECT result FROM turns').get().result).finish, 'error');
      const output = JSON.stringify([captures.sends, captures.logs, (await get('/api/status')).json()]);
      for (const secret of [ENGINE_KEY, BOT_KEY, TELEGRAM_URL]) assert.ok(!output.includes(secret));
    } finally { db.close(); }
  });

test('a full chat queue gives a rate-limited busy reply without processing the overflow',
  { timeout: process.platform === 'win32' ? 30_000 : 3000 }, async (t) => {
    const captures = { adapters: [], sends: [] };
    let generated = 0;
    let release;
    const blocked = new Promise((resolve) => { release = resolve; });
    const { service } = await setup(t, undefined, {
      createAdapter: (platform, token) => mockPlatform(platform, token, captures),
      createEngine: () => ({
        model: fixtureModel,
        async generate() {
          if (++generated === 1) await blocked;
          return { text: 'Owner reply', finish: 'complete' };
        },
      }),
    });
    try {
      await service.setEngine('gemini-api', fixtureModel, ENGINE_KEY);
      await service.setBot('telegram', BOT_KEY);
      await service.manual('456789');
      const [adapter] = captures.adapters;
      for (let index = 0; index < 34; index++) adapter.onEvent(direct(adapter, 'Hello', 'evt-' + index));
      assert.deepEqual(captures.sends.slice(1).map(({ text }) => text),
        ['I have a full queue right now. Please try again in a moment.']);
      release();
      await service.readProfile('USER.md');
      assert.equal(generated, 32);
    } finally { release(); }
  });

test('only paired DM visuals are decoded, once, and no bytes survive the turn', async t => {
  const { service, captures, dir } = await setup(t);
  await service.setEngine('gemini-api', fixtureModel, ENGINE_KEY);
  await service.setBot('telegram', BOT_KEY);
  const adapter = captures.adapters.at(-1);
  let loads = 0;
  const media = [{ kind: 'image', async load(signal) {
    signal.throwIfAborted();
    loads++;
    return readFileSync(new URL('../characters/gemini-chan/avatar.jpg', import.meta.url));
  }}];
  const send = (id, text, user, items = media) => adapter.onEvent({
    ...direct(adapter, text, id, user), media: items, hasMedia: true,
  });
  send('unpaired', service.status().pairing.pin);
  assert.equal(service.status().owner, undefined);
  await service.manual('456789');
  send('not-owner', '', '777777');
  send('photo', '');
  send('photo', '');
  send('caption', 'What is this?');
  send('unavailable', '', undefined, [{kind: 'video', async load() { throw new Error(TELEGRAM_URL); }}]);
  adapter.onEvent(direct(adapter, 'And now?', 'after'));
  await service.readProfile('USER.md');
  assert.equal(loads, 2);
  assert.equal(captures.requests.length, 4);
  const [photo, caption, unavailable, after] = captures.requests;
  assert.equal(photo.images.length, 1);
  assert.equal(photo.images[0].readUInt16BE(0), 0xffd8);
  assert.match(photo.latest, /image \(1 frame\)/);
  assert.match(caption.latest, /What is this/);
  assert.equal(caption.images.length, 1);
  assert.match(unavailable.latest, /video \(unavailable\)/);
  assert.equal(unavailable.images, undefined);
  assert.equal(after.images, undefined);
  assert.ok(!JSON.stringify([captures.logs, unavailable, after]).includes(TELEGRAM_URL));
  const db = new DatabaseSync(join(dir, 'profiles', 'gemini-chan', 'sessions.sqlite'));
  try {
    assert.equal(db.prepare("SELECT user_text FROM turns WHERE event_id='photo'").get().user_text, '[Attachment: image (1 frame)]');
  } finally { db.close(); }
});
