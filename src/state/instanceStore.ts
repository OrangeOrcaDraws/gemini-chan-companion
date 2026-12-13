import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { BotIdentity, OwnerRoute, Platform } from '../platforms/types.js';
import { acquireWriter, configureDatabase, openPrivateDatabase, privateDirectory, transaction } from './db.js';

export const instanceRoot = (dataDir?: string) => resolve(dataDir ?? join(homedir(), '.gemini-chan-companion'));

export type EngineConfig = { backend: 'acp' } | { backend: 'gemini-api'; model: string; keyRef: string };
export type StickerStatus = { syncing: boolean; ready: number; total: number; error?: string };
export type BotConfig = BotIdentity & { tokenRef: string };
export type CompanionPreferences = { webHeadlines: boolean };
export type UpdatePreferences = { automaticChecks: boolean; automaticInstall: boolean; dismissedVersion?: string };

function readSettings(db: DatabaseSync): { engine?: EngineConfig; bot?: BotConfig } {
  const row = db.prepare('SELECT engine, bot FROM settings WHERE singleton=1').get();
  return {
    engine: row?.engine ? JSON.parse(String(row.engine)) as EngineConfig : undefined,
    bot: row?.bot ? JSON.parse(String(row.bot)) as BotConfig : undefined,
  };
}

function readOwner(db: DatabaseSync): OwnerRoute | undefined {
  return db.prepare(`SELECT platform, bot_id AS botId, sender_id AS senderId, dm_id AS dmId, generation
    FROM owner WHERE singleton=1`).get() as OwnerRoute | undefined;
}

export class InstanceStore {
  readonly root: string;
  readonly db: DatabaseSync;
  readonly #lock: DatabaseSync;

  constructor(dataDir?: string) {
    this.root = instanceRoot(dataDir);
    privateDirectory(this.root, true);
    const privatePath = join(this.root, 'private');
    privateDirectory(privatePath);
    // Phase 1 CLI and the service share this instance-wide writer lock.
    this.#lock = acquireWriter(join(privatePath, 'writer.sqlite'));
    try {
      const db = openPrivateDatabase(join(privatePath, 'instance.sqlite'));
      try {
        configureDatabase(db);
        const version = db.prepare('PRAGMA user_version').get()?.user_version;
        if (version === 0) transaction(db, () => db.exec(`
          CREATE TABLE settings (
            singleton INTEGER PRIMARY KEY CHECK(singleton=1), generation INTEGER NOT NULL DEFAULT 0,
            engine TEXT, bot TEXT
          );
          INSERT INTO settings(singleton) VALUES(1);
          CREATE TABLE owner (
            singleton INTEGER PRIMARY KEY CHECK(singleton=1),
            platform TEXT NOT NULL CHECK(platform IN ('telegram','discord')),
            bot_id TEXT NOT NULL, sender_id TEXT NOT NULL, dm_id TEXT NOT NULL, generation INTEGER NOT NULL,
            bound_at INTEGER NOT NULL, pin_event TEXT
          );
          CREATE TABLE pairing (
            singleton INTEGER PRIMARY KEY CHECK(singleton=1),
            platform TEXT NOT NULL CHECK(platform IN ('telegram','discord')),
            bot_id TEXT NOT NULL, digest BLOB NOT NULL, issued_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL CHECK(attempts BETWEEN 0 AND 5),
            sender_windows TEXT NOT NULL DEFAULT '{}', seen TEXT NOT NULL DEFAULT '[]'
          );
          PRAGMA user_version=1;
        `));
        else if (version !== 1) throw new Error('Unsupported instance database version');
        db.exec(`
          CREATE TABLE IF NOT EXISTS sticker_status (
            generation INTEGER PRIMARY KEY, syncing INTEGER NOT NULL, ready INTEGER NOT NULL,
            total INTEGER NOT NULL, error TEXT
          );
          CREATE TABLE IF NOT EXISTS bot_profile_sync (
            platform TEXT NOT NULL CHECK(platform IN ('telegram','discord')),
            bot_id TEXT NOT NULL, avatar_hash TEXT NOT NULL,
            PRIMARY KEY (platform, bot_id)
          );
          CREATE TABLE IF NOT EXISTS preferences (
            singleton INTEGER PRIMARY KEY CHECK(singleton=1),
            web_headlines INTEGER NOT NULL DEFAULT 0
          );
          INSERT OR IGNORE INTO preferences(singleton, web_headlines) VALUES(1, 0);
          CREATE TABLE IF NOT EXISTS update_preferences (
            singleton INTEGER PRIMARY KEY CHECK(singleton=1),
            automatic_checks INTEGER NOT NULL DEFAULT 1,
            automatic_install INTEGER NOT NULL DEFAULT 0,
            dismissed_version TEXT
          );
          INSERT OR IGNORE INTO update_preferences(singleton) VALUES(1);
        `);
      } catch (error) {
        db.close();
        throw error;
      }
      this.db = db;
    } catch (error) {
      this.#lock.close();
      throw error;
    }
  }

  settings() { return readSettings(this.db); }
  owner() { return readOwner(this.db); }

  preferences(): CompanionPreferences {
    const row = this.db.prepare('SELECT web_headlines FROM preferences WHERE singleton=1').get();
    return { webHeadlines: Boolean(row?.web_headlines) };
  }

  setPreferences(prefs: CompanionPreferences): void {
    this.db.prepare(`INSERT INTO preferences (singleton, web_headlines) VALUES (1, ?)
      ON CONFLICT(singleton) DO UPDATE SET web_headlines=excluded.web_headlines`).run(Number(Boolean(prefs.webHeadlines)));
  }

  updatePreferences(): UpdatePreferences {
    const row = this.db.prepare('SELECT automatic_checks, automatic_install, dismissed_version FROM update_preferences WHERE singleton=1').get();
    return { automaticChecks: Boolean(row?.automatic_checks), automaticInstall: Boolean(row?.automatic_install),
      dismissedVersion: typeof row?.dismissed_version === 'string' ? row.dismissed_version : undefined };
  }

  setUpdatePreferences(prefs: UpdatePreferences): void {
    this.db.prepare('UPDATE update_preferences SET automatic_checks=?, automatic_install=?, dismissed_version=? WHERE singleton=1')
      .run(Number(prefs.automaticChecks), Number(prefs.automaticInstall), prefs.dismissedVersion ?? null);
  }

  setEngine(config: EngineConfig): void {
    this.db.prepare('UPDATE settings SET engine=? WHERE singleton=1').run(JSON.stringify(config));
  }

  setBot(config: BotConfig): void {
    transaction(this.db, () => {
      const owner = this.owner();
      if (owner && (owner.platform !== config.platform || owner.botId !== config.botId)) {
        throw new Error('Unbind the current owner first');
      }
      this.db.prepare('UPDATE settings SET bot=? WHERE singleton=1').run(JSON.stringify(config));
      this.db.exec('DELETE FROM pairing');
    });
  }

  saveStickerStatus(owner: OwnerRoute, status: StickerStatus): void {
    this.db.prepare('INSERT OR REPLACE INTO sticker_status VALUES (?, ?, ?, ?, ?)')
      .run(owner.generation, Number(status.syncing), status.ready, status.total, status.error ?? null);
  }

  avatarHash(bot: BotIdentity): string | undefined {
    return this.db.prepare('SELECT avatar_hash FROM bot_profile_sync WHERE platform=? AND bot_id=?')
      .get(bot.platform, bot.botId)?.avatar_hash as string | undefined;
  }

  saveAvatarHash(bot: BotIdentity, hash: string): void {
    this.db.prepare(`INSERT INTO bot_profile_sync (platform, bot_id, avatar_hash) VALUES (?, ?, ?)
      ON CONFLICT(platform, bot_id) DO UPDATE SET avatar_hash=excluded.avatar_hash`).run(bot.platform, bot.botId, hash);
  }

  unbind(): void {
    transaction(this.db, () => this.db.exec(`
      DELETE FROM pairing; DELETE FROM owner; DELETE FROM sticker_status;
      UPDATE settings SET generation=generation+1 WHERE singleton=1;
    `));
  }

  close(): void {
    try { this.db.close(); } finally { this.#lock.close(); }
  }

  static status(dataDir?: string): { platform?: Platform; backend?: EngineConfig['backend']; bound: boolean } {
    const { engine, bot, bound } = InstanceStore.inspect(dataDir);
    return { platform: bot?.platform, backend: engine?.backend, bound };
  }

  static inspect(dataDir?: string): { engine?: EngineConfig; bot?: BotConfig; bound: boolean; generation?: number; stickers?: StickerStatus } {
    const root = instanceRoot(dataDir);
    const path = join(root, 'private', 'instance.sqlite');
    try {
      for (const [index, item] of [root, join(root, 'private'), path].entries()) {
        const info = lstatSync(item);
        if (!(index === 2 ? info.isFile() && info.nlink === 1 : info.isDirectory())
          || (process.platform !== 'win32' && info.mode & 0o077)) throw new Error('Invalid instance storage');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { bound: false };
      throw error;
    }
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const { engine, bot } = readSettings(db);
      const owner = readOwner(db);
      const row = owner && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sticker_status'").get()
        ? db.prepare('SELECT syncing, ready, total, error FROM sticker_status WHERE generation=?').get(owner.generation)
        : undefined;
      const stickers = row && { syncing: Boolean(row.syncing), ready: Number(row.ready), total: Number(row.total),
        error: typeof row.error === 'string' ? row.error : undefined };
      return { engine, bot, bound: Boolean(owner), generation: owner?.generation, stickers };
    } finally { db.close(); }
  }
}
