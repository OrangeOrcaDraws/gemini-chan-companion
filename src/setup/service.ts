import { join } from 'node:path';
import { AcpVersionError, AntigravityACPProvider } from '../backends/antigravityAcp.js';
import { childEnvironment, resolveAgy } from '../backends/agyIsolation.mjs';
import { GEMINI_MODELS, GeminiAPIProvider, validGeminiModel } from '../backends/geminiApi.js';
import type { LLMBackend } from '../backends/types.js';
import { prepareVisuals } from '../core/visualInput.js';
import { CompanionEngine } from '../core/companionEngine.js';
import { runDream, shouldDream } from '../core/dreamer.js';
import { authorizeOwner, Pairing, pairingPin } from '../core/pairing.js';
import { loadCharacter } from '../core/promptAssembler.js';
import { redact, sha256, splitChatBubbles } from '../core/text.js';
import { loadStickers, stickerSyncReason } from '../platforms/assetSync.js';
import { DiscordAdapter } from '../platforms/discordAdapter.js';
import { TelegramAdapter } from '../platforms/telegramAdapter.js';
import {
  type AdapterOptions, type BotIdentity, type DirectEvent, type OwnerRoute, type Platform, type PlatformAdapter,
  type PlatformIssue, PlatformError, validUserId, type StickerAsset,
} from '../platforms/types.js';
import { HeadlineCache } from '../proactive/headlines.js';
import { type Binding, ProactiveScheduler, SLOT_MS } from '../proactive/scheduler.js';
import { type BotConfig, type EngineConfig, InstanceStore } from '../state/instanceStore.js';
import { type EditableFile, ProfileStore } from '../state/profileStore.js';
import { SecretStore, secretDirectory } from '../state/secretStore.js';
import { UpdateManager } from './updates.js';
import { notifyUpdate } from './updateNotice.js';

const MESSAGES = {
  connection: 'Could not complete the platform request. Check your bot connection and token.',
  webhook: 'Telegram already has a webhook for this bot. Use a dedicated bot or remove the webhook in its existing integration.',
  'telegram-conflict': 'Another process is polling this Telegram bot. Stop it, then reconnect here.',
  'discord-intents': 'Discord rejected the Gateway intents. Check your application’s Bot settings in the Discord Developer Portal.',
  'discord-dm': 'Discord could not open or send to this DM. Check the User ID, shared server, and DM privacy settings.',
  assets: 'Some stickers could not be synced. Chat and available sticker fallbacks still work.',
  storage: 'Could not access the private credential store. Check its directory permissions.',
  'acp-version': new AcpVersionError().message,
  backend: 'The engine could not complete a reply. Check the local engine setup.',
  profile: 'A profile operation failed. Review the profile and its backups locally.',
} as const;
const PAIR_GUIDE = 'Hi! Open your local Gemini-chan setup page on your computer and tap the 1-click Pair button (or send the 6-digit PIN shown there).';
const WELCOME = 'Paired with Gemini-chan! Everything is ready—say hi anytime to start chatting.';
const NEEDS_ENGINE = 'Paired with Gemini-chan! One last step: paste your Gemini API key and click Save on your local setup page, then message me here.';

type Issue = keyof typeof MESSAGES;

export class SetupError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

type EngineFactory = (config: EngineConfig, key: string | undefined, root: string) => LLMBackend;
type AdapterFactory = (platform: Platform, token: string, options: AdapterOptions) => PlatformAdapter;

function defaultEngine(config: EngineConfig, key: string | undefined, root: string): LLMBackend {
  return config.backend === 'acp'
    ? new AntigravityACPProvider({ sandboxRoot: join(root, 'private', 'sandboxes') })
    : new GeminiAPIProvider(key!, config.model);
}

function defaultAdapter(platform: Platform, token: string, options: AdapterOptions): PlatformAdapter {
  return platform === 'telegram' ? new TelegramAdapter(token, options) : new DiscordAdapter(token, options);
}

function profileFor(instance: InstanceStore, character = loadCharacter()): ProfileStore {
  return new ProfileStore({ instance, characterId: character.id, seedDiary: character.seedDiary,
    moods: character.moods, defaultMood: character.defaultMood });
}

function discardOldOutbox(profile: ProfileStore, generation?: number): void {
  profile.db.prepare(`UPDATE outbox SET status='cancelled' WHERE binding_generation > 0
    AND binding_generation <> ? AND status IN ('held','ready')`).run(generation ?? 0);
}

export function unbindOffline(dataDir?: string): void {
  const instance = new InstanceStore(dataDir);
  try {
    const owner = instance.owner();
    instance.unbind();
    if (owner) {
      const profile = profileFor(instance);
      try { discardOldOutbox(profile); } finally { profile.close(); }
    }
  } finally { instance.close(); }
}

export class CompanionService {
  readonly #instance: InstanceStore;
  readonly #updates: UpdateManager;
  #startedUpdates = false;
  readonly #vault: SecretStore;
  readonly #makeEngine: EngineFactory;
  readonly #makeAdapter: AdapterFactory;
  readonly #character = loadCharacter();
  readonly #knownSecrets = new Set<string>();
  readonly #issues = new Set<Issue>();
  readonly #log: (message: string) => void;
  readonly #onDisconnect?: () => void;
  #pair?: Pairing;
  #profile?: ProfileStore;
  #engine?: CompanionEngine;
  #adapter?: PlatformAdapter;
  #connected = false;
  readonly #avatarSyncs = new Set<string>();
  readonly #avatarLifetime = new AbortController();
  #queue: Promise<unknown> = Promise.resolve();
  #queuedEvents = 0;
  readonly #activeEvents = new Set<string>();
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #timezone: string;
  #proactive?: ProactiveScheduler;
  #timer?: NodeJS.Timeout;
  #reminderTimer?: NodeJS.Timeout;
  readonly #headlines = new HeadlineCache();
  #epoch = 0;
  #paused = false;
  #stopping = false;
  #closeTask?: Promise<void>;
  #activeTurn?: AbortController;
  #agy = false;
  readonly #detectAgy: () => Promise<boolean>;
  readonly #bubbleDelay: (nextBubble: string) => number;
  #stickers?: readonly StickerAsset[];
  readonly #stickerCache = new Map<Platform, readonly StickerAsset[]>();
  #stickerTask?: { abort: AbortController; done: Promise<void> };
  #stickerError?: string;
  #typing?: AbortController;
  readonly #feedbackTimes = new Map<string, number>();

  constructor(options: {
    dataDir?: string; vault?: SecretStore; createEngine?: EngineFactory; createAdapter?: AdapterFactory;
    detectAgy?: () => Promise<boolean>;
    log?: (message: string) => void; onDisconnect?: () => void; now?: () => number; random?: () => number; timezone?: string;
    bubbleDelay?: (nextBubble: string) => number; updateFetcher?: typeof fetch;
  } = {}) {
    this.#now = options.now ?? Date.now;
    this.#detectAgy = options.detectAgy ?? (() => resolveAgy(undefined, childEnvironment()).then(() => true, () => false));
    this.#random = options.random ?? Math.random;
    this.#timezone = options.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    this.#bubbleDelay = options.bubbleDelay ?? ((bubble) => Math.min(1700, Math.max(650, 500 + [...bubble].length * 28)));
    this.#instance = new InstanceStore(options.dataDir);
    this.#vault = options.vault ?? new SecretStore(secretDirectory(this.#instance.root));
    this.#makeEngine = options.createEngine ?? defaultEngine;
    this.#makeAdapter = options.createAdapter ?? defaultAdapter;
    this.#log = options.log ?? (() => {});
    this.#onDisconnect = options.onDisconnect;
    try {
      this.#updates = new UpdateManager({ dataDir: this.#instance.root, store: this.#instance,
        log: this.#log, fetcher: options.updateFetcher });
    } catch (error) {
      this.#instance.close();
      throw error;
    }
    for (const secret of [process.env.GEMINI_API_KEY, process.env.GOOGLE_API_KEY,
      process.env.TELEGRAM_BOT_TOKEN, process.env.DISCORD_BOT_TOKEN]) if (secret) this.#knownSecrets.add(secret);
  }

  #sanitize = (text: string) => redact(text, [...this.#knownSecrets]);

  #report = (issue: Issue): void => {
    if (!this.#issues.has(issue)) this.#log(`Companion ${issue}\n`);
    this.#issues.add(issue);
  };

  #secret(ref: string): string {
    try {
      const secret = this.#vault.read(ref);
      if (!secret) throw new Error('Empty credential');
      this.#knownSecrets.add(secret);
      return secret;
    } catch {
      this.#report('storage');
      throw new SetupError(MESSAGES.storage, 500);
    }
  }

  #saveSecret(input: unknown): string {
    if (typeof input !== 'string' || !/^[\x21-\x7e]{8,512}$/.test(input.trim())) {
      throw new SetupError('Enter the complete credential.');
    }
    const secret = input.trim();
    this.#knownSecrets.add(secret);
    try { return this.#vault.save(secret); } catch {
      this.#report('storage');
      throw new SetupError(MESSAGES.storage, 500);
    }
  }

  #retire(ref: string | undefined): void {
    if (!ref) return;
    try { this.#vault.retire(ref); } catch { this.#report('storage'); }
  }

  #pairing(): Pairing {
    try { return this.#pair ??= new Pairing(this.#instance, this.#vault.pairingKey(), this.#now); } catch {
      this.#report('storage');
      throw new SetupError(MESSAGES.storage, 500);
    }
  }

  #run<T>(work: () => Promise<T> | T): Promise<T> {
    if (this.#stopping) return Promise.reject(new SetupError('Companion is stopping.', 503));
    const next = this.#queue.then(work);
    this.#queue = next.catch(() => {});
    return next;
  }

  async initialize(): Promise<void> {
    await this.#run(async () => {
      this.#agy = await this.#detectAgy();
      if (!this.#instance.settings().engine && this.#agy) this.#instance.setEngine({ backend: 'acp' });
      const { engine, bot } = this.#instance.settings();
      // Load both credentials before any connection can hand content to the engine.
      if (engine?.backend === 'gemini-api') {
        try { this.#secret(engine.keyRef); } catch { this.#report('backend'); }
      }
      if (!bot) return;
      const owner = this.#instance.owner();
      try {
        if (owner) this.#warm(owner);
        await this.#connectSaved(bot);
        if (owner) await this.#afterBound(owner);
        else this.#pairing().issue(bot);
      } catch (error) {
        if (error instanceof PlatformError) this.#report(error.issue);
        else if (!(error instanceof SetupError)) this.#report('profile');
      }
    });
  }

  status() {
    const { engine, bot } = this.#instance.settings();
    const owner = this.#instance.owner();
    const activeModel = this.#engine?.backend.activeModel;
    const model = engine?.backend === 'gemini-api' ? engine.model : activeModel && this.#sanitize(activeModel);
    return {
      engine: engine && { backend: engine.backend, model },
      agy: this.#agy, models: GEMINI_MODELS,
      bot: bot && { platform: bot.platform, link: this.#connected ? this.#sanitize(bot.link) : undefined },
      connected: this.#connected,
      owner: owner && { senderId: owner.senderId, dmId: owner.dmId },
      pairing: owner || !this.#connected ? undefined : this.#pair?.display(),
      stickers: this.#stickerStatus(),
      preferences: this.#instance.preferences(),
      updates: this.#updates.status(),
      issues: [...this.#issues].map((issue) => MESSAGES[issue]),
    };
  }

  startUpdates(notify: boolean): void {
    if (this.#stopping) return;
    this.#startedUpdates = notify;
    this.#updates.start(() => this.#notifyUpdate());
  }

  checkUpdates(): void {
    void this.#updates.check().then(() => this.#notifyUpdate());
  }

  installUpdate(): void {
    if (!this.#updates.install()) throw new SetupError('Check for an installable update first.', 409);
  }

  dismissUpdate(version: unknown): void {
    if (typeof version !== 'string' || !this.#updates.dismiss(version)) {
      throw new SetupError('This update is no longer available.', 409);
    }
  }

  setUpdatePreferences(automaticChecks: unknown, automaticInstall: unknown): void {
    if (typeof automaticChecks !== 'boolean' || typeof automaticInstall !== 'boolean'
      || (automaticInstall && !automaticChecks)) throw new SetupError('Choose valid update preferences.');
    this.#updates.setPreferences(automaticChecks, automaticInstall);
  }

  #notifyUpdate(): void {
    if (this.#stopping || !this.#startedUpdates) return;
    const info = this.#updates.status();
    if (!info.automaticChecks || info.automaticInstall || info.dismissed || !info.available) return;
    void this.#run(async () => {
      const update = this.#updates.status();
      const adapter = this.#adapter;
      if (adapter && this.#connected && update.automaticChecks && !update.automaticInstall && !update.dismissed && update.available) {
        const epoch = this.#epoch;
        await notifyUpdate(this.#instance, update.available.version, adapter, (owner) => this.#canSend(owner, epoch),
          this.#now(), this.#timezone);
      }
    }).catch(() => {});
  }

  setPreferences(webHeadlines: unknown): Promise<void> {
    return this.#run(() => {
      if (typeof webHeadlines !== 'boolean') throw new SetupError('Choose on or off for web headlines.');
      this.#instance.setPreferences({ webHeadlines });
    });
  }

  async #getHeadlines(): Promise<string[]> {
    if (!this.#instance.preferences().webHeadlines) return [];
    return this.#headlines.get();
  }

  setEngine(backend: unknown, model: unknown, key: unknown): Promise<void> {
    return this.#run(async () => {
      if (backend !== 'acp' && backend !== 'gemini-api') throw new SetupError('Choose an engine.');
      this.#agy = await this.#detectAgy();
      if (backend === 'acp' && !this.#agy) throw new SetupError('Install and sign in to the official Antigravity CLI first.');
      const old = this.#instance.settings().engine;
      let ref: string | undefined;
      let config: EngineConfig = { backend: 'acp' };
      if (backend === 'gemini-api') {
        const selected = model === undefined || model === '' ? GEMINI_MODELS[0] : model;
        if (!validGeminiModel(selected) || selected === key || this.#sanitize(selected) !== selected) {
          throw new SetupError('Enter a valid Gemini model ID.');
        }
        ref = key === '' && old?.backend === 'gemini-api' ? old.keyRef : this.#saveSecret(key);
        config = { backend, model: selected, keyRef: ref };
      }
      const oldRef = old?.backend === 'gemini-api' ? old.keyRef : undefined;
      try {
        if (ref) this.#secret(ref);
        await this.#closeEngine();
        this.#instance.setEngine(config);
      } catch (error) {
        if (ref !== oldRef) this.#retire(ref);
        throw error;
      }
      if (oldRef !== ref) this.#retire(oldRef);
      this.#issues.delete('backend');
      this.#issues.delete('acp-version');
      const owner = this.#instance.owner();
      if (owner) {
        this.#warm(owner);
        await this.#recoverOutbox(owner);
      }
    });
  }

  async #openAdapter(platform: Platform, token: string): Promise<BotIdentity> {
    const interrupt = () => {
      if (this.#adapter !== adapter) return;
      this.#connected = false;
      this.#epoch++;
      this.#activeTurn?.abort();
      this.#stopTyping();
      this.#stickerTask?.abort.abort();
    };
    const adapter = this.#makeAdapter(platform, token, {
      sanitize: this.#sanitize, report: this.#report, interrupted: interrupt,
      disconnected: (issue) => {
        if (this.#adapter !== adapter) return;
        interrupt();
        this.#report(issue);
        this.#onDisconnect?.();
      },
      resumed: () => {
        if (this.#adapter !== adapter || this.#paused || this.#stopping || this.#connected) return;
        this.#connected = true;
        this.#issues.delete('connection');
        const task = this.#stickerTask;
        const epoch = this.#epoch;
        void this.#run(async () => {
          const bot = this.#instance.settings().bot;
          if (bot && this.#adapter === adapter && this.#connected) this.#startAvatarSync(bot);
          await task?.done;
          const owner = this.#instance.owner();
          if (owner && this.#canSend(owner, epoch)) await this.#afterBound(owner);
        }).catch(() => this.#report('profile'));
      },
    });
    this.#adapter = adapter;
    try {
      const identity = await adapter.start((event) => this.#receive(adapter, event));
      if (identity.platform !== platform || !validUserId(platform, identity.botId)) throw new PlatformError('connection');
      this.#connected = true;
      for (const issue of ['connection', 'webhook', 'telegram-conflict', 'discord-intents', 'discord-dm'] as const) this.#issues.delete(issue);
      return identity;
    } catch (error) {
      await this.#disconnect();
      throw error instanceof PlatformError ? error : new PlatformError('connection');
    }
  }

  async #connectSaved(saved: BotConfig): Promise<BotIdentity> {
    const identity = await this.#openAdapter(saved.platform, this.#secret(saved.tokenRef));
    if (identity.botId !== saved.botId) {
      await this.#disconnect();
      throw new PlatformError('connection');
    }
    if (identity.link !== saved.link) this.#instance.setBot({ ...identity, tokenRef: saved.tokenRef });
    this.#startAvatarSync(identity);
    return identity;
  }

  #startAvatarSync(bot: BotIdentity): void {
    const adapter = this.#adapter;
    const avatar = this.#character.avatar;
    const signal = this.#avatarLifetime.signal;
    if (!adapter?.syncAvatar || !avatar || signal.aborted) return;
    const key = `${bot.platform}:${bot.botId}`;
    if (this.#avatarSyncs.has(key)) return;
    this.#avatarSyncs.add(key);
    void Promise.resolve().then(async () => {
      if (signal.aborted || this.#adapter !== adapter || !this.#connected
        || this.#instance.avatarHash(bot) === avatar.hash) return;
      await adapter.syncAvatar!(avatar.bytes, signal);
      if (!signal.aborted) this.#instance.saveAvatarHash(bot, avatar.hash);
    }).catch(() => {
      if (!signal.aborted) this.#log(`Companion ${bot.platform} avatar sync failed.\n`);
    }).finally(() => this.#avatarSyncs.delete(key));
  }

  async #disconnect(): Promise<void> {
    const adapter = this.#adapter;
    this.#connected = false;
    this.#adapter = undefined;
    this.#epoch++;
    this.#stopTyping();
    this.#activeTurn?.abort();
    const task = this.#stickerTask;
    task?.abort.abort();
    await Promise.all([task?.done, adapter?.stop().catch(() => this.#report('connection'))]);
    this.#stickers = undefined;
    this.#stickerError = undefined;
  }

  setBot(platform: unknown, token: unknown): Promise<void> {
    return this.#run(async () => {
      if (platform !== 'telegram' && platform !== 'discord') throw new SetupError('Choose a chat platform.');
      const owner = this.#instance.owner();
      if (owner && owner.platform !== platform) throw new SetupError('Unbind the current owner first.', 409);
      const old = this.#instance.settings().bot;
      const ref = this.#saveSecret(token);
      await this.#disconnect();
      try {
        const next = await this.#openAdapter(platform, this.#secret(ref));
        if (owner && next.botId !== owner.botId) throw new SetupError('Unbind before connecting a different bot.', 409);
        if (!owner) this.#pairing();
        this.#instance.setBot({ ...next, tokenRef: ref });
        this.#startAvatarSync(next);
      } catch (error) {
        await this.#disconnect();
        this.#retire(ref);
        if (old) {
          try {
            await this.#connectSaved(old);
            if (owner) await this.#afterBound(owner);
          } catch (recoveryError) {
            if (recoveryError instanceof PlatformError) this.#report(recoveryError.issue);
          }
        }
        if (error instanceof PlatformError) throw new SetupError(MESSAGES[error.issue], 422);
        throw error;
      }
      this.#retire(old?.tokenRef);
      if (owner) await this.#afterBound(owner);
      else this.#pairing().issue(this.#instance.settings().bot!);
    });
  }

  reconnect(): Promise<void> {
    return this.#run(async () => {
      const bot = this.#instance.settings().bot;
      if (!bot) throw new SetupError('Connect a bot first.');
      await this.#disconnect();
      try { await this.#connectSaved(bot); } catch (error) {
        if (error instanceof PlatformError) throw new SetupError(MESSAGES[error.issue], 422);
        throw error;
      }
      const owner = this.#instance.owner();
      if (owner) await this.#afterBound(owner);
      else this.#pairing().issue(bot);
    });
  }

  regenerate(): Promise<void> {
    return this.#run(() => {
      const bot = this.#instance.settings().bot;
      if (!bot || !this.#connected || this.#instance.owner()) throw new SetupError('Connect an unpaired bot first.', 409);
      this.#pairing().issue(bot);
      this.#epoch++;
    });
  }

  manual(senderId: unknown): Promise<void> {
    return this.#run(async () => {
      const bot = this.#instance.settings().bot;
      if (!bot || !this.#connected || !this.#adapter || this.#instance.owner()) {
        throw new SetupError('Connect an unpaired bot first.', 409);
      }
      if (typeof senderId !== 'string' || !validUserId(bot.platform, senderId.trim())) throw new SetupError('Enter a valid numeric User ID.');
      try {
        const route = await this.#adapter.manualRoute(senderId.trim());
        const owner = this.#pairing().manual(route);
        await this.#afterBound(owner, true);
      } catch (error) {
        if (error instanceof PlatformError) throw new SetupError(MESSAGES[error.issue], 422);
        throw error;
      }
    });
  }

  unbind(): Promise<void> {
    this.#paused = true;
    this.#activeTurn?.abort();
    const stop = this.#disconnect();
    return this.#run(async () => {
      try {
        await stop;
        const owner = this.#instance.owner();
        this.#instance.unbind();
        await this.#disconnect();
        await this.#closeEngine();
        if (this.#profile || owner) discardOldOutbox(this.#getProfile());
      } finally { this.#paused = false; }
    });
  }

  #getProfile(): ProfileStore {
    return this.#profile ??= profileFor(this.#instance, this.#character);
  }

  readProfile(file: EditableFile) {
    return this.#run(() => {
      const saved = this.#getProfile().readEdit(file);
      // Preserve the edit version, but do not return credentials present in manually edited files.
      const text = this.#sanitize(saved.text);
      return { ...saved, text, editable: text === saved.text };
    });
  }

  saveProfile(file: EditableFile, version: string | null, text: string): Promise<void> {
    return this.#run(() => {
      const profile = this.#getProfile();
      const current = profile.readEdit(file).text;
      if (this.#sanitize(current) !== current || this.#sanitize(text) !== text) {
        throw new SetupError('Remove credential-like text in the local file before saving here.', 422);
      }
      profile.saveEdit(file, version, text);
    });
  }

  #prepareEngine(owner: OwnerRoute): CompanionEngine | undefined {
    if (this.#engine) return this.#engine;
    const config = this.#instance.settings().engine;
    if (!config) return;
    try {
      const key = config.backend === 'gemini-api' ? this.#secret(config.keyRef) : undefined;
      const profile = this.#getProfile();
      this.#engine = new CompanionEngine(profile, this.#character, this.#makeEngine(config, key, this.#instance.root),
        { backendId: config.backend, bindingGeneration: owner.generation, sanitize: this.#sanitize,
          now: () => new Date(this.#now()), timezone: this.#timezone });
      if (this.#engine.recoveryConflicts.length) this.#report('profile');
      return this.#engine;
    } catch {
      this.#report('backend');
    }
  }

  async #closeEngine(): Promise<void> {
    const engine = this.#engine;
    this.#engine = undefined;
    await engine?.close(false);
  }

  #warm(owner: OwnerRoute): void {
    const engine = this.#prepareEngine(owner);
    if (engine?.options.backendId !== 'acp') return;
    void engine.warm().then(() => {
      if (this.#engine === engine) this.#issues.delete('acp-version');
    }).catch((error) => {
      if (this.#engine === engine && !this.#paused && !this.#stopping) {
        this.#report(error instanceof AcpVersionError ? 'acp-version' : 'backend');
      }
    });
  }

  async #afterBound(owner: OwnerRoute, welcome = false): Promise<void> {
    const adapter = this.#adapter;
    const epoch = this.#epoch;
    if (!adapter || !this.#canSend(owner, epoch)) return;
    try {
      this.#stickers = this.#stickerCache.get(owner.platform);
      if (!this.#stickers) {
        this.#stickers = loadStickers(owner.platform, undefined, () => this.#report('assets'));
        this.#stickerCache.set(owner.platform, this.#stickers);
      }
      adapter.loadLocalAssets?.(this.#stickers, this.#character.memes);
    } catch { this.#report('assets'); }
    if (welcome) {
      const text = this.#instance.settings().engine ? WELCOME : NEEDS_ENGINE;
      await adapter.sendText(owner, text, () => this.#canSend(owner, epoch))
        .catch((error) => this.#report(error instanceof PlatformError ? error.issue : 'connection'));
    }
    if (!this.#canSend(owner, epoch)) return;
    if (!this.#engine) this.#warm(owner);
    this.#startStickerSync(owner);
    await this.#recoverOutbox(owner);
  }

  async #recoverOutbox(owner: OwnerRoute): Promise<void> {
    try {
      if (!this.#engine) return;
      const profile = this.#getProfile();
      discardOldOutbox(profile, owner.generation);
      const ready = profile.db.prepare(`SELECT outbox.id FROM outbox JOIN turns ON turns.id=outbox.turn_id
        WHERE outbox.status='ready' AND outbox.binding_generation=? ORDER BY turns.seq`).all(owner.generation);
      const epoch = this.#epoch;
      for (const row of ready) await this.#deliver(owner, String(row.id), epoch);
    } catch { this.#report('profile'); }
  }

  #stickerStatus() {
    return {
      syncing: Boolean(this.#stickerTask && !this.#stickerTask.abort.signal.aborted),
      ready: this.#adapter?.readyAssets ?? 0,
      total: this.#stickers?.length ?? 0,
      error: this.#stickerError,
    };
  }

  syncStickers(): void {
    const owner = this.#instance.owner();
    if (!owner || !this.#canSend(owner, this.#epoch)) throw new SetupError('Pair a connected bot first.', 409);
    this.#startStickerSync(owner);
  }

  #startStickerSync(owner: OwnerRoute): void {
    const adapter = this.#adapter;
    const assets = this.#stickers;
    const epoch = this.#epoch;
    if (this.#stickerTask || !adapter || !assets?.length || !this.#canSend(owner, epoch)) return;
    const db = this.#getProfile().db;
    const abort = new AbortController();
    this.#stickerError = undefined;
    this.#issues.delete('assets');
    const done = Promise.resolve().then(() => {
      abort.signal.throwIfAborted();
      return adapter.syncAssets(owner, assets, db, abort.signal);
    }).catch((error) => {
      if (!abort.signal.aborted && this.#canSend(owner, epoch)) {
        this.#stickerError = stickerSyncReason(error);
        this.#report('assets');
      }
    }).finally(() => {
      this.#stickerTask = undefined;
      try {
        if (this.#instance.owner()?.generation === owner.generation) {
          this.#instance.saveStickerStatus(owner, { ...this.#stickerStatus(), ready: adapter.readyAssets ?? 0, total: assets.length });
        }
      } catch { this.#report('profile'); }
    });
    this.#stickerTask = { abort, done };
    try { this.#instance.saveStickerStatus(owner, this.#stickerStatus()); } catch { this.#report('profile'); }
  }

  #binding(owner: OwnerRoute): Binding {
    const row = this.#instance.db.prepare('SELECT bound_at FROM owner WHERE singleton=1 AND generation=?').get(owner.generation);
    return { generation: owner.generation, boundAt: Number(row!.bound_at) };
  }

  #scheduler(): ProactiveScheduler {
    return this.#proactive ??= new ProactiveScheduler(this.#getProfile().db, this.#character.scheduleSeeds,
      this.#character.proactiveTemplates, this.#timezone, this.#now, this.#random);
  }

  tickProactive(): Promise<void> {
    const slot = Math.floor(this.#now() / SLOT_MS);
    return this.#run(async () => {
      const owner = this.#instance.owner();
      if (!owner) return;
      const adapter = this.#adapter;
      const epoch = this.#epoch;
      const profile = this.#getProfile();
      if (shouldDream(profile, owner.generation, new Date(this.#now()), this.#timezone)) {
        const engine = this.#prepareEngine(owner);
        if (engine) {
          const result = await runDream(profile, this.#character, engine.backend, {
            generation: owner.generation,
            now: new Date(this.#now()),
            timezone: this.#timezone,
            sanitize: this.#sanitize,
          }).catch(() => undefined);
          if (!result?.ran && result?.reason !== 'not-enough-turns') this.#report('backend');
        }
      }
      await this.#scheduler().tick(
        this.#binding(owner),
        () => profile.snapshot().mood,
        () => Boolean(adapter) && this.#canSend(owner, epoch),
        (text, canDispatch) => adapter!.sendText(owner, this.#sanitize(text), canDispatch),
        slot,
        async ({ slot: activeSlot, topic, activity, fallbackText }) => {
          const engine = this.#prepareEngine(owner);
          if (!engine) return fallbackText || undefined;
          const turnId = `proactive:${owner.generation}:${activeSlot}`;
          const headlines = await this.#getHeadlines();
          const trigger = `Proactive check-in (${topic}; current routine: ${activity}). Send one short, natural message referencing recent conversation, diary, or routine if relevant—or emit proactive_reclaim if staying quiet feels better right now.`;
          const result = await engine.turn({
            turnId,
            eventId: turnId,
            text: trigger,
            proactive: true,
            headlines,
            bindingGeneration: owner.generation,
          });
          profile.db.prepare("UPDATE outbox SET status='cancelled' WHERE id=? AND status='ready'").run(turnId);
          if (result.actions.some((action) => action.type === 'proactive_reclaim')) return undefined;
          if (result.finish === 'complete' && result.visible.trim()) return result.visible.trim();
          return fallbackText || undefined;
        },
      );
    }).catch((error) => this.#report(error instanceof PlatformError ? error.issue : 'profile'));
  }

  tickReminders(): Promise<void> {
    return this.#run(async () => {
      const owner = this.#instance.owner();
      const adapter = this.#adapter;
      const epoch = this.#epoch;
      if (!owner || !adapter || !this.#canSend(owner, epoch)) return;
      const profile = this.#getProfile();
      const nowMs = this.#now();
      const nowIso = new Date(nowMs).toISOString();
      const staleIso = new Date(nowMs - 24 * 3_600_000).toISOString();
      profile.db.prepare("UPDATE reminders SET status='cancelled' WHERE binding_generation=? AND status='pending' AND due_at < ?")
        .run(owner.generation, staleIso);
      const due = profile.db.prepare(`SELECT id, text FROM reminders
        WHERE binding_generation=? AND status='pending' AND due_at <= ? ORDER BY due_at LIMIT 5`)
        .all(owner.generation, nowIso) as { id: string; text: string }[];
      for (const item of due) {
        if (!this.#canSend(owner, epoch)) break;
        const claimed = profile.db.prepare("UPDATE reminders SET status='sending' WHERE id=? AND status='pending'").run(item.id).changes;
        if (!claimed) continue;
        const turnId = `reminder:${item.id}`;
        let delivered = false;
        try {
          const engine = this.#prepareEngine(owner);
          if (engine) {
            const result = await engine.turn({
              turnId,
              eventId: turnId,
              text: `[Scheduled reminder due now] Remind the owner naturally in-character: ${item.text}`,
              proactive: true,
              bindingGeneration: owner.generation,
            });
            if (result.finish === 'complete' && result.visible.trim()) {
              // An unconfirmed send may already have reached the owner. Never send a second copy.
              delivered = await this.#deliver(owner, turnId, epoch);
              if (!delivered) continue;
            } else {
              profile.db.prepare("UPDATE outbox SET status='cancelled' WHERE id=? AND status='ready'").run(turnId);
            }
          }
          if (!delivered && this.#canSend(owner, epoch)) {
            const receipt = await adapter.sendText(owner, this.#sanitize(`Hey! Quick reminder: ${item.text}`), () => this.#canSend(owner, epoch));
            delivered = Boolean(receipt);
            if (!delivered) this.#report('connection');
          }
        } catch (error) {
          this.#report(error instanceof PlatformError ? error.issue : 'connection');
        } finally {
          profile.db.prepare("UPDATE reminders SET status=?, sent_at=? WHERE id=?")
            .run(delivered ? 'sent' : 'cancelled', delivered ? new Date(this.#now()).toISOString() : null, item.id);
        }
      }
    }).catch((error) => this.#report(error instanceof PlatformError ? error.issue : 'profile'));
  }

  startProactive(): void {
    if (this.#timer || this.#stopping) return;
    const run = () => {
      if (this.#stopping) return;
      void this.tickProactive();
      this.#timer = setTimeout(run, SLOT_MS - (this.#now() % SLOT_MS));
    };
    run();
    const runReminders = () => {
      if (this.#stopping) return;
      void this.tickReminders();
      this.#notifyUpdate();
      this.#reminderTimer = setTimeout(runReminders, 60_000 - (this.#now() % 60_000));
    };
    runReminders();
  }

  #startTyping(adapter: PlatformAdapter, owner: OwnerRoute, epoch: number): void {
    if (!adapter.sendTyping || this.#typing || !this.#canSend(owner, epoch)) return;
    const abort = this.#typing = new AbortController();
    let pending = false;
    const send = () => {
      if (pending || abort.signal.aborted || !this.#canSend(owner, epoch)) return;
      pending = true;
      void Promise.resolve().then(() => {
        if (!abort.signal.aborted) return adapter.sendTyping!(owner, abort.signal);
      }).catch(() => {}).finally(() => { pending = false; });
    };
    const interval = setInterval(send, owner.platform === 'telegram' ? 4000 : 8000);
    interval.unref();
    abort.signal.addEventListener('abort', () => clearInterval(interval), { once: true });
    send();
  }

  #stopTyping(): void {
    this.#typing?.abort();
    this.#typing = undefined;
  }

  #feedback(adapter: PlatformAdapter, route: OwnerRoute, epoch: number, kind: string, eventId: string, text: string): void {
    const now = this.#now();
    const sender = `${epoch}:${route.platform}:${route.senderId}:`;
    const key = sender + kind;
    const event = sender + 'event:' + eventId;
    if ((this.#feedbackTimes.get(key) ?? -Infinity) > now || (this.#feedbackTimes.get(event) ?? -Infinity) > now) return;
    this.#feedbackTimes.set(key, now + 10_000);
    this.#feedbackTimes.set(event, now + 60_000);
    while (this.#feedbackTimes.size > 512) this.#feedbackTimes.delete(this.#feedbackTimes.keys().next().value!);
    const canDispatch = () => this.#adapter === adapter && (route.generation
      ? this.#canSend(route, epoch) : this.#connected && !this.#paused && this.#epoch === epoch && !this.#instance.owner());
    void adapter.sendText(route, text, canDispatch).catch(() => {});
  }

  #guidePairing(adapter: PlatformAdapter, event: DirectEvent, epoch: number): void {
    const bot = this.#instance.settings().bot;
    if (bot?.platform === event.platform && bot.botId === event.botId
      && validUserId(event.platform, event.senderId) && validUserId(event.platform, event.dmId)) {
      this.#feedback(adapter, { ...event, generation: 0 }, epoch, 'pair', event.eventId, PAIR_GUIDE);
    }
  }

  #acceptChat(adapter: PlatformAdapter, event: DirectEvent, owner: OwnerRoute, epoch: number, queued = false): string | undefined {
    const turnId = sha256(`${event.platform}:${event.botId}:${owner.generation}:${event.eventId}`);
    try {
      if (this.#getProfile().db.prepare('SELECT 1 FROM turns WHERE id=?').get(turnId)) return;
      this.#scheduler().ownerActivity(this.#binding(owner));
    } catch { this.#report('profile'); return; }
    const reply = (kind: string, text: string) => this.#feedback(adapter, owner, epoch, kind, event.eventId, text);
    if (!event.text.trim() && !event.media?.length) reply('media', 'I can’t open this attachment. Try a photo, GIF, sticker or short video.');
    else if (Buffer.byteLength(event.text) > 8192) reply('long', 'That message is too long. Please split it into shorter messages.');
    else if (!this.#instance.settings().engine) reply('engine', 'Open your local Gemini-chan setup page and save an AI engine first.');
    else if (!queued && this.#queuedEvents >= 32) reply('busy', 'I have a full queue right now. Please try again in a moment.');
    else return turnId;
  }

  #receive(adapter: PlatformAdapter, event: DirectEvent): void {
    if (this.#stopping || this.#paused || !this.#connected || this.#adapter !== adapter) return;
    const epoch = this.#epoch;
    const generation = this.#instance.owner()?.generation;
    const key = `${epoch}:${event.platform}:${event.botId}:${event.senderId}:${event.dmId}:${event.eventId}`;
    if (this.#activeEvents.has(key)) return;
    let accepted: string | undefined;
    if (generation) {
      const owner = authorizeOwner(this.#instance, event, generation);
      if (!owner) return;
      accepted = this.#acceptChat(adapter, event, owner, epoch);
      if (!accepted) return;
      this.#startTyping(adapter, owner, epoch);
    } else {
      if (!pairingPin(event) && !this.#queuedEvents) {
        this.#guidePairing(adapter, event, epoch);
        return;
      }
      if (this.#queuedEvents >= 32) return;
    }
    this.#activeEvents.add(key);
    this.#queuedEvents++;
    void this.#run(async () => {
      if (this.#paused || this.#epoch !== epoch || this.#adapter !== adapter || !this.#connected) return;
      const current = this.#instance.owner();
      if (!current) {
        if (pairingPin(event)) {
          const owner = this.#pairing().attempt(event);
          if (owner) await this.#afterBound(owner, true);
        } else this.#guidePairing(adapter, event, epoch);
        return;
      }
      const owner = authorizeOwner(this.#instance, event, generation ?? current.generation);
      if (!owner || (!generation && pairingPin(event))) return;
      const turnId = accepted ?? this.#acceptChat(adapter, event, owner, epoch, true);
      if (!turnId) return;
      const engine = this.#prepareEngine(owner);
      if (!engine) {
        this.#feedback(adapter, owner, epoch, 'engine', event.eventId, 'Check your AI engine on the local Gemini-chan setup page.');
        return;
      }
      this.#startTyping(adapter, owner, epoch);
      const abort = this.#activeTurn = new AbortController();
      try {
        const headlines = await this.#getHeadlines();
        const visuals = event.media?.length ? await prepareVisuals(event.media, abort.signal) : undefined;
        if (abort.signal.aborted || this.#epoch !== epoch || this.#adapter !== adapter) return;
        const result = await engine.turn({ turnId, eventId: event.eventId, text: event.text, hasMedia: event.hasMedia, visuals,
          headlines, bindingGeneration: owner.generation, signal: abort.signal });
        if (result.finish === 'error') this.#report('backend');
        else if (result.finish === 'complete') {
          this.#issues.delete('backend');
          this.#issues.delete('acp-version');
        }
        if (result.status === 'conflict') this.#report('profile');
        if (!abort.signal.aborted) await this.#deliver(owner, turnId, epoch);
      } finally {
        this.#activeTurn = undefined;
        this.#stopTyping();
      }
    }).catch((error) => this.#report(error instanceof PlatformError ? error.issue : 'profile'))
      .finally(() => {
        this.#queuedEvents--;
        this.#activeEvents.delete(key);
        if (!this.#queuedEvents) this.#stopTyping();
      });
  }

  #canSend(owner: OwnerRoute, epoch: number): boolean {
    return this.#connected && !this.#paused && this.#epoch === epoch
      && this.#instance.owner()?.generation === owner.generation;
  }

  async #pauseDelivery(ms: number, canDispatch: () => boolean): Promise<boolean> {
    if (ms <= 0) return canDispatch();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
    });
    return canDispatch() && !this.#stopping;
  }

  async #deliver(owner: OwnerRoute, turnId: string, epoch: number): Promise<boolean> {
    const adapter = this.#adapter;
    if (!adapter || !this.#profile || !this.#canSend(owner, epoch)) return false;
    const db = this.#profile.db;
    const row = db.prepare(`UPDATE outbox SET status='sending'
      WHERE id=? AND status='ready' AND binding_generation=? RETURNING payload`).get(turnId, owner.generation);
    if (!row) return false;
    this.#stopTyping();
    const canDispatch = () => this.#canSend(owner, epoch);
    try {
      const { text, stickers } = JSON.parse(String(row.payload)) as { text: string; stickers: { assetId: string }[] };
      const bubbles = text ? splitChatBubbles(this.#sanitize(text)) : [];
      let id: string | undefined;
      for (let i = 0; i < bubbles.length; i++) {
        if (i > 0) {
          void adapter.sendTyping?.(owner).catch(() => {});
          if (!await this.#pauseDelivery(this.#bubbleDelay(bubbles[i]!), canDispatch)) throw new PlatformError('connection');
        }
        const sent = await adapter.sendText(owner, bubbles[i]!, canDispatch);
        if (!sent || !canDispatch()) throw new PlatformError('connection');
        id ??= sent;
      }
      if (stickers.length && bubbles.length) {
        if (!await this.#pauseDelivery(Math.min(450, this.#bubbleDelay('')), canDispatch)) throw new PlatformError('connection');
      }
      for (const { assetId } of stickers) {
        if (!canDispatch()) throw new PlatformError('connection');
        await adapter.sendAsset(owner, this.#character.stickerFallbacks.get(assetId) ?? assetId, canDispatch);
      }
      if (!canDispatch()) throw new PlatformError('connection');
      db.prepare("UPDATE outbox SET status='sent', remote_message_id=? WHERE id=?").run(id ?? null, turnId);
      return true;
    } catch (error) {
      db.prepare("UPDATE outbox SET status='unknown' WHERE id=?").run(turnId);
      this.#report(error instanceof PlatformError ? error.issue : 'connection');
      return false;
    }
  }

  close(): Promise<void> {
    return this.#closeTask ??= this.#shutdown();
  }

  async #shutdown(): Promise<void> {
    this.#stopping = true;
    this.#avatarLifetime.abort();
    const updates = this.#updates.close();
    clearTimeout(this.#timer);
    clearTimeout(this.#reminderTimer);
    this.#paused = true;
    this.#activeTurn?.abort();
    const stop = this.#disconnect();
    try {
      await this.#queue;
      await stop;
      await this.#disconnect();
      await this.#closeEngine();
    } finally {
      await updates;
      try { this.#profile?.close(); } finally { this.#instance.close(); }
    }
  }
}
