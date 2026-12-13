import {
  type APIEmbed, ChannelType, Client, type ClientOptions, Events, GatewayIntentBits, type Message,
  Partials, type RESTGetAPIChannelMessageResult, Routes, StickerFormatType,
} from 'discord.js';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { sha256 } from '../core/text.js';
import { reconcileAssets, StickerSyncError } from './assetSync.js';
import { checkMediaSize, downloadMedia, lazyMedia, MAX_MEDIA_ITEMS, mediaKind } from './mediaDownload.js';
import {
  type AdapterOptions, type BotIdentity, type DirectEvent, type IncomingMedia, type MemeAsset, type OwnerRoute,
  type StickerAsset,
  PlatformError, splitText, validUserId,
} from './types.js';

export function discordTokenCandidate(token: string): string | undefined {
  const encoded = token.split('.')[0];
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(encoded)) return;
  const bytes = Buffer.from(encoded, 'base64url');
  if (bytes.toString('base64url') !== encoded) return;
  const id = bytes.toString('utf8');
  if (validUserId('discord', id)) return id;
}

function invite(token: string, applicationId: string): string {
  const candidate = discordTokenCandidate(token);
  const id = candidate === applicationId ? candidate : applicationId;
  return `https://discord.com/oauth2/authorize?${new URLSearchParams({ client_id: id, scope: 'bot', permissions: '0' })}`;
}

function disallowedIntents(error: unknown): boolean {
  const value = error as { code?: number; message?: string } | null;
  return value?.code === 4014 || /disallowed intents|4014/i.test(value?.message ?? '');
}

const emojiName = (id: string, hash: string) => `gc_${sha256(id).slice(0, 8)}_${hash.slice(0, 20)}`;

function attachmentUrl(value?: string): URL | undefined {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  if (!url || url.username || url.password) return;
  if (url.origin === 'https://cdn.discordapp.com' || url.origin === 'https://media.discordapp.net') {
    if (/^\/attachments\/\d+\/\d+\/[^/]+$/.test(url.pathname)) return url;
  }
}

function gifProxy(embeds: readonly APIEmbed[]): URL | undefined {
  for (const embed of embeds) {
    if (embed.type !== 'gifv') continue;
    for (const value of [embed.video?.proxy_url, embed.image?.proxy_url, embed.thumbnail?.proxy_url]) {
      const url = typeof value === 'string' ? URL.parse(value) : null;
      if (url?.origin === 'https://media.discordapp.net' && !url.username && !url.password
        && url.pathname.startsWith('/external/')) return url;
    }
  }
}

function discordMedia(message: Message, client: Client): IncomingMedia[] {
  const media: IncomingMedia[] = [];
  for (const item of message.attachments?.values() ?? []) {
    const url = attachmentUrl(item.url);
    const kind = mediaKind(item.contentType, item.name);
    if (!url || !kind) continue;
    media.push(lazyMedia(kind, async (signal) => {
      checkMediaSize(item.size);
      return downloadMedia(url, signal);
    }));
    if (media.length === MAX_MEDIA_ITEMS) return media;
  }
  for (const sticker of message.stickers?.values() ?? []) {
    if (typeof sticker.id !== 'string' || !validUserId('discord', sticker.id)) continue;
    const url = sticker.format === StickerFormatType.GIF
      ? `https://media.discordapp.net/stickers/${sticker.id}.gif`
      : sticker.format === StickerFormatType.Lottie
        ? `https://cdn.discordapp.com/stickers/${sticker.id}.json`
        : `https://cdn.discordapp.com/stickers/${sticker.id}.png`;
    media.push(lazyMedia(sticker.format === StickerFormatType.Lottie ? 'lottie' : 'sticker',
      (signal) => downloadMedia(new URL(url), signal)));
    if (media.length === MAX_MEDIA_ITEMS) return media;
  }
  const proxy = gifProxy((message.embeds ?? []).map((embed) => embed.data));
  if (proxy) {
    media.push(lazyMedia('animation', (signal) => downloadMedia(proxy, signal)));
  } else if (!media.length && /^<?https:\/\/(?:tenor\.com\/view\/|giphy\.com\/gifs\/)[^\s<>]+>?$/i.test(message.content?.trim() ?? '')) {
    media.push(lazyMedia('animation', async (signal) => {
      // Discord may add picker embeds shortly after delivering the message itself.
      for (const wait of [400, 800, 1500]) {
        await delay(wait, undefined, { signal });
        const messageData = await client.rest.get(Routes.channelMessage(message.channelId, message.id),
          { signal }) as RESTGetAPIChannelMessageResult;
        const url = gifProxy(messageData.embeds);
        if (url) return downloadMedia(url, signal);
      }
      throw new Error('No Discord preview for this GIF.');
    }));
  }
  return media;
}

export class DiscordAdapter {
  #client?: Client;
  #identity?: BotIdentity;
  #stopped = false;
  #retried = false;
  #reconnect?: Promise<void>;
  #onEvent?: (event: DirectEvent) => void;
  #memes = new Map<string, MemeAsset>();
  #assets = new Map<string, StickerAsset>();
  #remote = new Map<string, string>();

  constructor(
    readonly token: string, readonly options: AdapterOptions, readonly makeClient = (options: ClientOptions) => new Client(options),
  ) {}

  async #login(minimal: boolean): Promise<BotIdentity> {
    const client = this.makeClient({
      intents: minimal ? [GatewayIntentBits.DirectMessages] : [GatewayIntentBits.DirectMessages, GatewayIntentBits.Guilds],
      partials: [Partials.Channel], rest: { timeout: 15_000, retries: 0 },
      allowedMentions: { parse: [], repliedUser: false },
    });
    this.#client = client;
    client.on(Events.Error, () => this.options.report('connection'));
    client.on(Events.ShardError, () => this.options.report('connection'));
    client.on(Events.MessageCreate, (message: Message) => {
      if (this.#client !== client || !this.#identity || message.guildId || message.channel.type !== ChannelType.DM
        || message.author.bot || message.system || message.webhookId) return;
      const text = message.content ?? '';
      const media = discordMedia(message, client);
      const hasMedia = Boolean(message.attachments?.size || message.stickers?.size || media.length);
      if (!text.trim() && !hasMedia) return;
      this.#onEvent?.({
        platform: 'discord', botId: this.#identity.botId, eventId: message.id,
        senderId: message.author.id, dmId: message.channelId, text, hasMedia, ...(media.length ? { media } : {}),
        receivedAt: Date.now(), sentAt: message.createdTimestamp,
      });
    });
    let intentFailure = false;
    let rejectReady: (error: PlatformError) => void = () => {};
    let resolveReady: () => void = () => {};
    const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    // Drain the rejection if login throws before the handshake promise is awaited.
    void ready.catch(() => {});
    client.once(Events.ClientReady, resolveReady);
    const resume = () => {
      if (this.#client === client && this.#identity && !this.#stopped) this.options.resumed?.();
    };
    client.on(Events.ShardResume, resume);
    client.on(Events.ShardReady, resume);
    client.on(Events.ShardDisconnect, (event) => {
      if (this.#client !== client || this.#stopped) return;
      if (this.#identity) this.options.interrupted?.();
      if (event.code !== 4014) return;
      intentFailure = true;
      if (!this.#identity) rejectReady(new PlatformError('discord-intents'));
      else this.#reconnect ??= this.#handleIntentDisconnect(client).finally(() => { this.#reconnect = undefined; });
    });
    const timeout = setTimeout(() => rejectReady(new PlatformError('connection')), 35_000);
    try {
      await Promise.race([client.login(this.token), ready.then(() => undefined)]);
      if (!client.isReady()) await ready;
      if (this.#stopped || !client.application || !client.user?.bot
        || !validUserId('discord', client.application.id)) throw new PlatformError('connection');
      return { platform: 'discord', botId: client.user.id, link: invite(this.token, client.application.id) };
    } catch (error) {
      if (this.#client === client) this.#client = undefined;
      await client.destroy().catch(() => {});
      throw new PlatformError(intentFailure || disallowedIntents(error) || (error instanceof PlatformError && error.issue === 'discord-intents')
        ? 'discord-intents' : 'connection');
    } finally {
      clearTimeout(timeout);
      client.off(Events.ClientReady, resolveReady);
    }
  }

  async #handleIntentDisconnect(client: Client): Promise<void> {
    const identity = this.#identity;
    this.#identity = undefined;
    this.#client = undefined;
    await client.destroy().catch(() => {});
    if (this.#stopped) return;
    if (!this.#retried) {
      this.#retried = true;
      try {
        const next = await this.#login(true);
        if (next.botId !== identity?.botId) throw new PlatformError('connection');
        this.#identity = next;
        this.options.resumed?.();
        return;
      } catch {
        const active = this.#client as Client | undefined;
        this.#client = undefined;
        await active?.destroy().catch(() => {});
      }
    }
    if (!this.#stopped) this.options.disconnected?.('discord-intents');
  }

  async start(onEvent: (event: DirectEvent) => void): Promise<BotIdentity> {
    this.#onEvent = onEvent;
    try {
      this.#identity = await this.#login(false);
    } catch (error) {
      if (this.#stopped || !(error instanceof PlatformError) || error.issue !== 'discord-intents') throw error;
      this.#retried = true;
      this.#identity = await this.#login(true);
    }
    return this.#identity;
  }

  async syncAvatar(bytes: Buffer, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!this.#client?.user) throw new PlatformError('connection');
    await this.#client.user.setAvatar(bytes);
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#identity = undefined;
    const client = this.#client;
    this.#client = undefined;
    await client?.destroy().catch(() => {});
    await this.#reconnect;
  }

  async manualRoute(senderId: string) {
    if (!this.#identity || !validUserId('discord', senderId)) throw new PlatformError('discord-dm');
    try {
      const user = await this.#client!.users.fetch(senderId);
      if (user.bot || user.id !== senderId) throw new PlatformError('discord-dm');
      const dm = await user.createDM();
      if (dm.type !== ChannelType.DM || dm.recipientId !== senderId) throw new PlatformError('discord-dm');
      return { platform: 'discord' as const, botId: this.#identity.botId, senderId, dmId: dm.id };
    } catch { throw new PlatformError('discord-dm'); }
  }

  async #ownerChannel(owner: OwnerRoute) {
    const channel = await this.#client!.channels.fetch(owner.dmId);
    if (channel?.type !== ChannelType.DM || (channel.recipientId && channel.recipientId !== owner.senderId)) {
      throw new PlatformError('discord-dm');
    }
    return channel;
  }

  async sendTyping(owner: OwnerRoute, signal?: AbortSignal): Promise<void> {
    const channel = await this.#ownerChannel(owner);
    if (!signal?.aborted) await channel.sendTyping();
  }

  async #send(owner: OwnerRoute, content: string | { attachment: Buffer; name: string }, canDispatch?: () => boolean): Promise<string | undefined> {
    try {
      const channel = await this.#ownerChannel(owner);
      if (canDispatch && !canDispatch()) return;
      const allowedMentions = { parse: [] as [], repliedUser: false };
      const response = await channel.send(typeof content === 'string'
        ? { content, allowedMentions, flags: 'SuppressEmbeds' }
        : { files: [content], allowedMentions });
      return response.id;
    } catch {
      throw new PlatformError('discord-dm');
    }
  }

  async sendText(owner: OwnerRoute, text: string, canDispatch?: () => boolean): Promise<string | undefined> {
    let id: string | undefined;
    for (const chunk of splitText(this.options.sanitize(text), 2000)) {
      const sent = await this.#send(owner, chunk, canDispatch);
      if (!sent) break;
      id ??= sent;
    }
    return id;
  }

  loadLocalAssets(manifest: readonly StickerAsset[], memes?: readonly MemeAsset[]): void {
    if (memes) this.#memes = new Map(memes.map((asset) => [asset.id, asset]));
    this.#assets = new Map(manifest.map((asset) => [asset.id, asset]));
  }

  get readyAssets(): number { return this.#remote.size; }

  async sendAsset(owner: OwnerRoute, assetId: string, canDispatch?: () => boolean): Promise<void> {
    const asset = this.#assets.get(assetId) ?? this.#memes.get(assetId);
    if (!asset) return;
    if (asset.image) {
      try {
        await this.#send(owner, { attachment: asset.image.bytes, name: asset.image.name }, canDispatch);
        return;
      } catch {
        if (canDispatch && !canDispatch()) return;
      }
    }
    const remote = this.#remote.get(assetId);
    if (remote && asset.variant) {
      try {
        await this.sendText(owner, `<:${emojiName(asset.id, asset.variant.hash)}:${remote}>`, canDispatch);
        return;
      } catch {
        if (canDispatch && !canDispatch()) return;
        this.#remote.delete(assetId);
      }
    }
    if (asset.variant) {
      try {
        await this.#send(owner, { attachment: asset.variant.bytes, name: `${asset.id}.webp` }, canDispatch);
        return;
      } catch {
        if (canDispatch && !canDispatch()) return;
      }
    }
    await this.sendText(owner, asset.emoji, canDispatch);
  }

  async syncAssets(owner: OwnerRoute, manifest: readonly StickerAsset[], db: DatabaseSync, signal?: AbortSignal): Promise<void> {
    this.loadLocalAssets(manifest);
    if (!manifest.some((asset) => asset.variant)) return;
    const manager = this.#client!.application!.emojis;
    const existing = await manager.fetch();
    signal?.throwIfAborted();
    for (const [id, remote] of this.#remote) {
      if (!existing.has(remote)) this.#remote.delete(id);
    }
    let issue: StickerSyncError | undefined;
    await reconcileAssets(db, owner.botId, manifest, async (asset, mapping) => {
      const name = emojiName(asset.id, asset.variant.hash);
      const adopt = (matches: { id: string }[]) => {
        if (matches.length === 1) return matches[0].id;
        if (matches.length > 1) {
          mapping.set('paused', null);
          issue ??= new StickerSyncError('STICKER_MATCH_AMBIGUOUS');
        }
      };
      const matches = [...existing.values()].filter((emoji) => emoji.name === name);
      if (matches.length) return adopt(matches);
      mapping.set('pending', null);
      try {
        const attachment = `data:image/webp;base64,${asset.variant.bytes.toString('base64')}`;
        const created = await manager.create({ name, attachment });
        return created.id;
      } catch {
        signal?.throwIfAborted();
        const refreshed = [...(await manager.fetch()).values()].filter((emoji) => emoji.name === name);
        signal?.throwIfAborted();
        if (refreshed.length) return adopt(refreshed);
        issue ??= new StickerSyncError('DISCORD_EMOJI_SYNC_FAILED');
      }
    }, this.#remote, signal);
    if (issue) throw issue;
  }
}
