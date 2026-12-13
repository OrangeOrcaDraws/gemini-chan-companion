import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { gunzipSync } from 'node:zlib';

export type MediaKind = 'image' | 'animation' | 'video' | 'sticker' | 'lottie';
const MAX_INPUT = 20 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 20_000_000;
const MAX_FRAMES = 4;
const MAX_FRAME_BYTES = 135 * 1024;
const MAX_DIMENSION = 768;
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

type Format = 'image' | 'lottie' | 'mov' | 'matroska' | 'apng';

function pngFrames(data: Buffer): number {
  for (let offset = 8; offset + 12 <= data.length;) {
    const length = data.readUInt32BE(offset);
    if (length > data.length - offset - 12) break;
    const type = data.toString('ascii', offset + 4, offset + 8);
    if (type === 'acTL' && length === 8) return data.readUInt32BE(offset + 8);
    if (type === 'IDAT') break;
    offset += length + 12;
  }
  return 1;
}

function identify(data: Buffer, kind: MediaKind): Format {
  if (kind === 'lottie') return 'lottie';
  if (data.subarray(0, 8).equals(PNG)) return pngFrames(data) > 1 ? 'apng' : 'image';
  if (data.toString('hex', 0, 4) === '1a45dfa3') return 'matroska';
  if (data.toString('ascii', 4, 8) === 'ftyp'
    && ['avif', 'avis'].includes(data.toString('ascii', 8, 12))) return 'image';
  if (['ftyp', 'moov', 'mdat', 'free', 'wide'].includes(data.toString('ascii', 4, 8))) return 'mov';
  if (data.toString('hex', 0, 3) === 'ffd8ff'
    || ['GIF87a', 'GIF89a'].includes(data.toString('ascii', 0, 6))
    || (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP')) return 'image';
  throw new Error('Unsupported media format.');
}

function sampleIndices(count: number): number[] {
  if (count <= MAX_FRAMES) return Array.from({ length: count }, (_, i) => i);
  return [0, 1, 2, 3].map((i) => Math.round(i * (count - 1) / 3));
}

async function encodeRaster(bytes: Buffer, options: import('sharp').SharpOptions = {}): Promise<Buffer> {
  const { default: sharp } = await import('sharp');
  for (const dimension of [MAX_DIMENSION, 512, 384]) {
    const jpeg = await sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS, failOn: 'error', ...options })
      .rotate()
      .resize(dimension, dimension, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 78 })
      .toBuffer();
    if (jpeg.length <= MAX_FRAME_BYTES) return jpeg;
  }
  throw new Error('Media frame exceeds the model input budget.');
}

async function rasterFrames(data: Buffer): Promise<Buffer[]> {
  const { default: sharp } = await import('sharp');
  const metadata = await sharp(data, { limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
  const pages = metadata.pages ?? 1;
  if (!metadata.width || !(metadata.pageHeight ?? metadata.height) || pages > 400
    || metadata.width * (metadata.pageHeight ?? metadata.height!) * pages > 96_000_000) {
    throw new Error('The image has too many pixels or frames.');
  }
  const frames: Buffer[] = [];
  for (const page of sampleIndices(pages)) frames.push(await encodeRaster(data, { page }));
  return frames;
}

function stickerJson(data: Buffer): string {
  const maxOutputLength = 2 * 1024 * 1024;
  const json = data.toString('hex', 0, 2) === '1f8b' ? gunzipSync(data, { maxOutputLength }) : data;
  if (json.length > maxOutputLength) throw new Error('Sticker is too large.');
  const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(json));
  let total = 0;
  function check(value: unknown, depth: number): void {
    if (++total > 180_000 || depth > 64) throw new Error('Sticker is too complex.');
    if (Array.isArray(value)) {
      for (const child of value) check(child, depth + 1);
    } else if (value !== null && typeof value === 'object') {
      for (const child of Object.values(value)) check(child, depth + 1);
    }
  }
  check(parsed, 0);
  if (!parsed || typeof parsed !== 'object') throw new Error('Invalid sticker.');
  const object = parsed as Record<string, unknown>;
  const { w, h, ip, op, fr, assets } = object;
  if (typeof w !== 'number' || w < 1 || w > 2048 || typeof h !== 'number' || h < 1 || h > 2048
    || typeof fr !== 'number' || fr < 1 || fr > 120 || typeof ip !== 'number' || typeof op !== 'number'
    || !Number.isFinite(ip) || !Number.isFinite(op) || op <= ip || op - ip > 1200 || !Array.isArray(object.layers)) {
    throw new Error('Invalid sticker dimensions or timing.');
  }
  // A reference to another composition is safe. Reject image, audio and font resources.
  if ((Array.isArray(assets) && assets.some((asset) => !asset || typeof asset !== 'object'
    || 'p' in asset || 'u' in asset || !Array.isArray(asset.layers))) || object.fonts) {
    throw new Error('Sticker contains unsupported assets.');
  }
  return JSON.stringify(object);
}

async function lottieFrames(data: Buffer): Promise<Buffer[]> {
  const json = stickerJson(data);
  const { DotLottie } = await import('@lottiefiles/dotlottie-web');
  const binary = await readFile(fileURLToPath(import.meta.resolve('@lottiefiles/dotlottie-web/dotlottie-player.wasm')));
  // Explicit local bytes prevent the library from trying its CDN URLs.
  DotLottie.setWasmUrl('data:application/wasm;base64,' + binary.toString('base64'));
  await DotLottie.preload();
  const width = 512;
  const height = 512;
  const player = new DotLottie({ canvas: { width, height }, data: json, autoplay: false,
    backgroundColor: '#ffffff', assetResolver: () => null });
  try {
    if (!player.isLoaded) {
      await new Promise<void>((resolve, reject) => {
        player.addEventListener('load', () => resolve());
        player.addEventListener('loadError', () => reject(new Error('Could not render the sticker.')));
      });
    }
    const frames: Buffer[] = [];
    for (const index of sampleIndices(Math.ceil(player.totalFrames))) {
      player.setFrame(index);
      const bytes = player.buffer;
      if (bytes?.length !== width * height * 4) throw new Error('Invalid sticker frame.');
      frames.push(await encodeRaster(Buffer.from(bytes), { raw: { width, height, channels: 4 } }));
    }
    return frames;
  } finally {
    player.destroy();
  }
}

function runRasterWorker(data: Buffer, format: 'image' | 'lottie', signal: AbortSignal): Promise<Buffer[]> {
  signal.throwIfAborted();
  const copy = Uint8Array.from(data);
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { decodeCompanionMedia: true, bytes: copy, format },
      transferList: [copy.buffer],
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 96 },
    });
    const abort = () => {
      void worker.terminate();
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    worker.once('message', (frames: Uint8Array[] | null) => {
      signal.removeEventListener('abort', abort);
      if (frames) resolve(frames.map((bytes) => Buffer.from(bytes)));
      else reject(new Error('Could not decode the attachment.'));
    });
    worker.once('error', () => reject(new Error('Could not decode the attachment.')));
    worker.once('exit', () => {
      signal.removeEventListener('abort', abort);
      reject(new Error('Attachment decoder exited.'));
    });
  });
}

if (!isMainThread && workerData?.decodeCompanionMedia === true) {
  const decode = workerData.format === 'lottie' ? lottieFrames : rasterFrames;
  void decode(Buffer.from(workerData.bytes)).then(
    (frames) => parentPort?.postMessage(frames),
    () => parentPort?.postMessage(null),
  );
}

async function binaryPath(name: 'ffmpeg' | 'ffprobe'): Promise<string> {
  if (process.platform === 'darwin') {
    for (const folder of ['/opt/homebrew/bin', '/usr/local/bin']) {
      const candidate = join(folder, name);
      try {
        await access(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Try the next standard location, then the installed service's PATH.
      }
    }
  }
  return name;
}

async function runMediaTool(name: 'ffmpeg' | 'ffprobe', args: string[], inputPath: string,
  cwd: string, signal: AbortSignal): Promise<Buffer> {
  const command = await binaryPath(name);
  const source = await open(inputPath, 'r');
  // execFile bounds stdout but does not accept an open file as stdin. Use spawn
  // so only an already-open descriptor is visible to the input protocol.
  try {
    signal.throwIfAborted();
    return await new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd, signal, windowsHide: true, killSignal: 'SIGKILL', stdio: [source.fd, 'pipe', 'ignore'],
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      });
      const output: Buffer[] = [];
      let size = 0;
      let overflow = false;
      child.stdout!.on('data', (chunk: Buffer) => {
        if (overflow) return;
        size += chunk.length;
        if (size > 4 * 1024 * 1024) {
          overflow = true;
          child.kill('SIGKILL');
        } else {
          output.push(chunk);
        }
      });
      let error: NodeJS.ErrnoException | undefined;
      child.once('error', (cause) => { error = cause; });
      child.once('close', (code) => {
        if (signal.aborted) reject(signal.reason);
        else if (error?.code === 'ENOENT') reject(new Error('FFmpeg and FFprobe are required to read this attachment.'));
        else if (code !== 0 || overflow || error) reject(new Error('Could not read the video or animated PNG.'));
        else resolve(Buffer.concat(output, size));
      });
    });
  } finally {
    await source.close();
  }
}

async function videoFrames(data: Buffer, format: 'mov' | 'matroska' | 'apng', signal: AbortSignal): Promise<Buffer[]> {
  const directory = await mkdtemp(join(tmpdir(), 'gemini-chan-media-'));
  const file = join(directory, 'upload');
  try {
    await writeFile(file, data, { mode: 0o600, flag: 'wx', signal });
    const input = ['-protocol_whitelist', 'fd', '-format_whitelist', format === 'mov'
      ? 'mov,mp4,m4a,3gp,3g2,mj2' : format === 'matroska' ? 'matroska,webm' : 'apng',
    '-probesize', '5000000', '-analyzeduration', '2000000', '-max_streams', '20',
    '-max_pixels', String(MAX_IMAGE_PIXELS), '-f', format];
    if (format === 'mov') input.push('-enable_drefs', '0', '-use_absolute_path', '0');
    const info = await runMediaTool('ffprobe', ['-v', 'error', '-max_alloc', '67108864', ...input,
      '-select_streams', 'V:0', '-show_entries', 'stream=width,height,duration:format=duration',
      '-of', 'json', 'fd:'], file, directory, signal);
    const metadata = JSON.parse(info.toString('utf8'));
    const stream = metadata.streams?.[0];
    if (!stream || !(stream.width > 0 && stream.height > 0) || stream.width * stream.height > MAX_IMAGE_PIXELS) {
      throw new Error('Video dimensions are unsupported.');
    }
    const rawDuration = Number(stream.duration ?? metadata.format?.duration);
    const times = Number.isFinite(rawDuration) && rawDuration > 0
      ? [0, 0.27, 0.54, 0.81].map((fraction) => fraction * rawDuration)
      : [0, 0.25, 0.75, 1.5];
    const pngCount = format === 'apng' ? pngFrames(data) : 0;
    if (pngCount > 400) throw new Error('Sticker is too long.');
    const frames: Buffer[] = [];
    for (const position of pngCount ? sampleIndices(pngCount) : times) {
      const seek = !pngCount && position > 0 ? ['-ss', position.toFixed(3)] : [];
      const filters = [`scale='min(${MAX_DIMENSION},iw)':'min(${MAX_DIMENSION},ih)':force_original_aspect_ratio=decrease`];
      if (pngCount) filters.unshift(`select=eq(n\\,${position})`);
      const frame = await runMediaTool('ffmpeg', ['-nostdin', '-v', 'error', '-max_alloc', '67108864',
        '-filter_threads', '1', '-threads', '1', ...input, ...seek, '-i', 'fd:', '-map', '0:V:0', '-an', '-sn', '-dn',
        '-frames:v', '1', '-vf', filters.join(','), '-threads', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1'],
      file, directory, signal);
      if (frame.length) frames.push((await runRasterWorker(frame, 'image', signal))[0]);
    }
    if (!frames.length) throw new Error('No video frames were available.');
    return frames;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Decode only bounded frames. The caller decides which authorized media bytes to download. */
export async function decodeMedia(data: Buffer, kind: MediaKind, signal: AbortSignal): Promise<Buffer[]> {
  if (!data.length || data.length > MAX_INPUT) throw new Error('Attachment exceeds the 20 MiB limit.');
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
  deadline.throwIfAborted();
  const format = identify(data, kind);
  const frames = format === 'image' || format === 'lottie'
    ? await runRasterWorker(data, format, deadline)
    : await videoFrames(data, format, deadline);
  if (!frames.length || frames.length > MAX_FRAMES || frames.some((frame) => !frame?.length || frame.length > MAX_FRAME_BYTES)) {
    throw new Error('Decoded frames exceed the model input budget.');
  }
  return frames;
}
