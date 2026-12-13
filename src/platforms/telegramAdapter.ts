import { Readable } from 'node:stream';
import { setImmediate as nextLoop, setTimeout as delay } from 'node:timers/promises';
import { Bot, InputFile } from 'grammy';
import type { Sticker, Update } from 'grammy/types';
import type { DatabaseSync } from 'node:sqlite';
import { sha256 } from '../core/text.js';
import { reconcileAssets, TELEGRAM_STICKER_ERRORS, StickerSyncError } from './assetSync.js';
import { checkMediaSize, downloadMedia, lazyMedia, mediaKind } from './mediaDownload.js';
import {
  type AdapterOptions, type BotIdentity, type DirectEvent, type IncomingMedia, type IncomingMediaKind,
  type MemeAsset, type OwnerRoute, type StickerAsset,
  PlatformError, validUserId,
} from './types.js';

// Keep the first bundled reaction set on its original public link.
const ORIGINAL_STICKER_PACK = '0c8c2ceb31141577b191ce9c4fa54a7b0fe1a4d84ef63946063af55e59514812';

function stickerPackVersion(manifest: readonly StickerAsset[]): string {
  const files = manifest.map(({ id, declaredVariantHash, variant }) => [id, declaredVariantHash ?? variant?.hash ?? ''])
    .sort(([left], [right]) => left < right ? -1 : Number(left > right));
  return sha256(JSON.stringify(files));
}

const html = (value: string) => value.replace(/[&<>"]/g, (char) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]!);

export function telegramHtmlParts(text: string): string[] {
  const parts: string[] = [];
  let rendered = '';
  let length = 0;
  // Tag names are fixed. Links are parsed and their quoted attributes escaped.
  const add = (value: string, tag = '', href?: string) => {
    let segment = '';
    const attributes = href ? ` href="${html(href)}"` : '';
    const wrap = () => tag && segment ? `<${tag}${attributes}>${segment}</${tag}>` : segment;
    for (const char of value) {
      if (length + char.length > 4096) {
        parts.push(rendered + wrap());
        rendered = segment = '';
        length = 0;
      }
      segment += html(char);
      length += char.length;
    }
    rendered += wrap();
  };
  const markdown = /```(?:[\w-]*\n)?([\s\S]+?)```|`([^`\n]+)`|\*\*([^\n]+?)\*\*|__([^\n]+?)__|\*([^*\n]+)\*|_([^_\n]+)_|~~([^\n]+?)~~|\[([^\]\n]+)\]\(([^()\s]+)\)/g;
  let cursor = 0;
  for (const match of text.matchAll(markdown)) {
    add(text.slice(cursor, match.index));
    if (match[8]) {
      const url = match[9].length <= 2048 ? URL.parse(match[9]) : null;
      if (url && (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) {
        add(match[8], 'a', url.href);
      } else add(match[0]);
    } else {
      const group = match.slice(1).findIndex((value) => value !== undefined);
      add(match[group + 1], ['pre', 'code', 'b', 'b', 'i', 'i', 's'][group]);
    }
    cursor = match.index + match[0].length;
  }
  add(text.slice(cursor));
  if (rendered) parts.push(rendered);
  return parts;
}

function telegramError(error: unknown): { code?: number; retry?: number; missingSet: boolean; webhook: boolean; reason: StickerSyncError['reason'] } {
  const value = error as { error_code?: number; parameters?: { retry_after?: number }; description?: string } | null;
  const code = Number.isInteger(value?.error_code) ? value!.error_code : undefined;
  const description = typeof value?.description === 'string' ? value.description : '';
  const known = TELEGRAM_STICKER_ERRORS.find((name) => new RegExp(`\\b${name}\\b`, 'i').test(description));
  const missingSet = code === 400 && (known === 'STICKERSET_INVALID' || /sticker set not found/i.test(description));
  return {
    code,
    retry: value?.parameters?.retry_after,
    missingSet,
    webhook: code === 409 && /webhook/i.test(description),
    reason: code === 429 ? 'RETRY_AFTER' : missingSet ? 'STICKERSET_INVALID'
      : known ?? (code === 400 ? 'UNCLASSIFIED_400'
        : code && code >= 400 && code < 500 ? 'REQUEST_REJECTED' : 'NETWORK_ERROR'),
  };
}

type TelegramMediaFile = { file_id: string; file_size?: number };
type TelegramMediaLoader = (kind: IncomingMediaKind, file: TelegramMediaFile) => IncomingMedia;

function telegramEvent(update: Update, botId: string, load: TelegramMediaLoader): DirectEvent | undefined {
  const message = update.message;
  if (!message || message.chat.type !== 'private' || !message.from || message.from.is_bot
    || message.sender_chat || message.sender_business_bot || message.business_connection_id
    || message.is_automatic_forward || (message.via_bot && !message.animation)
    || message.from.id !== message.chat.id) return;
  const text = message.text ?? message.caption ?? '';
  const hasMedia = Boolean(message.photo || message.sticker || message.voice || message.video
    || message.document || message.audio || message.animation || message.video_note || message.contact
    || message.location || message.venue || message.poll || message.dice || message.paid_media);
  if (!text.trim() && !hasMedia) return;
  const media: IncomingMedia[] = [];
  const add = (kind: IncomingMediaKind, file: TelegramMediaFile | undefined) => {
    if (typeof file?.file_id === 'string' && file.file_id.length > 0) media.push(load(kind, file));
  };
  if (message.photo?.length) {
    const photo = message.photo.reduce((best, next) =>
      next.width * next.height > best.width * best.height ? next : best);
    add('image', photo);
  }
  if (message.sticker) add(message.sticker.is_animated ? 'lottie' : 'sticker', message.sticker);
  if (message.animation) add('animation', message.animation);
  else if (message.video || message.video_note) add('video', message.video ?? message.video_note);
  else if (message.document) {
    const kind = mediaKind(message.document.mime_type, message.document.file_name);
    if (kind) add(kind, message.document);
  }
  return {
    platform: 'telegram', botId, eventId: String(update.update_id), senderId: String(message.from.id),
    dmId: String(message.chat.id), text, hasMedia, ...(media.length ? { media } : {}),
    receivedAt: Date.now(), sentAt: message.date * 1000,
  };
}

export class TelegramAdapter {
  readonly #api: Bot['api'];
  readonly #token: string;
  readonly #abort = new AbortController();
  #polling?: Promise<void>;
  #identity?: BotIdentity;
  #username?: string;
  #memes = new Map<string, MemeAsset>();
  #assets = new Map<string, StickerAsset>();
  #remote = new Map<string, string>();
  #packVersion?: string;

  constructor(token: string, readonly options: AdapterOptions, api?: Bot['api']) {
    this.#token = token;
    const nativeFetch = (url: string | URL, init?: Record<string, unknown>) => {
      const { agent: _agent, compress: _compress, signal: raw, ...rest } = init ?? {};
      let signal: AbortSignal | undefined;
      if (raw instanceof AbortSignal) signal = raw;
      else if (raw && typeof (raw as { aborted?: boolean }).aborted === 'boolean') {
        const controller = new AbortController();
        if ((raw as { aborted: boolean }).aborted) controller.abort();
        else (raw as EventTarget).addEventListener?.('abort', () => controller.abort(), { once: true });
        signal = controller.signal;
      }
      // grammY sends file uploads as multipart Node streams.
      const streaming = rest.body instanceof Readable ? { duplex: 'half' } : {};
      return globalThis.fetch(url, { ...(rest as RequestInit), ...streaming, signal });
    };
    this.#api = api ?? new Bot(token, {
      client: {
        sensitiveLogs: false,
        timeoutSeconds: 20,
        fetch: nativeFetch as unknown as NonNullable<NonNullable<ConstructorParameters<typeof Bot>[1]>['client']>['fetch'],
      },
    }).api;
  }

  #media(kind: IncomingMediaKind, { file_id, file_size }: TelegramMediaFile): IncomingMedia {
    return lazyMedia(kind, async (signal) => {
      signal = AbortSignal.any([signal, this.#abort.signal]);
      checkMediaSize(file_size);
      const file = await this.#call((request) => this.#api.getFile(file_id, request), signal, 0);
      checkMediaSize(file.file_size);
      const path = file.file_path;
      if (!path || !path.split('/').every((segment) =>
        /^[\w.-]+$/.test(segment) && segment !== '.' && segment !== '..')
        || !/^\d+:[\w-]+$/.test(this.#token)) throw new Error('Invalid Telegram file path.');
      return downloadMedia(new URL(`https://api.telegram.org/file/bot${this.#token}/${path}`), signal);
    });
  }

  async #call<T>(call: (signal: Parameters<Bot['api']['getMe']>[0]) => Promise<T>, cancel?: AbortSignal, maxRetries = 2): Promise<T> {
    const signal = cancel ? AbortSignal.any([this.#abort.signal, cancel]) : this.#abort.signal;
    for (let retries = 0; ; retries++) {
      signal.throwIfAborted();
      try {
        // grammY types reference the legacy AbortSignal polyfill; Node fetch uses the native signal.
        return await call(signal as unknown as Parameters<Bot['api']['getMe']>[0]);
      } catch (error) {
        const info = telegramError(error);
        if (info.code !== 429 || !Number.isFinite(info.retry) || info.retry! < 0 || retries === maxRetries) throw error;
        await delay(Math.max(1, info.retry!) * 1000, undefined, { signal });
      }
    }
  }

  async start(onEvent: (event: DirectEvent) => void): Promise<BotIdentity> {
    try {
      const me = await this.#call((signal) => this.#api.getMe(signal));
      if (!me.is_bot || !me.username || !/^[\w]{5,32}$/.test(me.username)) throw new PlatformError('connection');
      if ((await this.#call((signal) => this.#api.getWebhookInfo(signal))).url) throw new PlatformError('webhook');
      this.#username = me.username;
      const identity = { platform: 'telegram', botId: String(me.id), link: `https://t.me/${me.username}` } as const;
      this.#identity = identity;
      this.#polling = nextLoop().then(() => this.#poll(identity.botId, onEvent));
      return identity;
    } catch (error) {
      throw error instanceof PlatformError ? error : new PlatformError('connection');
    }
  }

  async #poll(botId: string, onEvent: (event: DirectEvent) => void): Promise<void> {
    const signal = this.#abort.signal;
    let offset: number | undefined;
    let interrupted = false;
    while (!signal.aborted) {
      try {
        // Explicit getUpdates preserves any webhook, including one enabled during startup.
        const result = await this.#call((request) => this.#api.getUpdates({
          offset, timeout: 10, allowed_updates: ['message'],
        }, request));
        if (signal.aborted) return;
        if (interrupted) {
          interrupted = false;
          this.options.resumed?.();
        }
        for (const update of result) {
          offset = update.update_id + 1;
          const event = telegramEvent(update, botId, (kind, file) => this.#media(kind, file));
          if (event) onEvent(event);
        }
      } catch (error) {
        if (signal.aborted) return;
        const info = telegramError(error);
        if ([401, 403, 404, 409].includes(info.code ?? 0)) {
          this.options.disconnected?.(info.webhook ? 'webhook' : info.code === 409 ? 'telegram-conflict' : 'connection');
          return;
        }
        if (!interrupted) this.options.interrupted?.();
        interrupted = true;
        this.options.report('connection');
        await delay(Math.max(2, info.retry ?? 0) * 1000, undefined, { signal }).catch(() => {});
      }
    }
  }

  async syncAvatar(bytes: Buffer, signal?: AbortSignal): Promise<void> {
    await this.#call((request) => this.#api.setMyProfilePhoto({
      type: 'static', photo: new InputFile(bytes, 'avatar.jpg'),
    }, request), signal, 0);
  }

  async stop(): Promise<void> {
    this.#abort.abort();
    await this.#polling;
    this.#identity = undefined;
  }

  async manualRoute(senderId: string) {
    if (!this.#identity || !validUserId('telegram', senderId)) throw new PlatformError('connection');
    return { platform: 'telegram' as const, botId: this.#identity.botId, senderId, dmId: senderId };
  }

  async sendText(owner: OwnerRoute, text: string, canDispatch?: () => boolean): Promise<string | undefined> {
    let id: string | undefined;
    try {
      for (const part of telegramHtmlParts(this.options.sanitize(text))) {
        const message = await this.#call(async (signal) => {
          if (canDispatch && !canDispatch()) return;
          return this.#api.sendMessage(owner.dmId, part,
            { parse_mode: 'HTML', link_preview_options: { is_disabled: true } }, signal);
        });
        if (!message) break;
        id ??= String(message.message_id);
      }
      return id;
    } catch {
      throw new PlatformError('connection');
    }
  }

  async sendTyping(owner: OwnerRoute, signal?: AbortSignal): Promise<void> {
    await this.#call((request) => this.#api.sendChatAction(owner.dmId, 'typing', {}, request), signal, 0);
  }

  loadLocalAssets(manifest: readonly StickerAsset[], memes?: readonly MemeAsset[]): void {
    if (memes) this.#memes = new Map(memes.map((asset) => [asset.id, asset]));
    const packVersion = stickerPackVersion(manifest);
    if (this.#packVersion !== packVersion) this.#remote.clear();
    // Keep the same pack name if a declared image temporarily fails validation.
    for (const asset of manifest) if (!asset.variant) this.#remote.delete(asset.id);
    this.#packVersion = packVersion;
    this.#assets = new Map(manifest.map((asset) => [asset.id, asset]));
  }

  get readyAssets(): number { return this.#remote.size; }

  async sendAsset(owner: OwnerRoute, assetId: string, canDispatch?: () => boolean): Promise<void> {
    const asset = this.#assets.get(assetId) ?? this.#memes.get(assetId);
    if (!asset) return;
    if (asset.image) {
      const { bytes, name } = asset.image;
      try {
        await this.#call((signal) => {
          if (canDispatch && !canDispatch()) throw new PlatformError('connection');
          return this.#api.sendPhoto(owner.dmId, new InputFile(bytes, name), {}, signal);
        });
        return;
      } catch (error) {
        if (telegramError(error).code !== 400) throw new PlatformError('connection');
      }
    }
    const remote = this.#remote.get(assetId);
    const webp = asset.variant && new InputFile(asset.variant.bytes, `${asset.id}.webp`);
    for (const sticker of [remote, webp]) {
      if (!sticker) continue;
      try {
        await this.#call((signal) => {
          if (canDispatch && !canDispatch()) throw new PlatformError('connection');
          return this.#api.sendSticker(owner.dmId, sticker, {}, signal);
        });
        return;
      } catch (error) {
        if (telegramError(error).code !== 400) throw new PlatformError('connection');
        if (sticker === remote) this.#remote.delete(assetId);
      }
    }
    await this.sendText(owner, asset.emoji, canDispatch);
  }

  async syncAssets(owner: OwnerRoute, manifest: readonly StickerAsset[], db: DatabaseSync, cancel?: AbortSignal): Promise<void> {
    this.loadLocalAssets(manifest);
    if (!manifest.some((asset) => asset.variant)) return;
    const signal = cancel ? AbortSignal.any([this.#abort.signal, cancel]) : this.#abort.signal;
    const user = Number(owner.senderId);
    const packVersion = this.#packVersion!;
    const packKey = packVersion === ORIGINAL_STICKER_PACK ? owner.senderId : `${owner.senderId}:${packVersion}`;
    const name = `geminichan_${sha256(packKey).slice(0, 14)}_by_${this.#username!.toLowerCase()}`;
    const fetchSet = async (): Promise<Sticker[] | undefined> => {
      try {
        return (await this.#call((request) => this.#api.getStickerSet(name, request), signal)).stickers;
      } catch (error) {
        if (!telegramError(error).missingSet) throw error;
      }
    };
    let issue: StickerSyncError | undefined;
    try {
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(name) || name.includes('__')) {
        throw new StickerSyncError('PACK_SHORT_NAME_INVALID');
      }
      let stickers = await fetchSet();
      signal.throwIfAborted();
      for (const [id, remote] of this.#remote) {
        if (!stickers?.some((sticker) => sticker.file_id === remote)) this.#remote.delete(id);
      }
      const uniqueEmojis = new Set(manifest.map((item) => item.emoji)
        .filter((emoji, _, all) => all.indexOf(emoji) === all.lastIndexOf(emoji)));
      await reconcileAssets(db, owner.botId, manifest, async (asset, mapping) => {
        const old = mapping.get();
        const pending = old?.status !== 'ready' && old?.remote_id?.startsWith(`${name}:`)
          ? old.remote_id.slice(name.length + 1) : undefined;
        const matches = (unique: string) => stickers?.filter((sticker) => sticker.file_unique_id === unique) ?? [];
        const adopt = (found: Sticker[], unique: string) => {
          if (found.length === 1) return found[0].file_id;
          mapping.set('paused', `${name}:${unique}`);
          issue ??= new StickerSyncError('STICKER_MATCH_AMBIGUOUS');
        };
        const known = stickers?.find((sticker) => old?.status === 'ready' && sticker.file_id === old.remote_id);
        const unique = pending ?? known?.file_unique_id;
        if (unique && matches(unique).length) return adopt(matches(unique), unique);
        if (uniqueEmojis.has(asset.emoji) && stickers?.length) {
          const byEmoji = stickers.filter((sticker) => sticker.emoji === asset.emoji);
          if (byEmoji.length === 1) return byEmoji[0].file_id;
          if (byEmoji.length > 1) {
            mapping.set('paused', old?.remote_id ?? null);
            issue ??= new StickerSyncError('STICKER_MATCH_AMBIGUOUS');
            return;
          }
        }
        const creating = stickers === undefined;
        const before = new Set(stickers?.map((sticker) => sticker.file_unique_id) ?? []);
        let upload;
        try {
          upload = await this.#call((request) => this.#api.uploadStickerFile(
            user, 'static', new InputFile(asset.variant.bytes, `${asset.id}.webp`), request,
          ), signal);
        } catch (error) {
          const info = telegramError(error);
          if (creating || !['STICKER_PNG_DIMENSIONS', 'STICKER_FILE_INVALID', 'STICKER_VIDEO_NOWEBM'].includes(info.reason)) throw error;
          issue ??= new StickerSyncError(info.reason);
          return;
        }
        signal.throwIfAborted();
        const uploaded = upload.file_unique_id;
        if (matches(uploaded).length) return adopt(matches(uploaded), uploaded);
        mapping.set('pending', `${name}:${uploaded}`);
        const input = { sticker: upload.file_id, format: 'static' as const, emoji_list: [asset.emoji] };
        let failed: StickerSyncError | undefined;
        try {
          if (creating) await this.#call((request) => this.#api.createNewStickerSet(user, name, 'Gemini-chan', [input], {}, request), signal, 0);
          else await this.#call((request) => this.#api.addStickerToSet(user, name, input, request), signal);
        } catch (error) {
          failed = new StickerSyncError(telegramError(error).reason);
        }
        stickers = await fetchSet();
        signal.throwIfAborted();
        let found = matches(uploaded);
        if (!found.length && stickers) {
          found = stickers.filter((sticker) => !before.has(sticker.file_unique_id)
            && (!sticker.emoji || sticker.emoji === asset.emoji));
        }
        if (found.length) return adopt(found, found[0]?.file_unique_id ?? uploaded);
        failed ??= new StickerSyncError('STICKER_NOT_CONFIRMED');
        // One creation attempt per batch. A rejected write remains eligible for retry.
        if (!stickers || !['STICKER_PNG_DIMENSIONS', 'STICKER_FILE_INVALID', 'STICKER_VIDEO_NOWEBM',
          'STICKER_NOT_CONFIRMED'].includes(failed.reason)) throw failed;
        issue ??= failed;
      }, this.#remote, signal);
      if (issue) throw issue;
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      throw error instanceof StickerSyncError ? error : new StickerSyncError(telegramError(error).reason);
    }
  }
}
