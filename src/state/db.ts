import { chmodSync, closeSync, constants, lstatSync, mkdirSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export function privateDirectory(path: string, recursive = false): void {
  try {
    mkdirSync(path, { mode: 0o700, recursive });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const info = lstatSync(path);
  if (!info.isDirectory() || (process.platform !== 'win32' && (info.mode & 0o077))) {
    throw new Error('Expected a private data directory');
  }
}

export function openPrivateDatabase(path: string): DatabaseSync {
  const fd = openSync(path, constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.nlink !== 1 || (process.platform !== 'win32' && (info.mode & 0o077))) {
      throw new Error('Expected a private SQLite file');
    }
    if (process.platform !== 'win32') chmodSync(path, 0o600);
  } finally {
    closeSync(fd);
  }
  return new DatabaseSync(path);
}

/** A separate SQLite write lock spans the process lifetime and is released by the OS on exit. */
export function acquireWriter(path: string): DatabaseSync {
  const lock = openPrivateDatabase(path);
  try {
    lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
    return lock;
  } catch {
    lock.close();
    throw new Error('Another companion is using this data directory');
  }
}

export function transaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function configureDatabase(db: DatabaseSync): void {
  db.exec('PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
}

export function openProfileDb(path: string): DatabaseSync {
  const db = openPrivateDatabase(path);
  try {
    configureDatabase(db);
    const version = db.prepare('PRAGMA user_version').get()?.user_version;
    if (version === 0) transaction(db, () => db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, backend TEXT NOT NULL, model TEXT NOT NULL, config_version INTEGER NOT NULL,
        prefix TEXT NOT NULL, prefix_hash TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE turns (
        seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL REFERENCES sessions(id),
        event_id TEXT NOT NULL, binding_generation INTEGER NOT NULL DEFAULT 0,
        user_text TEXT NOT NULL, assistant_text TEXT NOT NULL, created_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','done','conflict')), result TEXT NOT NULL,
        UNIQUE(binding_generation, event_id)
      );
      CREATE TABLE effects (
        turn_id TEXT NOT NULL REFERENCES turns(id), idx INTEGER NOT NULL, action TEXT NOT NULL, files TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','done','conflict')), PRIMARY KEY(turn_id, idx)
      );
      CREATE TABLE outbox (
        id TEXT PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES turns(id), binding_generation INTEGER NOT NULL,
        payload TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('held','ready','sending','sent','unknown','cancelled')),
        remote_message_id TEXT
      );
      CREATE TABLE proactive_state (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1), timezone TEXT NOT NULL, last_activity TEXT,
        last_roll_slot TEXT, last_sent TEXT, misses INTEGER NOT NULL DEFAULT 0,
        unanswered INTEGER NOT NULL DEFAULT 0, paused_until TEXT
      );
      CREATE TABLE assets (
        bot_id TEXT NOT NULL, asset_id TEXT NOT NULL, hash TEXT NOT NULL, remote_id TEXT,
        status TEXT NOT NULL, PRIMARY KEY(bot_id, asset_id, hash)
      );
      CREATE TABLE prefix_measurements (
        model TEXT NOT NULL, prefix_hash TEXT NOT NULL, token_count INTEGER NOT NULL,
        PRIMARY KEY(model, prefix_hash)
      );
      PRAGMA user_version=1;
    `));
    else if (version !== 1 && version !== 2 && version !== 3) throw new Error('Unsupported profile database version');
    if (version < 2) transaction(db, () => db.exec(`
      ALTER TABLE proactive_state ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE proactive_state ADD COLUMN activity_event TEXT NOT NULL DEFAULT 'paired';
      CREATE TABLE daily_schedules (local_date TEXT PRIMARY KEY, activities TEXT NOT NULL);
      CREATE TABLE proactive_deliveries (
        generation INTEGER NOT NULL, slot INTEGER NOT NULL, status TEXT NOT NULL,
        remote_message_id TEXT, PRIMARY KEY(generation, slot)
      );
      PRAGMA user_version=2;
    `));
    if (version < 3) transaction(db, () => db.exec(`
      CREATE TABLE IF NOT EXISTS reminders (
        id TEXT PRIMARY KEY,
        binding_generation INTEGER NOT NULL DEFAULT 0,
        due_at TEXT NOT NULL,
        text TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','sending','sent','cancelled')),
        created_at TEXT NOT NULL,
        sent_at TEXT
      );
      CREATE TABLE IF NOT EXISTS dream_state (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        last_dream_at TEXT,
        last_turn_seq INTEGER NOT NULL DEFAULT 0
      );
      PRAGMA user_version=3;
    `));
    db.exec("UPDATE proactive_deliveries SET status='unknown' WHERE status='sending'");
    db.exec("UPDATE outbox SET status = 'unknown' WHERE status = 'sending'");
    db.exec("UPDATE reminders SET status = 'cancelled' WHERE status = 'sending'");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
