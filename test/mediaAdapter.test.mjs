import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { ChannelType, Events, StickerFormatType } from 'discord.js';
import { TelegramAdapter } from '../dist/platforms/telegramAdapter.js';
import { DiscordAdapter } from '../dist/platforms/discordAdapter.js';
import { MAX_MEDIA_BYTES } from '../dist/platforms/mediaDownload.js';

const DISC_BOT = '123456789012345601';
const DISC_OWNER = '123456789012345602';
const DISC_DM = '123456789012345603';
const DISC_FILE = '123456789012345604';
const DISC_MSG = '123456789012345605';
const TG_TOKEN = '123456789:synthetic_test_credential';
const options = { sanitize: (text) => text, report: () => {} };
const signal = () => new AbortController().signal;

function telegramFixture(t, contents, getFile) {
  const source = contents.map((item, index) => ({
    update_id: index + 1,
    message: {
      date: Math.floor(Date.now() / 1000),
      chat: { id: 42, type: 'private' },
      from: { id: 42, is_bot: false },
      ...item,
    },
  }));
  const api = {
    getMe: async () => ({ id: 123456789, is_bot: true, username: 'fixture_chan_bot' }),
    getWebhookInfo: async () => ({ url: '' }),
    async getUpdates(_, abort) {
      if (source.length) return source.splice(0);
      await setTimeout(1000, undefined, { signal: abort });
      return [];
    },
    getFile,
  };
  const adapter = new TelegramAdapter(TG_TOKEN, options, api);
  t.after(() => adapter.stop());
  return adapter;
}

function discordFixture(t, rest) {
  const client = new EventEmitter();
  client.application = { id: DISC_BOT };
  client.user = { id: DISC_BOT, bot: true };
  client.login = async () => client.emit(Events.ClientReady);
  client.isReady = () => true;
  client.destroy = async () => {};
  client.rest = rest;
  const adapter = new DiscordAdapter('fixture', options, () => client);
  t.after(() => adapter.stop());
  return [adapter, (content, fields) => client.emit(Events.MessageCreate, {
    id: DISC_MSG,
    channelId: DISC_DM,
    channel: { type: ChannelType.DM },
    author: { id: DISC_OWNER, bot: false },
    content,
    ...fields,
  })];
}

test('Telegram queues photos, GIFs, stickers and videos without downloading until requested', async (t) => {
  const calls = [];
  const fileIds = [];
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(url.origin, 'https://api.telegram.org');
    assert.equal(request.redirect, 'error');
    assert.ok(request.signal instanceof AbortSignal);
    calls.push(url.pathname);
    return new Response('fixture');
  });
  const file = (file_id) => ({ file_id });
  const adapter = telegramFixture(t, [
    { photo: [{ width: 640, height: 480, ...file('best') }, { width: 320, height: 240, ...file('smaller') }], caption: 'look' },
    { animation: file('gif'), document: file('gif'), via_bot: {} },
    { sticker: file('static') },
    { sticker: { ...file('tgs'), is_animated: true } },
    { sticker: { ...file('webm'), is_video: true } },
    { video: file('video') },
    { document: { ...file('raw'), file_name: 'raw.png', mime_type: 'application/octet-stream' } },
    { document: { ...file('unknown'), file_name: 'test.svg', mime_type: 'image/svg+xml' } },
    { video: file('group'), chat: { id: -212, type: 'group' } },
    { text: '345678', via_bot: {} },
  ], async (id) => {
    fileIds.push(id);
    return { file_path: `photos/${id}.bin` };
  });
  const events = [];
  await adapter.start((event) => events.push(event));
  await setImmediate();
  assert.deepEqual(events.map((event) => event.media?.map(({ kind }) => kind)),
    [['image'], ['animation'], ['sticker'], ['lottie'], ['sticker'], ['video'], ['image'], undefined]);
  assert.equal(events[0].text, 'look');
  assert.equal(events[7].hasMedia, true);
  assert.deepEqual(fileIds, []);
  assert.deepEqual(calls, []);
  for (const event of events.slice(0, 7)) {
    assert.equal((await event.media[0].load(signal())).toString(), 'fixture');
  }
  assert.deepEqual(fileIds, ['best', 'gif', 'static', 'tgs', 'webm', 'video', 'raw']);
  assert.equal(calls.length, 7);
});

test('Telegram rejects private paths, redirects, oversized files and cancelled requests without exposing details', async (t) => {
  const lookedUp = [];
  const adapter = telegramFixture(t, [
    { photo: [{ file_id: 'big', file_size: MAX_MEDIA_BYTES + 1 }] },
    { photo: [{ file_id: 'traversal' }] },
    { video: { file_id: 'declared' } },
    { video: { file_id: 'sent' } },
    { video: { file_id: 'redirect' } },
    { animation: { file_id: 'cancelled' } },
  ], async (id) => {
    lookedUp.push(id);
    return { file_path: id === 'traversal' ? '../token' : `files/${id}.mp4` };
  });
  const fetched = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const file = url.pathname.split('/').at(-1);
    fetched.push(file);
    if (file === 'declared.mp4') return new Response('fixture', {
      headers: { 'content-length': String(MAX_MEDIA_BYTES + 1) },
    });
    if (file === 'sent.mp4') {
      return new Response(new ReadableStream({
        start(controller) {
          const part = new Uint8Array(1024 * 1024);
          for (let count = 0; count < 21; count++) controller.enqueue(part);
          controller.close();
        },
      }));
    }
    assert.equal(options.redirect, 'error');
    throw new Error(`mock redirect with URL containing ${TG_TOKEN}`);
  });
  const events = [];
  await adapter.start((event) => events.push(event));
  await setImmediate();
  for (const event of events.slice(0, 5)) {
    await assert.rejects(event.media[0].load(signal()), /^Error: Could not download the attachment\.$/);
  }
  await assert.rejects(events[5].media[0].load(AbortSignal.abort()), /^Error: Could not download the attachment\.$/);
  assert.deepEqual(lookedUp, ['traversal', 'declared', 'sent', 'redirect']);
  assert.deepEqual(fetched, ['declared.mp4', 'sent.mp4', 'redirect.mp4']);
});

test('Discord uses only the attachment CDN and caps the number of items', async (t) => {
  const [adapter, emit] = discordFixture(t);
  const events = [];
  await adapter.start((event) => events.push(event));
  const captured = [];
  t.mock.method(globalThis, 'fetch', async (url, { redirect }) => {
    assert.equal(redirect, 'error');
    captured.push(url.href);
    return new Response('fixture');
  });
  const cdn = `https://cdn.discordapp.com/attachments/${DISC_DM}/${DISC_FILE}`;
  const files = [
    { url: `${cdn}/untrusted.png`.replace('cdn.discordapp.com', 'cdn.discordapp.com.example.test'), name: 'untrusted.png' },
    { url: `${cdn}/still.png?hm=fixture`, name: 'still.png', contentType: 'image/png' },
    { url: `${cdn}/loop.gif`, contentType: 'image/gif' },
    { url: `${cdn}/movie.mp4`, name: 'movie.mp4' },
    { url: `${cdn}/raw.webp`, name: 'raw.webp', contentType: 'application/octet-stream' },
    { url: `${cdn}/fifth.jpg`, name: 'fifth.jpg' },
  ];
  const attachments = new Map(files.map((value, index) => [index, value]));
  emit('', { attachments, guildId: DISC_DM });
  emit('look', { attachments });
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].media.map(({ kind }) => kind), ['image', 'animation', 'video', 'image']);
  assert.equal(captured.length, 0);
  for (const item of events[0].media) await item.load(signal());
  assert.deepEqual(captured, files.slice(1, 5).map(({ url }) => url));
});

test('Discord uses the documented CDN routes for stickers and deferred Discord proxy URL for GIFs', async (t) => {
  const events = [];
  const calls = [];
  const proxy = 'https://media.discordapp.net/external/key/https/media.tenor.com/fixture.mp4';
  let restCalls = 0;
  const [adapter, emit] = discordFixture(t, {
    async get(route, { signal }) {
      assert.ok(signal instanceof AbortSignal);
      assert.equal(route, `/channels/${DISC_DM}/messages/${DISC_MSG}`);
      restCalls++;
      return { embeds: [{ type: 'gifv', video: { proxy_url: proxy } }] };
    },
  });
  await adapter.start((event) => events.push(event));
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(url.href);
    return new Response('fixture');
  });
  emit('', { stickers: new Map([
    ['png', { id: DISC_FILE, format: StickerFormatType.PNG }],
    ['apng', { id: DISC_FILE, format: StickerFormatType.APNG }],
    ['gif', { id: DISC_FILE, format: StickerFormatType.GIF }],
    ['lottie', { id: DISC_FILE, format: StickerFormatType.Lottie }],
  ]) });
  emit('https://tenor.com/view/test-gif-123', {});
  emit('https://example.test/test.gif', {});
  assert.deepEqual(events.map(({ media }) => media?.map(({ kind }) => kind)),
    [['sticker', 'sticker', 'sticker', 'lottie'], ['animation'], undefined]);
  assert.equal(restCalls, 0);
  assert.deepEqual(calls, []);
  for (const { media } of events.slice(0, 2)) {
    for (const item of media) await item.load(signal());
  }
  assert.equal(restCalls, 1);
  assert.deepEqual(calls, [
    `https://cdn.discordapp.com/stickers/${DISC_FILE}.png`,
    `https://cdn.discordapp.com/stickers/${DISC_FILE}.png`,
    `https://media.discordapp.net/stickers/${DISC_FILE}.gif`,
    `https://cdn.discordapp.com/stickers/${DISC_FILE}.json`,
    proxy,
  ]);
});
