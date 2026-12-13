export type Platform = 'telegram' | 'discord';

export interface BotIdentity {
  platform: Platform;
  botId: string;
  link: string;
}

export interface DirectRoute {
  platform: Platform;
  botId: string;
  senderId: string;
  dmId: string;
}

export interface OwnerRoute extends DirectRoute {
  generation: number;
}

export type IncomingMediaKind = 'image' | 'animation' | 'video' | 'sticker' | 'lottie';

export interface IncomingMedia {
  kind: IncomingMediaKind;
  // Call only after authorizing the current owner. Incoming events perform no downloads.
  load: (signal: AbortSignal) => Promise<Buffer>;
}

// Adapters only emit events after validating the platform's 1:1 DM metadata.
export interface DirectEvent extends DirectRoute {
  eventId: string;
  text: string;
  hasMedia?: boolean;
  media?: IncomingMedia[];
  receivedAt: number;
  sentAt?: number;
}

export interface StickerVariant {
  hash: string;
  bytes: Buffer;
}

export interface StickerImage {
  name: string;
  bytes: Buffer;
}

export interface StickerAsset {
  id: string;
  emoji: string;
  variant?: StickerVariant;
  declaredVariantHash?: string;
  image?: StickerImage;
}

export interface MemeAsset extends StickerAsset {
  description: string;
  image: StickerImage;
}

export interface PlatformAdapter {
  start(onEvent: (event: DirectEvent) => void): Promise<BotIdentity>;
  stop(): Promise<void>;
  syncAvatar?(bytes: Buffer, signal?: AbortSignal): Promise<void>;
  manualRoute(senderId: string): Promise<DirectRoute>;
  sendText(owner: OwnerRoute, text: string, canDispatch?: () => boolean): Promise<string | undefined>;
  sendTyping?(owner: OwnerRoute, signal?: AbortSignal): Promise<void>;
  sendAsset(owner: OwnerRoute, assetId: string, canDispatch?: () => boolean): Promise<void>;
  loadLocalAssets?(manifest: readonly StickerAsset[], memes?: readonly MemeAsset[]): void;
  readonly readyAssets?: number;
  syncAssets(owner: OwnerRoute, manifest: readonly StickerAsset[], db: import('node:sqlite').DatabaseSync, signal?: AbortSignal): Promise<void>;
}

export type PlatformIssue = 'connection' | 'webhook' | 'telegram-conflict' | 'discord-intents' | 'discord-dm' | 'assets';
export class PlatformError extends Error {
  constructor(readonly issue: PlatformIssue) { super(issue); }
}

export interface AdapterOptions {
  sanitize(text: string): string;
  report(issue: PlatformIssue): void;
  disconnected?(issue: PlatformIssue): void;
  interrupted?(): void;
  resumed?(): void;
}

export function validUserId(platform: Platform, id: string): boolean {
  return platform === 'telegram'
    ? /^[1-9]\d{0,15}$/.test(id) && Number.isSafeInteger(Number(id)) && Number(id) < 2 ** 52
    : /^[1-9]\d{16,19}$/.test(id) && BigInt(id) < 2n ** 64n;
}

export function sameRoute(left: DirectRoute, right: DirectRoute): boolean {
  return left.platform === right.platform && left.botId === right.botId
    && left.senderId === right.senderId && left.dmId === right.dmId;
}

export function splitText(text: string, limit: number): string[] {
  const chunks: string[] = [];
  let chunk = '';
  for (const char of text) {
    if (chunk.length + char.length > limit) {
      chunks.push(chunk);
      chunk = '';
    }
    chunk += char;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}
