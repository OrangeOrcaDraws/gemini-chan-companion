import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { ChannelType, Events, GatewayIntentBits, Partials } from 'discord.js';
import { assembleLatest, loadCharacter } from '../dist/core/promptAssembler.js';
import { redact, sha256 } from '../dist/core/text.js';
import { loadStickers, stickerHash } from '../dist/platforms/assetSync.js';
import { DiscordAdapter, discordTokenCandidate } from '../dist/platforms/discordAdapter.js';
import { TelegramAdapter, telegramHtmlParts } from '../dist/platforms/telegramAdapter.js';
import { CompanionService } from '../dist/setup/service.js';
import { openProfileDb } from '../dist/state/db.js';
import { InstanceStore } from '../dist/state/instanceStore.js';
import { SecretStore } from '../dist/state/secretStore.js';

const token = 'test-token-should-be-redacted';
const BOT = '111111111111111111';
const APP = '222222222222222222';
const USER = '333333333333333333';
const DM = '444444444444444444';
const options = (issues = []) => ({ sanitize: (text) => redact(text, [token]), report: (issue) => issues.push(issue),
  disconnected: (issue) => issues.push(issue) });
const bound = (platform) => platform === 'telegram'
  ? { platform, botId: '1234567', senderId: '7654321', dmId: '7654321', generation: 1 }
  : { platform, botId: BOT, senderId: USER, dmId: DM, generation: 1 };
const image = (id) => {
  const bytes = Buffer.from(`mock upload body ${id}`);
  return { id, emoji: '✨', variant: { bytes, hash: stickerHash(bytes) } };
};
const abortWait = (signal) => new Promise((_, reject) => {
  if (signal.aborted) reject(signal.reason);
  else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
});

function scratch(t, close) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'companion-platforms-')));
  t.after(async () => {
    await close?.();
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function telegramApi() {
  let update = 0;
  let uploaded = 0;
  const sets = new Map();
  const state = {
    sets, polls: [], texts: [], sentStickers: [], photos: [], writes: [], uploads: 0, uploadedHashes: [], rateLimit: false, dropChangeResponse: false,
    updates: [],
  };
  return {
    state,
    async getMe() { return { is_bot: true, username: 'fake_chan_bot', id: 1234567 }; },
    async getWebhookInfo() { return { url: state.webhook ?? '' }; },
    async setMyProfilePhoto(photo, signal) {
      assert.equal(photo.type, 'static');
      assert.equal(photo.photo.filename, 'avatar.jpg');
      assert.ok(signal instanceof AbortSignal && !signal.aborted);
      await state.uploadAvatar(await photo.photo.toRaw());
      return true;
    },
    async getUpdates(parameters, signal) {
      state.polls.push(parameters);
      if (state.pollError) throw state.pollError;
      if (!state.updates.length) return abortWait(signal);
      return state.updates.splice(0).map((data) => ({ update_id: ++update, ...data }));
    },
    async sendMessage(dm, text, meta) {
      if (state.rateLimit) {
        state.rateLimit = false;
        state.rateLimitedAt = Date.now();
        throw { error_code: 429, parameters: { retry_after: 1 } };
      }
      state.texts.push({ dm, text, meta });
      return { message_id: state.texts.length };
    },
    async sendPhoto(dm, photo) {
      if (state.rejectPhoto) throw { error_code: 400 };
      state.photos.push({ dm, name: photo.filename, bytes: await photo.toRaw() });
      return { message_id: 801 };
    },
    async sendSticker(dm, sticker) {
      state.sentStickers.push({ dm, sticker });
      if (state.rejectFileId && typeof sticker === 'string') throw { error_code: 400 };
      return { message_id: 800 };
    },
    async getStickerSet(name) {
      state.fetches = (state.fetches ?? 0) + 1;
      const stickers = sets.get(name);
      if (!stickers) throw { error_code: 400, description: 'Bad Request: STICKERSET_INVALID' };
      return { stickers: [...stickers] };
    },
    async uploadStickerFile(user, format, file) {
      assert.equal(user, 7654321);
      if (state.failAfter === state.uploads) throw new Error(token);
      assert.equal(format, 'static');
      state.uploadedHashes.push(stickerHash(await file.toRaw()));
      state.uploads++;
      const id = String(++uploaded);
      return { file_id: id, file_unique_id: `unique-${id}` };
    },
    async createNewStickerSet(user, name, title, initial) {
      assert.equal(user, 7654321);
      assert.match(name, /^geminichan_[a-f0-9]+_by_fake_chan_bot$/);
      assert.equal(title, 'Gemini-chan');
      state.writes.push('create');
      if (state.createError) throw state.createError;
      assert.equal(sets.has(name), false);
      sets.set(name, initial.map((item) => ({
        file_id: `sticker-${item.sticker}`,
        file_unique_id: state.reencodeSetIds ? `baked-${item.sticker}` : `unique-${item.sticker}`,
        emoji: item.emoji_list?.[0],
      })));
      if (state.dropChangeResponse) throw new Error(token);
      return true;
    },
    async addStickerToSet(user, name, item) {
      assert.equal(user, 7654321);
      assert.match(name, /_by_fake_chan_bot$/);
      state.writes.push('add');
      sets.get(name).push({
        file_id: `sticker-${item.sticker}`,
        file_unique_id: state.reencodeSetIds ? `baked-${item.sticker}` : `unique-${item.sticker}`,
        emoji: item.emoji_list?.[0],
      });
      if (state.dropChangeResponse) throw new Error(token);
      return true;
    },
  };
}

function telegramMessage(fields = {}) {
  return { date: Math.floor(Date.now() / 1000), from: { id: 7654321, is_bot: false },
    chat: { type: 'private', id: 7654321 }, text: 'hello', ...fields };
}

test('Telegram admits only real 1:1 user messages and sends sanitized HTML in 4096-unit parts', async (t) => {
  const api = telegramApi();
  api.state.updates.push({ message: telegramMessage() },
    { message: telegramMessage({ chat: { type: 'group', id: -12 } }) },
    { message: telegramMessage({ from: { id: 7654321, is_bot: true } }) },
    { message: telegramMessage({ from: { id: 7654320, is_bot: false } }) },
    { message: telegramMessage({ sender_chat: {} }) },
    { message: telegramMessage({ business_connection_id: 'x' }) },
    { message: telegramMessage({ sender_business_bot: {} }) },
    { message: telegramMessage({ via_bot: {} }) },
    { channel_post: telegramMessage() }, { business_message: telegramMessage() });
  const events = [];
  const adapter = new TelegramAdapter(token, options(), api);
  t.after(() => adapter.stop());
  const identity = await adapter.start((event) => events.push(event));
  await setImmediate();
  assert.deepEqual(identity, { platform: 'telegram', botId: '1234567', link: 'https://t.me/fake_chan_bot' });
  assert.equal(events.length, 1);
  assert.equal(events[0].senderId, '7654321');
  assert.deepEqual(api.state.polls[1].allowed_updates, ['message']);
  await adapter.sendText(bound('telegram'), `**${'👾'.repeat(4100)}** <script> ${token}`);
  assert.equal(api.state.texts.length, 3);
  assert.match(api.state.texts[0].text, /^<b>.*<\/b>$/u);
  assert.match(api.state.texts.at(-1).text, /&lt;script&gt; \[redacted\]/);
  assert.ok(api.state.texts.every(({ dm, text, meta }) => dm === '7654321' && meta.parse_mode === 'HTML'
    && text.replace(/<\/?b>/g, '').length <= 4096));
  assert.deepEqual(telegramHtmlParts('`<tag>` & javascript:alert(1)'), ['<code>&lt;tag&gt;</code> &amp; javascript:alert(1)']);
  assert.deepEqual(telegramHtmlParts('[Example](https://example.test/?x=1&y=2) [Unsafe](javascript:payload)'),
    ['<a href="https://example.test/?x=1&amp;y=2">Example</a> [Unsafe](javascript:payload)']);
});

test('Telegram preserves an existing webhook and reports a polling conflict without exposing its response', async () => {
  const api = telegramApi();
  api.state.webhook = 'https://example.invalid/user-webhook';
  const rejected = new TelegramAdapter(token, options(), api);
  await assert.rejects(rejected.start(() => {}), /^Error: webhook$/);
  assert.deepEqual(api.state.polls, []);
  await rejected.stop();
  const issues = [];
  api.state.webhook = '';
  api.state.pollError = { error_code: 409, description: `Terminated by out-of-process poll: ${token}` };
  const polling = new TelegramAdapter(token, options(issues), api);
  await polling.start(() => {});
  await setImmediate();
  assert.deepEqual(issues, ['telegram-conflict']);
  await polling.stop();
});

test('Telegram waits for retry_after before retrying a platform request', async (t) => {
  const api = telegramApi();
  const adapter = new TelegramAdapter(token, options(), api);
  t.after(() => adapter.stop());
  await adapter.start(() => {});
  api.state.rateLimit = true;
  await adapter.sendText(bound('telegram'), 'try this');
  assert.ok(Date.now() - api.state.rateLimitedAt >= 990);
  assert.equal(api.state.texts.length, 1);
});

test('Telegram reconciles lost create/append responses and does not upload again after two restarts', async (t) => {
  const api = telegramApi();
  api.state.reencodeSetIds = true;
  api.state.dropChangeResponse = true;
  const manifest = [{ ...image('first'), emoji: '🫡' }, { ...image('second'), emoji: '🤔' }, { id: 'fallback', emoji: '😳' }];
  const path = join(scratch(t), 'sessions.sqlite');
  for (let cycle = 0; cycle < 3; cycle++) {
    const adapter = new TelegramAdapter(token, options(), api);
    const db = openProfileDb(path);
    try {
      await adapter.start(() => {});
      await adapter.syncAssets(bound('telegram'), manifest, db);
      await adapter.sendAsset(bound('telegram'), 'first');
      await adapter.sendAsset(bound('telegram'), 'fallback');
      assert.equal(db.prepare("SELECT count(*) AS total FROM assets WHERE status='ready'").get().total, 2);
    } finally {
      await adapter.stop();
      db.close();
    }
  }
  assert.equal(api.state.uploads, 2);
  assert.deepEqual(api.state.writes, ['create', 'add']);
  assert.ok(api.state.sentStickers.every(({ sticker }) => sticker === 'sticker-1'));
  assert.ok(api.state.texts.every(({ text }) => text === '😳'));
});

test('Telegram pauses sticker reconciliation when two remote stickers share the same emoji', async (t) => {
  const api = telegramApi();
  const deleted = [];
  api.deleteStickerFromSet = async (id) => deleted.push(id);
  const owner = bound('telegram');
  const manifest = [{ ...image('first'), emoji: '🫡' }];
  const root = scratch(t);
  const initial = openProfileDb(join(root, 'initial.sqlite'));
  const db = openProfileDb(join(root, 'sessions.sqlite'));
  const adapter = new TelegramAdapter(token, options(), api);
  try {
    await adapter.start(() => {});
    await adapter.syncAssets(owner, manifest, initial);
    const [stickers] = api.state.sets.values();
    stickers.push({ file_id: 'user-added', file_unique_id: 'user-added', emoji: '🫡' });
    await assert.rejects(adapter.syncAssets(owner, manifest, db), /^Error: STICKER_MATCH_AMBIGUOUS$/);
    assert.equal(adapter.readyAssets, 0);
    assert.equal(db.prepare('SELECT status FROM assets').get().status, 'paused');
    assert.deepEqual(deleted, []);
    assert.equal(stickers.length, 2);
    assert.equal(api.state.uploads, 1);
    await adapter.sendAsset(owner, manifest[0].id);
    assert.deepEqual(await api.state.sentStickers[0].sticker.toRaw(), manifest[0].variant.bytes);
  } finally {
    await adapter.stop();
    initial.close();
    db.close();
  }
});

test('Telegram sends updated sticker bytes while preserving the older set and reusing the new set after restart', async (t) => {
  const origin = image('example');
  const updatedBytes = Buffer.from('new artwork');
  const updated = { ...origin, variant: { bytes: updatedBytes, hash: stickerHash(updatedBytes) } };
  const api = telegramApi();
  const owner = bound('telegram');
  const db = openProfileDb(join(scratch(t), 'sessions.sqlite'));
  const legacyName = `geminichan_${sha256(owner.senderId).slice(0, 14)}_by_fake_chan_bot`;
  const legacy = [{ file_id: 'legacy-file', file_unique_id: 'legacy-unique', emoji: origin.emoji }];
  api.state.sets.set(legacyName, [...legacy]);
  const adapter = new TelegramAdapter(token, options(), api);
  const restarted = new TelegramAdapter(token, options(), api);
  try {
    await adapter.start(() => {});
    await adapter.syncAssets(owner, [origin], db);
    assert.equal(api.state.sets.size, 2);
    await adapter.sendAsset(owner, origin.id);
    assert.equal(api.state.sentStickers.at(-1).sticker, 'sticker-1');

    adapter.loadLocalAssets([updated]);
    assert.equal(adapter.readyAssets, 0);
    await adapter.sendAsset(owner, updated.id);
    assert.deepEqual(await api.state.sentStickers.at(-1).sticker.toRaw(), updatedBytes);
    await adapter.syncAssets(owner, [updated], db);
    assert.equal(api.state.sets.size, 3);
    assert.deepEqual(api.state.sets.get(legacyName), legacy);
    assert.equal(api.state.uploads, 2);
    await adapter.stop();

    await restarted.start(() => {});
    await restarted.syncAssets(owner, [updated], db);
    assert.equal(api.state.sets.size, 3);
    assert.equal(api.state.uploads, 2);
    await restarted.sendAsset(owner, updated.id);
    assert.equal(api.state.sentStickers.at(-1).sticker, 'sticker-2');

    await restarted.syncAssets(owner, [origin], db);
    assert.equal(api.state.uploads, 2);
    await restarted.sendAsset(owner, origin.id);
    assert.equal(api.state.sentStickers.at(-1).sticker, 'sticker-1');
  } finally {
    await Promise.all([adapter.stop(), restarted.stop()]);
    db.close();
  }
});

function discordApi() {
  const state = { clients: [], sent: [], created: [], uploadedHashes: [], remote: new Map(), drop: false, intentFailures: 0 };
  function makeClient(config) {
    const client = new EventEmitter();
    state.clients.push({ client, config });
    client.user = { id: BOT, bot: true, setAvatar: (bytes) => state.uploadAvatar(bytes) };
    client.isReady = () => client.ready;
    client.application = {
      id: APP,
      emojis: {
        async fetch() { return new Map(state.remote); },
        async create({ name, attachment }) {
          const prefix = 'data:image/webp;base64,';
          assert.ok(attachment.startsWith(prefix));
          state.uploadedHashes.push(stickerHash(Buffer.from(attachment.slice(prefix.length), 'base64')));
          const id = String(state.created.length + 1);
          const emoji = { id, name };
          state.created.push(emoji);
          state.remote.set(id, emoji);
          if (state.drop) throw new Error(token);
          return emoji;
        },
      },
    };
    client.login = async () => {
      if (state.intentFailures > 0) {
        state.intentFailures--;
        client.emit(Events.ShardDisconnect, { code: 4014 });
        throw new Error(`Used disallowed intents: ${token}`);
      }
      client.ready = true;
      client.emit(Events.ClientReady);
    };
    client.destroy = async () => { client.ready = false; };
    const channel = { id: DM, type: ChannelType.DM, recipientId: USER,
      async send(data) {
        if (data.files && state.rejectAttachment) throw new Error('Attachment rejected');
        state.sent.push(data);
        return { id: String(state.sent.length) };
      } };
    client.channels = { async fetch(id) { assert.equal(id, DM); return channel; } };
    client.users = { async fetch(id) { return { id, bot: false, createDM: async () => channel }; } };
    return client;
  }
  return { state, makeClient };
}

const pack = new URL('../characters/gemini-chan/', import.meta.url);

test('loads the official avatar bytes and their SHA-256 hash from the character pack', () => {
  const bytes = readFileSync(new URL('avatar.jpg', pack));
  assert.equal(bytes.readUInt16BE(0), 0xffd8);
  assert.deepEqual(loadCharacter().avatar, { bytes, hash: createHash('sha256').update(bytes).digest('hex') });
});

test('character packs without a declared avatar or with a missing image still load', (t) => {
  const dir = scratch(t);
  for (const child of ['locales', 'stickers']) mkdirSync(join(dir, child));
  for (const name of ['SOUL.md', 'INNER.md', 'SUFFIX.md', 'SEED_DIARY.md', 'locales/en.json', 'stickers/manifest.json']) {
    copyFileSync(new URL(name, pack), join(dir, name));
  }
  const manifest = JSON.parse(readFileSync(new URL('character.json', pack), 'utf8'));
  const target = join(dir, 'character.json');
  const root = pathToFileURL(dir + '/');
  writeFileSync(target, JSON.stringify(manifest));
  assert.equal(loadCharacter(root).avatar, undefined);
  delete manifest.avatar;
  writeFileSync(target, JSON.stringify(manifest));
  assert.equal(loadCharacter(root).avatar, undefined);
});

test('Telegram sends the official JPEG as a multipart upload through Node fetch', async (t) => {
  const { bytes } = loadCharacter().avatar;
  const mock = t.mock.method(globalThis, 'fetch', async (url, init) => {
    const request = new Request(url, init);
    assert.equal(new URL(request.url).pathname.split('/').at(-1), 'setMyProfilePhoto');
    // Inspect the wire parts directly. Node 22.14's local FormData parser rejects
    // this grammY stream even though the complete multipart upload is present.
    const boundary = /boundary=(.+)$/.exec(request.headers.get('content-type'))?.[1];
    assert.ok(boundary);
    const raw = Buffer.from(await request.arrayBuffer()).toString('latin1');
    const [preamble, photoPart, filePart, epilogue] = raw.split(`--${boundary}`);
    assert.equal(preamble, '');
    assert.equal(epilogue, '--\r\n');
    const [photoHeaders, photoJson] = photoPart.split('\r\n\r\n');
    assert.match(photoHeaders, /content-disposition:\s*form-data;\s*name="photo"/i);
    const photo = JSON.parse(photoJson);
    assert.equal(photo.type, 'static');
    assert.match(photo.photo, /^attach:\/\//);
    const headersEnd = filePart.indexOf('\r\n\r\n');
    const fileHeaders = filePart.slice(0, headersEnd);
    assert.ok(fileHeaders.includes(`name="${photo.photo.slice('attach://'.length)}"`));
    assert.match(fileHeaders, /;\s*filename=(?:"avatar\.jpg"|avatar\.jpg)(?:\r\n|$)/);
    assert.deepEqual(Buffer.from(filePart.slice(headersEnd + 4, -2), 'latin1'), bytes);
    return Response.json({ ok: true, result: true });
  });
  await new TelegramAdapter(token, options()).syncAvatar(bytes);
  assert.equal(mock.mock.callCount(), 1);
});

function avatarFixture(t, platform) {
  const api = platform === 'telegram' ? telegramApi() : discordApi();
  const services = [];
  const dir = scratch(t, async () => {
    for (const service of services) await service.close();
  });
  const vault = new SecretStore(join(dir, 'fake-secrets'));
  const avatar = loadCharacter().avatar;
  const uploads = [];
  const logs = [];
  const create = () => {
    const service = new CompanionService({
      dataDir: dir, vault, detectAgy: async () => false, log: (message) => logs.push(message),
      createAdapter: (kind, key, opts) => kind === 'telegram'
        ? new TelegramAdapter(key, opts, api)
        : new DiscordAdapter(key, opts, api.makeClient),
    });
    services.push(service);
    return service;
  };
  api.state.uploadAvatar = async (bytes) => {
    assert.deepEqual(bytes, avatar.bytes);
    uploads.push(bytes);
  };
  return { api, avatar, create, dir, logs, uploads };
}

for (const label of ['Telegram', 'Discord']) {
  const platform = label.toLowerCase();
  test(`${label} uploads its official avatar once and skips the same hash on reconnect and restart`, async (t) => {
    const { avatar, create, dir, uploads, logs } = avatarFixture(t, platform);
    const original = create();
    await original.setBot(platform, token);
    await setImmediate();
    assert.equal(uploads.length, 1);
    await original.reconnect();
    await setImmediate();
    assert.equal(uploads.length, 1);
    await original.close();

    const store = new InstanceStore(dir);
    try { assert.equal(store.avatarHash(bound(platform)), avatar.hash); }
    finally { store.close(); }

    const restarted = create();
    await restarted.initialize();
    await setImmediate();
    assert.equal(restarted.status().connected, true);
    assert.equal(uploads.length, 1);
    assert.deepEqual(logs, []);
  });

  // Windows starts PowerShell for each real DPAPI operation in this fixture.
  test(`${label} pairs with an avatar upload pending and retries after a failure`, { timeout: process.platform === 'win32' ? 20_000 : 3000 }, async (t) => {
    const { api, create, logs, uploads } = avatarFixture(t, platform);
    const upload = api.state.uploadAvatar;
    const pending = Promise.withResolvers();
    api.state.uploadAvatar = async (bytes) => {
      await upload(bytes);
      await pending.promise;
      throw new Error(token);
    };

    const service = create();
    await service.setBot(platform, token);
    assert.match(service.status().pairing.pin, /^\d{6}$/);
    await service.reconnect();
    await service.manual(bound(platform).senderId);
    assert.equal(service.status().owner.senderId, bound(platform).senderId);
    assert.equal(uploads.length, 1);
    assert.deepEqual(logs, []);

    pending.resolve();
    await setImmediate();
    assert.deepEqual(logs, [`Companion ${platform} avatar sync failed.\n`]);
    assert.equal(service.status().connected, true);
    api.state.uploadAvatar = upload;
    await service.reconnect();
    await setImmediate();
    assert.equal(uploads.length, 2);
    assert.equal(service.status().owner.senderId, bound(platform).senderId);
  });
}

const encoded = (id) => Buffer.from(id).toString('base64url') + '.test.signature';
const discordMessage = (fields = {}) => ({
  id: '123', guildId: null, channel: { type: ChannelType.DM }, channelId: DM,
  author: { id: USER, bot: false }, content: 'hello', createdTimestamp: Date.now(), ...fields,
});

test('Discord checks the token candidate against the application ID, filters messages and splits DM text without mentions', async (t) => {
  assert.equal(discordTokenCandidate(encoded(APP)), APP);
  assert.equal(discordTokenCandidate(encoded('nondigits')), undefined);
  assert.equal(discordTokenCandidate('!'), undefined);
  const { state, makeClient } = discordApi();
  const adapter = new DiscordAdapter(encoded(BOT), options(), makeClient);
  t.after(() => adapter.stop());
  const events = [];
  const current = await adapter.start((event) => events.push(event));
  const link = new URL(current.link);
  assert.equal(link.origin, 'https://discord.com');
  assert.equal(link.searchParams.get('client_id'), APP);
  assert.equal(link.searchParams.get('scope'), 'bot');
  assert.equal(link.searchParams.get('permissions'), '0');
  const { client, config } = state.clients[0];
  assert.ok(config.intents.includes(GatewayIntentBits.DirectMessages));
  assert.ok(!config.intents.includes(GatewayIntentBits.MessageContent));
  assert.deepEqual(config.partials, [Partials.Channel]);
  for (const message of [discordMessage(),
    discordMessage({ guildId: 'guild' }),
    discordMessage({ channel: { type: ChannelType.GroupDM } }),
    discordMessage({ author: { id: USER, bot: true } }),
    discordMessage({ system: true }), discordMessage({ webhookId: 'webhook' })]) {
    client.emit(Events.MessageCreate, message);
  }
  assert.equal(events.length, 1);
  assert.equal(events[0].senderId, USER);
  assert.deepEqual(await adapter.manualRoute(USER), { platform: 'discord', botId: BOT, senderId: USER, dmId: DM });
  await adapter.sendText(bound('discord'), 'x'.repeat(1999) + '👾'.repeat(1000) + ' @everyone ' + token);
  assert.ok(state.sent.every(({ content, allowedMentions }) => content.length <= 2000
    && content === content.toWellFormed() && !allowedMentions.parse.length));
  assert.equal(state.sent.length, 3);
  assert.match(state.sent.at(-1).content, /\[redacted\]$/);
});

test('Discord retries 4014 with the minimal intents exactly once, then reports the Developer Portal issue', async () => {
  const { state, makeClient } = discordApi();
  const issues = [];
  state.intentFailures = 1;
  const adapter = new DiscordAdapter(token, options(issues), makeClient);
  await adapter.start(() => {});
  assert.equal(state.clients.length, 2);
  assert.deepEqual(state.clients[1].config.intents, [GatewayIntentBits.DirectMessages]);
  state.clients[1].client.emit(Events.ShardDisconnect, { code: 4014 });
  await setImmediate();
  assert.deepEqual(issues, ['discord-intents']);
  assert.equal(state.clients.length, 2);
  await adapter.stop();
});

test('Discord reconciles application emoji after an ambiguous response and across two restarts', async (t) => {
  const { state, makeClient } = discordApi();
  state.drop = true;
  const path = join(scratch(t), 'sessions.sqlite');
  const manifest = [image('first'), { id: 'fallback', emoji: '🫂' }];
  for (let cycle = 0; cycle < 3; cycle++) {
    const db = openProfileDb(path);
    const adapter = new DiscordAdapter(token, options(), makeClient);
    try {
      await adapter.start(() => {});
      await adapter.syncAssets(bound('discord'), manifest, db);
      await adapter.sendAsset(bound('discord'), 'first');
      await adapter.sendAsset(bound('discord'), 'fallback');
      assert.equal(db.prepare("SELECT remote_id FROM assets WHERE status='ready'").get().remote_id, '1');
    } finally {
      await adapter.stop();
      db.close();
    }
  }
  assert.equal(state.created.length, 1);
  assert.match(state.sent[0].content, /^<:gc_[a-f0-9_]+:1>$/);
  assert.equal(state.sent[5].content, '🫂');
});

test('asset variants require known authorization, platform dimensions and matching content hash', (t) => {
  const dir = scratch(t);
  const path = join(dir, 'stickers');
  mkdirSync(path);
  const bytes = Buffer.alloc(30);
  bytes.write('RIFF');
  bytes.writeUInt32LE(22, 4);
  bytes.write('WEBPVP8X', 8);
  bytes.writeUInt32LE(10, 16);
  bytes.writeUIntLE(127, 24, 3);
  bytes.writeUIntLE(127, 27, 3);
  const variant = { file: 'valid.webp', sha256: stickerHash(bytes) };
  writeFileSync(join(path, variant.file), bytes);
  writeFileSync(join(path, 'manifest.json'), '\uFEFF' + JSON.stringify({ version: 1, stickers: [
    { id: 'valid', emoji: '✨', source: 'test fixture', license: 'MIT', variants: { discord: variant, telegram: variant } },
    { id: 'unlicensed', emoji: '👀', variants: { discord: variant } },
    { id: 'tampered', emoji: '😳', source: 'test fixture', license: 'MIT', variants: { discord: { ...variant, sha256: '0'.repeat(64) } } },
  ] }));
  const directory = pathToFileURL(path + '/');
  const discord = loadStickers('discord', directory);
  assert.equal(discord[0].variant.hash, variant.sha256);
  assert.equal(discord[1].variant, undefined);
  assert.equal(discord[2].variant, undefined);
  assert.equal(loadStickers('telegram', directory)[0].variant, undefined);
});

test('both adapters reconcile all 18 bundled stickers, with Discord preferring the 512px image', async (t) => {
  const telegram = telegramApi();
  const discord = discordApi();
  const fixtures = [
    ['telegram', () => new TelegramAdapter(token, options(), telegram), telegram.state.uploadedHashes],
    ['discord', () => new DiscordAdapter(token, options(), discord.makeClient), discord.state.uploadedHashes],
  ];
  const dir = scratch(t);
  for (const [platform, makeAdapter, uploadedHashes] of fixtures) {
    const manifest = loadStickers(platform, undefined, () => assert.fail(`Invalid bundled ${platform} sticker`));
    assert.equal(manifest.length, 18);
    assert.ok(manifest.every(({ variant }) => variant));
    for (let cycle = 0; cycle < 3; cycle++) {
      const db = openProfileDb(join(dir, `${platform}.sqlite`));
      const adapter = makeAdapter();
      try {
        await adapter.start(() => {});
        await adapter.syncAssets(bound(platform), manifest, db);
        assert.equal(db.prepare("SELECT count(*) AS total FROM assets WHERE status='ready'").get().total, 18);
        for (const { id } of manifest) await adapter.sendAsset(bound(platform), id);
        assert.deepEqual(uploadedHashes, manifest.map(({ variant }) => variant.hash));
      } finally {
        await adapter.stop();
        db.close();
      }
    }
  }
  assert.equal(telegram.state.sentStickers.length, 54);
  assert.ok(telegram.state.sentStickers.every(({ sticker }) => /^sticker-\d+$/.test(sticker)));
  assert.equal(discord.state.sent.length, 54);
  const display = loadStickers('telegram').map(({ id, variant }) => ({ name: `${id}.webp`, attachment: variant.bytes }));
  assert.deepEqual(discord.state.sent.map(({ files }) => files[0]), [...display, ...display, ...display]);

  const adapter = new DiscordAdapter(token, options(), discord.makeClient);
  const db = openProfileDb(join(dir, 'discord.sqlite'));
  try {
    await adapter.start(() => {});
    const manifest = loadStickers('discord');
    await adapter.syncAssets(bound('discord'), manifest, db);
    discord.state.rejectAttachment = true;
    await adapter.sendAsset(bound('discord'), manifest[0].id);
    assert.match(discord.state.sent.at(-1).content, /^<:gc_[a-f0-9_]+:\d+>$/);
  } finally {
    await adapter.stop();
    db.close();
  }
});

test('local PNG memes are available to both adapters and share the sticker cooldown', async (t) => {
  let stop;
  const dir = scratch(t, () => stop?.());
  for (const child of ['locales', 'stickers', 'memes']) mkdirSync(join(dir, child));
  for (const name of ['character.json', 'SOUL.md', 'INNER.md', 'SUFFIX.md', 'SEED_DIARY.md', 'locales/en.json', 'stickers/manifest.json']) {
    copyFileSync(new URL(name, pack), join(dir, name));
  }
  const id = 'meme_let_him_cook';
  const name = `${id}.png`;
  const emoji = '🍿';
  const description = 'Settling in to watch awkward drama.';
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/bJ8W9cAAAAASUVORK5CYII=', 'base64');
  const extra = Array.from({ length: 17 }, (_, index) => ({
    id: `meme_face_${index}`, emoji: '😂', description: 'Laughing with tears.',
  }));
  for (const asset of [{ id }, ...extra]) {
    writeFileSync(join(dir, 'memes', `${asset.id}.png`), bytes);
  }
  writeFileSync(join(dir, 'memes', 'manifest.json'), JSON.stringify({ memes: [
    { id, emoji, description },
    ...extra,
    { id: 'meme_missing', emoji, description },
    { id: 'meme_../escape', emoji, description },
  ] }));
  const character = loadCharacter(pathToFileURL(dir + '/'));
  assert.equal(character.memes.length, 18);
  assert.deepEqual(character.memes[0], { id, emoji, description, image: { name, bytes } });
  const state = { diary: [], memory: [], voice: [], mood: 'curious' };
  const optionsForTurn = { sanitize: (text) => text };
  const active = assembleLatest(character, state, 'What did I miss?', new Date(), optionsForTurn);
  assert.match(active.latest, /meme_let_him_cook/);
  assert.match(active.latest, /"meme_face_16","😂","Laughing with tears\."/);
  assert.match(active.latest, /favor meme_face_ images that match the emotion/);
  assert.ok(active.context.assets.has('meme_face_16'));
  assert.ok(active.context.assets.has(id));
  assert.equal(active.context.assets.has('meme_missing'), false);
  const cooling = assembleLatest(character, state, 'Ha!', new Date(), { ...optionsForTurn, stickerCooldown: true });
  assert.equal(cooling.context.assets.size, 0);
  assert.doesNotMatch(cooling.latest, /meme_let_him_cook/);

  for (const request of ['发个😂', '来个墨镜表情', '发一张 Let him cook 梗图', '发个你自己的表情包', '发个你的双按钮纠结表情包', '发个得意表情包', '能不能发个有点尴尬的梗图给我看看？', 'send me a meme', 'Could you show me a reaction pic?']) {
    const requested = assembleLatest(character, state, request, new Date(), { ...optionsForTurn, stickerCooldown: true });
    assert.ok(requested.context.assets.has(id));
    assert.doesNotMatch(requested.latest, /Sticker cooldown:/);
    assert.match(requested.latest, /Choose the matching available sticker or reaction meme/);
    const unsolicited = assembleLatest(character, state, request, new Date(), { ...optionsForTurn, stickerCooldown: true, proactive: true });
    assert.equal(unsolicited.context.assets.size, 0);
  }
  for (const discussion of ['😂', '我想聊聊你之前发的梗图', '发梗图的功能怎么做', '发给我一个关于如何制作梗图的教程', 'The prompt was “send me a meme”', 'send me the rules for using a meme', 'send me no meme']) {
    const discussed = assembleLatest(character, state, discussion, new Date(), { ...optionsForTurn, stickerCooldown: true });
    assert.equal(discussed.context.assets.size, 0);
  }

  const telegram = telegramApi();
  const discord = discordApi();
  const tg = new TelegramAdapter(token, options(), telegram);
  const dc = new DiscordAdapter(token, options(), discord.makeClient);
  const db = openProfileDb(join(dir, 'sessions.sqlite'));
  stop = async () => {
    try { await Promise.all([tg.stop(), dc.stop()]); } finally { db.close(); }
  };
  for (const [adapter, platform] of [[tg, 'telegram'], [dc, 'discord']]) {
    await adapter.start(() => {});
    adapter.loadLocalAssets([], character.memes);
    await adapter.syncAssets(bound(platform), [], db);
    assert.equal(adapter.readyAssets, 0);
    await adapter.sendAsset(bound(platform), id, () => true);
  }
  assert.deepEqual(telegram.state.photos, [{ dm: bound('telegram').dmId, name, bytes }]);
  assert.deepEqual(discord.state.sent[0].files, [{ attachment: bytes, name }]);
  discord.state.rejectAttachment = true;
  telegram.state.rejectPhoto = true;
  await dc.sendAsset(bound('discord'), id);
  await tg.sendAsset(bound('telegram'), id);
  assert.equal(discord.state.sent.at(-1).content, emoji);
  assert.equal(telegram.state.texts.at(-1).text, emoji);
  assert.equal(telegram.state.sentStickers.length, 0);
});

test('Telegram adopts caption and pure-media events and checks typing on the owner DM', async (t) => {
  const api = telegramApi();
  const typing = [];
  api.sendChatAction = async (...args) => { typing.push(args); };
  api.state.updates.push({ message: telegramMessage({ text: undefined, photo: [{}] }) },
    { message: telegramMessage({ text: undefined, sticker: {} }) },
    { message: telegramMessage({ text: undefined, caption: 'caption', voice: {} }) });
  const adapter = new TelegramAdapter(token, options(), api);
  t.after(() => adapter.stop());
  const events = [];
  await adapter.start((event) => events.push(event));
  await setImmediate();
  assert.deepEqual(events.map(({ text, hasMedia }) => [text, hasMedia]), [['', true], ['', true], ['caption', true]]);
  await adapter.sendTyping(bound('telegram'));
  assert.deepEqual(typing[0].slice(0, 3), ['7654321', 'typing', {}]);
});

for (const rejectFirst of [false, true]) {
  test(`Telegram heals 18 paused assets with a missing pack (rejected first: ${rejectFirst})`, async (t) => {
    const api = telegramApi();
    const adapter = new TelegramAdapter(token, options(), api);
    await adapter.start(() => {});
    const db = openProfileDb(join(scratch(t), 'sessions.sqlite'));
    try {
      const owner = bound('telegram');
      const manifest = loadStickers('telegram');
      const name = `geminichan_${sha256(owner.senderId).slice(0, 14)}_by_fake_chan_bot`;
      for (const asset of manifest) {
        db.prepare('INSERT INTO assets VALUES (?, ?, ?, ?, ?)').run(
          owner.botId, asset.id, asset.variant.hash, `${name}:old-${asset.id}`, 'paused');
      }
      if (rejectFirst) {
        api.state.createError = { error_code: 400, description: `Bad Request: PEER_ID_INVALID ${token}` };
        await assert.rejects(adapter.syncAssets(owner, manifest, db), /^Error: PEER_ID_INVALID$/);
        assert.equal(api.state.uploads, 1);
        assert.equal(api.state.fetches, 2);
        assert.deepEqual(api.state.writes, ['create']);
        assert.equal(db.prepare("SELECT count(*) AS n FROM assets WHERE status='pending'").get().n, 1);
        api.state.createError = undefined;
      }
      await adapter.syncAssets(owner, manifest, db);
      assert.equal(adapter.readyAssets, 18);
      assert.equal(db.prepare("SELECT count(*) AS n FROM assets WHERE status='ready'").get().n, 18);
      assert.equal(api.state.uploads, rejectFirst ? 19 : 18);
      assert.equal(api.state.writes.filter((write) => write === 'create').length, rejectFirst ? 2 : 1);
      api.state.rejectFileId = true;
      await adapter.sendAsset(owner, manifest[0].id);
      assert.equal(typeof api.state.sentStickers[0].sticker, 'string');
      assert.deepEqual(await api.state.sentStickers[1].sticker.toRaw(), manifest[0].variant.bytes);
      assert.deepEqual(api.state.texts, []);
    } finally { await adapter.stop(); db.close(); }
  });
}

test('Telegram preserves confirmed remote assets when a later upload fails and rejects invalid pack names locally', async (t) => {
  const api = telegramApi();
  const adapter = new TelegramAdapter(token, options(), api);
  const db = openProfileDb(join(scratch(t), 'sessions.sqlite'));
  const owner = bound('telegram');
  const manifest = [image('first'), image('second')];
  const invalidApi = telegramApi();
  invalidApi.getMe = async () => ({ id: 1234567, is_bot: true, username: 'bad__bot' });
  const invalid = new TelegramAdapter(token, options(), invalidApi);
  try {
    await adapter.start(() => {});
    await invalid.start(() => {});
    await assert.rejects(invalid.syncAssets(owner, manifest, db), /PACK_SHORT_NAME_INVALID/);
    assert.equal(invalidApi.state.fetches, undefined);
    api.state.failAfter = 1;
    await assert.rejects(adapter.syncAssets(owner, manifest, db), /^Error: NETWORK_ERROR$/);
    assert.equal(adapter.readyAssets, 1);
    await adapter.sendAsset(owner, 'first');
    assert.equal(api.state.sentStickers[0].sticker, 'sticker-1');
  } finally {
    await Promise.all([adapter.stop(), invalid.stop()]);
    db.close();
  }
});

test('Discord recreates zero-match historical paused and pending emoji and accepts captioned and pure attachments', async (t) => {
  const { makeClient, state } = discordApi();
  const adapter = new DiscordAdapter(encoded(BOT), options(), makeClient);
  const db = openProfileDb(join(scratch(t), 'sessions.sqlite'));
  const owner = bound('discord');
  try {
    const seen = [];
    await adapter.start((event) => seen.push(event));
    const { client } = state.clients[0];
    client.emit(Events.MessageCreate, discordMessage({ content: '', attachments: new Map([['a', {}]]) }));
    client.emit(Events.MessageCreate, discordMessage({ content: 'caption', stickers: new Map([['s', {}]]) }));
    assert.deepEqual(seen.map(({ hasMedia, text }) => [hasMedia, text]), [[true, ''], [true, 'caption']]);
    const manifest = [image('paused'), image('pending')];
    for (const asset of manifest) {
      db.prepare('INSERT INTO assets VALUES (?, ?, ?, NULL, ?)').run(owner.botId, asset.id, asset.variant.hash, asset.id);
    }
    await adapter.syncAssets(owner, manifest, db);
    assert.equal(adapter.readyAssets, 2);
    await adapter.syncAssets(owner, manifest, db);
    assert.equal(state.created.length, 2);
  } finally { await adapter.stop(); db.close(); }
});

test('both platforms stop split text at the next dispatch check', async (t) => {
  const api = telegramApi();
  const discord = discordApi();
  const telegram = new TelegramAdapter(token, options(), api);
  const chat = new DiscordAdapter(encoded(BOT), options(), discord.makeClient);
  t.after(() => Promise.all([telegram.stop(), chat.stop()]));
  await telegram.start(() => {});
  await chat.start(() => {});
  await telegram.sendText(bound('telegram'), 'a'.repeat(8192), () => api.state.texts.length === 0);
  await chat.sendText(bound('discord'), 'a'.repeat(8192), () => discord.state.sent.length === 0);
  assert.equal(api.state.texts.length, 1);
  assert.equal(discord.state.sent.length, 1);
});
