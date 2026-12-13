import type { IncomingMedia, IncomingMediaKind } from './types.js';

export const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
export const MAX_MEDIA_ITEMS = 4;

const IMAGE_FILE = /\.(?:jpe?g|png|webp|avif|heic|heif|bmp|tiff?)$/i;
const IMAGE_TYPE = /^image\/(?:jpe?g|png|webp|avif|hei[cf]|bmp|tiff?)$/i;
const ANIMATION_FILE = /\.(?:gif|apng)$/i;
const ANIMATION_TYPE = /^image\/(?:gif|apng)$/i;
const VIDEO_TYPE = /^video\/(?:mp4|webm|quicktime|x-m4v|mpeg|x-msvideo|x-matroska|3gpp|mp2t)$/i;
const VIDEO_FILE = /\.(?:mp4|webm|mov|m4v|mpeg|mpg|avi|mkv|3gp|mts|m2ts)$/i;

export function mediaKind(contentType?: string | null, name = ''): IncomingMediaKind | undefined {
  const type = contentType?.split(';', 1)[0].trim() ?? '';
  if (ANIMATION_TYPE.test(type)) return 'animation';
  if (IMAGE_TYPE.test(type)) return ANIMATION_FILE.test(name) ? 'animation' : 'image';
  if (VIDEO_TYPE.test(type)) return 'video';
  if (type && type !== 'application/octet-stream') return;
  if (ANIMATION_FILE.test(name)) return 'animation';
  if (IMAGE_FILE.test(name)) return 'image';
  if (VIDEO_FILE.test(name)) return 'video';
}

export function lazyMedia(kind: IncomingMediaKind, load: IncomingMedia['load']): IncomingMedia {
  return {
    kind,
    async load(signal) {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
      try {
        deadline.throwIfAborted();
        return await load(deadline);
      } catch {
        // Fetch and API errors can include a Telegram token or a signed Discord URL.
        throw new Error('Could not download the attachment.');
      }
    },
  };
}

export function checkMediaSize(bytes: number | undefined): void {
  if (bytes !== undefined && (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_MEDIA_BYTES)) {
    throw new Error('Attachment exceeds the download limit.');
  }
}

export async function downloadMedia(url: URL, signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted();
  const response = await fetch(url, { redirect: 'error', signal });
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Attachment download returned no media.');
  const chunks: Uint8Array[] = [];
  let size = 0;
  let finished = false;
  try {
    if (!response.ok) throw new Error('Attachment download failed.');
    const contentLength = response.headers.get('content-length');
    if (contentLength !== null) checkMediaSize(Number(contentLength));
    for (;;) {
      signal.throwIfAborted();
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      checkMediaSize(size);
      chunks.push(part.value);
    }
    signal.throwIfAborted();
    if (!size) throw new Error('Attachment download was empty.');
    finished = true;
    return Buffer.concat(chunks, size);
  } finally {
    if (!finished) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
