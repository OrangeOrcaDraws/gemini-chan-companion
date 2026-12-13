import { MAX_MEDIA_ITEMS } from '../platforms/mediaDownload.js';
import type { DirectEvent } from '../platforms/types.js';
import { decodeMedia } from './mediaDecoder.js';

export interface VisualInput {
  frames: Buffer[];
  summary: string;
}

// Called inside the owner-only serial turn queue. Never put file IDs, URLs or bytes in history.
export async function prepareVisuals(media: NonNullable<DirectEvent['media']>, cancel: AbortSignal): Promise<VisualInput> {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(45_000)]);
  const frames: Buffer[] = [];
  const items: string[] = [];
  for (const item of media.slice(0, MAX_MEDIA_ITEMS)) {
    cancel.throwIfAborted();
    const label = item.kind === 'lottie' ? 'animated sticker' : item.kind;
    try {
      signal.throwIfAborted();
      const data = await item.load(signal);
      signal.throwIfAborted();
      const decoded = await decodeMedia(data, item.kind, signal);
      signal.throwIfAborted();
      frames.push(...decoded);
      items.push(label + ' (' + decoded.length + (decoded.length === 1 ? ' frame)' : ' frames)'));
    } catch {
      cancel.throwIfAborted();
      items.push(label + ' (unavailable)');
    }
  }
  return { frames, summary: items.join(', ') };
}
