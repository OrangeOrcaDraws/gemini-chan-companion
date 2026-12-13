import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import sharp from 'sharp';
import { decodeMedia } from '../dist/core/mediaDecoder.js';

const signal = () => new AbortController().signal;
const frames = (data, kind) => decodeMedia(data, kind, signal());
const mean = async (frame) => (await sharp(frame).stats()).channels.map((channel) => channel.mean);
const checkFrames = (items, count) => {
  assert.equal(items.length, count);
  assert.ok(items.every((item) => Buffer.isBuffer(item) && item.toString('hex', 0, 3) === 'ffd8ff'));
  assert.ok(items.reduce((total, item) => total + item.length, 0) <= 540 * 1024);
};

test('decodes static images and WebP stickers to single bounded JPEGs without source metadata', async () => {
  const image = sharp({ create: { width: 1300, height: 720, channels: 4, background: '#b03a2e' } }).withMetadata();
  for (const [format, kind] of [['png', 'image'], ['jpeg', 'image'], ['webp', 'sticker'], ['avif', 'image']]) {
    const result = await frames(await image.clone()[format]().toBuffer(), kind);
    checkFrames(result, 1);
    const meta = await sharp(result[0]).metadata();
    assert.equal(meta.width, 768);
    assert.equal(meta.exif, undefined);
  }
});

test('samples GIF and animated WebP frame sequences in order', async () => {
  const width = 32;
  const pageHeight = 32;
  const height = pageHeight * 3;
  const channels = 3;
  const data = Buffer.alloc(width * height * channels);
  for (let pixel = 0; pixel < width * height; pixel++) {
    data[pixel * 3 + Math.floor(pixel / (width * pageHeight))] = 235;
  }
  for (const format of ['gif', 'webp']) {
    const input = await sharp(data, { raw: { width, height, pageHeight, channels } })
      [format]({ delay: [150, 150, 150] }).toBuffer();
    const result = await frames(input, 'animation');
    checkFrames(result, 3);
    for (const [index, item] of result.entries()) {
      const levels = await mean(item);
      assert.ok(levels[index] > 180);
      assert.ok(levels[(index + 1) % 3] < 30);
    }
  }
});

const lottie = {
  v: '5.9.0', fr: 30, ip: 0, op: 30, w: 64, h: 64, nm: 'Test sticker',
  layers: [{ ty: 1, ip: 0, op: 30, st: 0, sr: 1, sw: 64, sh: 64, sc: '#eb0a14',
    ks: { a: { a: 0, k: [0, 0, 0] }, p: { a: 0, k: [0, 0, 0] }, s: { a: 0, k: [100, 100, 100] },
      r: { a: 0, k: 0 }, o: { a: 0, k: 100 } } }],
};

test('renders Lottie and gzipped Telegram TGS locally and rejects external assets', async () => {
  for (const input of [Buffer.from(JSON.stringify(lottie)), gzipSync(JSON.stringify(lottie))]) {
    const result = await frames(input, 'lottie');
    checkFrames(result, 4);
    const [red, green, blue] = await mean(result[2]);
    assert.ok(red > 210 && green < 40 && blue < 40);
  }
  await assert.rejects(frames(Buffer.from(JSON.stringify({
    ...lottie, assets: [{ id: 'image', p: 'etc/passwd', u: '/' }],
  })), 'lottie'), /Could not decode/);
});

test('rejects misleading or excessive data and honours cancellation', async () => {
  await assert.rejects(frames(Buffer.from('<svg/>'), 'image'), /Unsupported media format/);
  await assert.rejects(frames(Buffer.from('GIF89a'), 'image'), /Could not decode/);
  await assert.rejects(frames(Buffer.alloc(20 * 1024 * 1024 + 1), 'video'), /20 MiB limit/);
  const data = await sharp({ create: { width: 32, height: 32, channels: 3, background: 'red' } }).png().toBuffer();
  const controller = new AbortController();
  const inProgress = decodeMedia(data, 'image', controller.signal);
  controller.abort();
  await assert.rejects(inProgress, { name: 'AbortError' });
});

const ffmpegProtocols = spawnSync('ffmpeg', ['-hide_banner', '-protocols'], { encoding: 'utf8' });
const ffprobeProtocols = spawnSync('ffprobe', ['-hide_banner', '-protocols'], { encoding: 'utf8' });
const videoAvailable = [ffmpegProtocols, ffprobeProtocols].every((tool) => tool.status === 0
  && /^ +fd\r?$/m.test(tool.stdout));

test('extracts distinct frames from MP4, WebM (video stickers) and APNG', { skip: !videoAvailable }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gemini-chan-media-test-'));
  try {
    const cases = [
      ['mp4', 'video', ['-t', '1.5', '-vf', 'format=yuv420p']],
      ['webm', 'sticker', ['-t', '1.5', '-vf', 'format=yuv420p']],
      ['apng', 'sticker', ['-frames:v', '3']],
    ];
    for (const [format, kind, options] of cases) {
      const path = join(directory, 'fixture.' + format);
      const fixture = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=56x40:rate=10',
        ...options, '-threads', '1', '-f', format, path], { timeout: 12000 });
      assert.equal(fixture.status, 0, format + ' ' + fixture.stderr.toString());
      const result = await frames(await readFile(path), kind);
      assert.ok(result.length >= 3 && result.length <= 4, format);
      checkFrames(result, result.length);
      assert.ok(new Set(result.map((frame) => frame.toString('base64'))).size >= 2, format);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
