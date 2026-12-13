import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { record, stripBom } from '../core/text.js';
import type { MemeAsset, Platform, StickerAsset, StickerVariant } from './types.js';

const STICKERS = new URL('../../characters/gemini-chan/stickers/', import.meta.url);

function webpSize(bytes: Buffer): [number, number] | undefined {
  if (bytes.length < 30 || bytes.toString('ascii', 0, 4) !== 'RIFF'
    || bytes.toString('ascii', 8, 12) !== 'WEBP' || bytes.readUInt32LE(4) + 8 !== bytes.length) return;
  switch (bytes.toString('ascii', 12, 16)) {
    case 'VP8X':
      if (bytes[20] & 2) return; // Animated variants are outside the asset format.
      return [1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3)];
    case 'VP8 ':
      if (bytes.readUIntBE(23, 3) !== 0x9d012a) return;
      return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
    case 'VP8L': {
      if (bytes[20] !== 0x2f) return;
      const dimensions = bytes.readUInt32LE(21);
      return [1 + (dimensions & 0x3fff), 1 + ((dimensions >>> 14) & 0x3fff)];
    }
  }
}

export function stickerHash(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function stickerVariant(entry: Record<string, unknown>, platform: Platform, directory: URL): StickerVariant {
  const variant = record(entry.variants) && entry.variants[platform];
  if (!record(variant) || typeof entry.source !== 'string' || !entry.source.trim()
    || typeof entry.license !== 'string' || !entry.license.trim() || typeof variant.file !== 'string'
    || typeof variant.sha256 !== 'string' || !/^[a-f\d]{64}$/.test(variant.sha256)) throw new Error('Invalid variant');
  const folder = `${platform}/`;
  const nested = variant.file.startsWith(folder);
  const filename = nested ? variant.file.slice(folder.length) : variant.file;
  if (!/^[a-z\d][a-z\d_.-]*\.webp$/i.test(filename)
    || (nested && !lstatSync(new URL(folder, directory)).isDirectory())) throw new Error('Invalid variant path');
  const path = new URL(variant.file, directory);
  const info = lstatSync(path);
  if (!info.isFile() || info.size > (platform === 'telegram' ? 512 : 256) * 1024) throw new Error('Invalid sticker file');
  const bytes = readFileSync(path);
  const size = webpSize(bytes);
  if (!size || size.some((side) => !side || side > 512)
    || (platform === 'telegram' ? Math.max(...size) !== 512 : size.some((side) => side !== 128))
    || stickerHash(bytes) !== variant.sha256) throw new Error('Invalid sticker content');
  return { hash: variant.sha256, bytes };
}

export function loadStickers(platform: Platform, directory = STICKERS, invalid = () => {}): StickerAsset[] {
  const manifest: unknown = JSON.parse(stripBom(readFileSync(new URL('manifest.json', directory), 'utf8')));
  if (!record(manifest) || (manifest.version !== 1 && manifest.version !== 2) || !Array.isArray(manifest.stickers)) throw new Error('Invalid sticker manifest');
  return manifest.stickers.map((value: unknown) => {
    if (!record(value) || typeof value.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value.id)
      || typeof value.emoji !== 'string' || !value.emoji || value.emoji.length > 32) throw new Error('Invalid sticker entry');
    const asset: StickerAsset = { id: value.id, emoji: value.emoji };
    if (value.variants === undefined) return asset;
    const declared = record(value.variants) && value.variants[platform];
    if (record(declared) && typeof declared.sha256 === 'string' && /^[a-f\d]{64}$/.test(declared.sha256)) {
      asset.declaredVariantHash = declared.sha256;
    }
    try {
      if (platform === 'discord' && record(value.variants) && value.variants.telegram !== undefined) {
        const display = stickerVariant(value, 'telegram', directory);
        asset.image = { name: `${asset.id}.webp`, bytes: display.bytes };
      }
    } catch {
      invalid();
    }
    try {
      asset.variant = stickerVariant(value, platform, directory);
    } catch {
      invalid();
    }
    return asset;
  });
}

export function loadMemes(directory: URL): MemeAsset[] {
  try {
    if (!lstatSync(directory).isDirectory()) return [];
    const path = new URL('manifest.json', directory);
    const info = lstatSync(path);
    if (!info.isFile() || info.size > 16 * 1024) return [];
    const manifest: unknown = JSON.parse(stripBom(readFileSync(path, 'utf8')));
    if (!record(manifest) || !Array.isArray(manifest.memes)) return [];
    const memes = new Map<string, MemeAsset>();
    for (const entry of manifest.memes.slice(0, 32)) {
      if (!record(entry) || typeof entry.id !== 'string' || !/^meme_[a-z0-9_]{1,48}$/.test(entry.id)
        || typeof entry.emoji !== 'string' || !entry.emoji.trim() || entry.emoji.length > 32
        || typeof entry.description !== 'string' || !entry.description.trim() || entry.description.length > 200
        || memes.has(entry.id)) continue;
      const name = `${entry.id}.png`;
      const file = new URL(name, directory);
      try {
        const image = lstatSync(file);
        if (!image.isFile() || image.size > 2 * 1024 * 1024) continue;
        const bytes = readFileSync(file);
        if (bytes.length < 33 || bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a'
          || bytes.toString('ascii', 12, 16) !== 'IHDR') continue;
        const width = bytes.readUInt32BE(16);
        const height = bytes.readUInt32BE(20);
        // Telegram's sendPhoto limits both the sum of dimensions and the aspect ratio.
        if (!width || !height || width + height > 10_000 || Math.max(width, height) > 20 * Math.min(width, height)) continue;
        memes.set(entry.id, { id: entry.id, emoji: entry.emoji, description: entry.description, image: { name, bytes } });
      } catch {
        // Skip unavailable images without disabling the character's other reactions.
      }
    }
    return [...memes.values()];
  } catch {
    return [];
  }
}

export const TELEGRAM_STICKER_ERRORS = [
  'STICKERSET_INVALID', 'SHORTNAME_OCCUPIED', 'PACK_SHORT_NAME_INVALID', 'PEER_ID_INVALID',
  'USER_IS_BOT', 'BOT_WAS_BLOCKED', 'STICKER_PNG_DIMENSIONS', 'STICKER_FILE_INVALID',
  'STICKER_VIDEO_NOWEBM',
] as const;

export const STICKER_ERRORS = [
  ...TELEGRAM_STICKER_ERRORS, 'RETRY_AFTER', 'NETWORK_ERROR', 'UNCLASSIFIED_400',
  'REQUEST_REJECTED', 'STICKER_MATCH_AMBIGUOUS', 'STICKER_NOT_CONFIRMED', 'DISCORD_EMOJI_SYNC_FAILED',
] as const;

export class StickerSyncError extends Error {
  constructor(readonly reason: typeof STICKER_ERRORS[number]) { super(reason); }
}

export function stickerSyncReason(error: unknown): string {
  return error instanceof StickerSyncError && STICKER_ERRORS.includes(error.reason) ? error.reason : 'NETWORK_ERROR';
}

type AssetState = { status: string; remote_id: string | null };
export interface PreparedAsset extends StickerAsset { variant: StickerVariant }

export class AssetMapping {
  constructor(readonly db: DatabaseSync, readonly botId: string, readonly asset: PreparedAsset) {}

  get(): AssetState | undefined {
    return this.db.prepare('SELECT status, remote_id FROM assets WHERE bot_id=? AND asset_id=? AND hash=?')
      .get(this.botId, this.asset.id, this.asset.variant.hash) as AssetState | undefined;
  }

  set(status: 'ready' | 'pending' | 'paused', remoteId: string | null): void {
    this.db.prepare(`INSERT INTO assets VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(bot_id, asset_id, hash) DO UPDATE SET remote_id=excluded.remote_id, status=excluded.status`)
      .run(this.botId, this.asset.id, this.asset.variant.hash, remoteId, status);
  }
}

export async function reconcileAssets(
  db: DatabaseSync, botId: string, manifest: readonly StickerAsset[],
  reconcile: (asset: PreparedAsset, mapping: AssetMapping) => Promise<string | undefined>,
  remote: Map<string, string>, signal?: AbortSignal,
): Promise<void> {
  for (const asset of manifest) {
    signal?.throwIfAborted();
    if (!asset.variant) continue;
    const prepared = { ...asset, variant: asset.variant };
    const mapping = new AssetMapping(db, botId, prepared);
    const id = await reconcile(prepared, mapping);
    signal?.throwIfAborted();
    if (id) {
      mapping.set('ready', id);
      remote.set(asset.id, id);
    } else remote.delete(asset.id);
  }
}
