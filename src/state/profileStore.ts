import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fsyncSync, fstatSync, linkSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Action, Target } from '../core/actionParser.js';
import { record, sha256, stripBom } from '../core/text.js';
import { acquireWriter, openProfileDb, privateDirectory } from './db.js';
import type { InstanceStore } from './instanceStore.js';

const ENTRY = /^- \[([a-z0-9][a-z0-9_-]{0,63})\] (.+)$/u;
const LIMIT = { 'USER.md': 32 * 1024, 'DIARY.md': 64 * 1024, 'MEMORY.md': 512 * 1024, 'VOICE.md': 32 * 1024, 'mood.json': 1024 };
const DIARY_WINDOW = 32;

export const EDITABLE_FILES = ['USER.md', 'DIARY.md', 'MEMORY.md', 'VOICE.md'] as const;
export type EditableFile = typeof EDITABLE_FILES[number];
type ProfileFile = keyof typeof LIMIT | `diary/${string}.md`;
interface Entry { id: string; text: string }
interface FileSnapshot { raw: string | null; hash: string | null }
export interface FileChange {
  file: ProfileFile;
  before: FileSnapshot;
  after: { raw: string; hash: string };
  backupSlot: number;
}
export interface ProfileSnapshot {
  user: string;
  diary: Entry[];
  memory: Entry[];
  voice: Entry[];
  mood: string;
  files: Record<'DIARY.md' | 'MEMORY.md' | 'VOICE.md' | 'mood.json', FileSnapshot>;
}
export class ProfileConflict extends Error {
  constructor() { super('The profile changed outside the companion'); }
}
export class ProfileLimit extends Error {
  constructor() { super('A profile file exceeds its size limit'); }
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function readBounded(path: string, limit: number): FileSnapshot {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (missing(error)) return { raw: null, hash: null };
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) throw new ProfileConflict();
    const buffer = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < buffer.length) {
      const bytes = readSync(fd, buffer, size, buffer.length - size, null);
      if (!bytes) break;
      size += bytes;
    }
    if (size > limit) throw new ProfileLimit();
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, size));
    return { raw, hash: sha256(raw) };
  } finally {
    closeSync(fd);
  }
}

function parseEntries(raw: string, unique: boolean): Entry[] {
  const entries: Entry[] = [];
  const ids = new Set<string>();
  for (const line of stripBom(raw).split(/\r\n|\n|\r/)) {
    const match = ENTRY.exec(line);
    if (!match) continue;
    if (ids.has(match[1])) {
      if (unique) throw new ProfileConflict();
      continue;
    }
    ids.add(match[1]);
    entries.push({ id: match[1], text: match[2] });
  }
  return entries;
}

function dropEntries(raw: string, ids: ReadonlySet<string>): string {
  const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
  const lines = stripBom(raw).match(/[^\r\n]*(?:\r\n|\n|\r|$)/g) ?? [];
  return bom + lines.filter((line) => {
    const match = ENTRY.exec(line.replace(/\r?\n$|\r$/, ''));
    return !match || !ids.has(match[1]);
  }).join('');
}

function appendEntries(raw: string, entries: readonly Entry[]): string {
  if (!entries.length) return raw;
  const eol = /\r\n|\n|\r/.exec(raw)?.[0] ?? '\n';
  const separator = stripBom(raw) && !/[\r\n]$/.test(raw) ? eol : '';
  return raw + separator + entries.map(({ id, text }) => `- [${id}] ${text}${eol}`).join('');
}

function syncDirectory(path: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(path, constants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function atomicWrite(path: string, text: string, check?: () => void, exclusive = false): void {
  const temporary = join(dirname(path), `.pending-${randomUUID()}`);
  const fd = openSync(temporary, 'wx', 0o600);
  let renamed = false;
  try {
    try {
      writeFileSync(fd, text, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    check?.();
    if (exclusive) linkSync(temporary, path);
    else {
      renameSync(temporary, path);
      renamed = true;
    }
    syncDirectory(dirname(path));
  } finally {
    if (!renamed) unlinkSync(temporary);
  }
}

function seed(path: string, raw: string): void {
  try {
    lstatSync(path);
    return;
  } catch (error) {
    if (!missing(error)) throw error;
  }
  try {
    atomicWrite(path, raw, undefined, true);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

export class ProfileStore {
  readonly root: string;
  readonly path: string;
  readonly db: DatabaseSync;
  readonly #lock?: DatabaseSync;
  readonly #moods: ReadonlySet<string>;
  readonly #defaultMood: string;

  constructor(options: {
    dataDir?: string; instance?: InstanceStore; characterId: string; seedDiary: string; moods: ReadonlySet<string>; defaultMood: string;
  }) {
    if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(options.characterId) || !options.moods.has(options.defaultMood)) {
      throw new Error('Invalid character profile');
    }
    this.root = options.instance?.root ?? resolve(options.dataDir ?? join(homedir(), '.gemini-chan-companion'));
    privateDirectory(this.root, true);
    const privatePath = join(this.root, 'private');
    privateDirectory(privatePath);
    if (!options.instance) this.#lock = acquireWriter(join(privatePath, 'writer.sqlite'));
    this.path = join(this.root, 'profiles', options.characterId);
    this.#moods = options.moods;
    this.#defaultMood = options.defaultMood;
    try {
      for (const path of [dirname(this.path), this.path, join(this.path, 'diary'), join(this.path, 'backups')]) {
        privateDirectory(path);
      }
      const db = openProfileDb(join(this.path, 'sessions.sqlite'));
      try {
        const pending = db.prepare("SELECT files FROM effects WHERE status = 'pending'").all();
        const inRecovery = new Set(pending.flatMap((row) => (JSON.parse(String(row.files)) as FileChange[])
          .map((change) => change.file)));
        seed(join(this.path, 'USER.md'), '# Owner profile\n');
        if (!inRecovery.has('DIARY.md')) seed(join(this.path, 'DIARY.md'), options.seedDiary);
        if (!inRecovery.has('MEMORY.md')) seed(join(this.path, 'MEMORY.md'), '# Long-term memory\n');
        if (!inRecovery.has('VOICE.md')) seed(join(this.path, 'VOICE.md'), '# Voice & style notes\n');
        if (!inRecovery.has('mood.json')) {
          seed(join(this.path, 'mood.json'), JSON.stringify({ mood: options.defaultMood, updatedAt: null }) + '\n');
        }
      } catch (error) {
        db.close();
        throw error;
      }
      this.db = db;
    } catch (error) {
      this.#lock?.close();
      throw error;
    }
  }

  close(): void {
    try { this.db.close(); } finally { this.#lock?.close(); }
  }

  #location(file: ProfileFile): { path: string; limit: number } {
    if (Object.hasOwn(LIMIT, file)) return { path: join(this.path, file), limit: LIMIT[file as keyof typeof LIMIT] };
    if (!/^diary\/\d{4}-\d{2}-\d{2}\.md$/.test(file)) throw new Error('Invalid profile file');
    privateDirectory(join(this.path, 'diary'));
    return { path: join(this.path, file), limit: 512 * 1024 };
  }

  #read(file: ProfileFile): FileSnapshot {
    const { path, limit } = this.#location(file);
    return readBounded(path, limit);
  }

  readEdit(file: EditableFile): { text: string; version: string | null } {
    if (!EDITABLE_FILES.includes(file)) throw new Error('Invalid profile file');
    const current = this.#read(file);
    return { text: stripBom(current.raw ?? ''), version: current.hash };
  }

  saveEdit(file: EditableFile, version: string | null, text: string): void {
    if (!EDITABLE_FILES.includes(file)) throw new Error('Invalid profile file');
    const before = this.#read(file);
    if (before.hash !== version || this.db.prepare("SELECT 1 FROM effects WHERE status='pending' LIMIT 1").get()) {
      throw new ProfileConflict();
    }
    const original = before.raw ?? '';
    const eol = /\r\n|\r|\n/.exec(original)?.[0] ?? '\n';
    const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
    const content = stripBom(text);
    // Textareas normalize newlines. Preserve mixed original bytes on an unchanged save.
    if (before.raw !== null && content.replace(/\r\n?|\n/g, '\n') === stripBom(original).replace(/\r\n?|\n/g, '\n')) return;
    const raw = bom + content.replace(/\r\n?|\n/g, eol);
    if (Buffer.byteLength(raw) > LIMIT[file]) throw new ProfileLimit();
    if (file !== 'USER.md') parseEntries(raw, true);
    this.apply([{ file, before, after: { raw, hash: sha256(raw) }, backupSlot: this.#nextBackupSlot(file) }], false);
  }

  snapshot(): ProfileSnapshot {
    const files = {
      'DIARY.md': this.#read('DIARY.md'),
      'MEMORY.md': this.#read('MEMORY.md'),
      'VOICE.md': this.#read('VOICE.md'),
      'mood.json': this.#read('mood.json'),
    };
    const rawMood = files['mood.json'].raw;
    const value: unknown = rawMood === null ? { mood: this.#defaultMood, updatedAt: null } : JSON.parse(stripBom(rawMood));
    if (!record(value) || Object.keys(value).length !== 2 || typeof value.mood !== 'string' || !this.#moods.has(value.mood)
      || (value.updatedAt !== null && (typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt))))) {
      throw new Error('Invalid mood.json');
    }
    return {
      user: stripBom(this.#read('USER.md').raw ?? ''),
      diary: parseEntries(files['DIARY.md'].raw ?? '', false),
      memory: parseEntries(files['MEMORY.md'].raw ?? '', false),
      voice: parseEntries(files['VOICE.md'].raw ?? '', false),
      mood: value.mood,
      files,
    };
  }

  plan(action: Action, snapshot: ProfileSnapshot, index: number, turnId: string, now: Date): FileChange[] {
    const change = (file: ProfileFile, before: FileSnapshot, raw: string): FileChange => {
      if (Buffer.byteLength(raw) > this.#location(file).limit) throw new ProfileLimit();
      return { file, before, after: { raw, hash: sha256(raw) }, backupSlot: this.#nextBackupSlot(file) };
    };
    if (action.type === 'update_mood') {
      const before = snapshot.files['mood.json'];
      return [change('mood.json', before, JSON.stringify({ mood: action.mood, updatedAt: now.toISOString() }) + '\n')];
    }
    if (action.type !== 'diary_mutate') return [];
    const files: Record<Target, 'DIARY.md' | 'MEMORY.md' | 'VOICE.md'> = { diary: 'DIARY.md', memory: 'MEMORY.md', voice: 'VOICE.md' };
    const file = files[action.target];
    const before = snapshot.files[file];
    const raw = before.raw ?? '';
    const entries = parseEntries(raw, true);
    if (!action.remove.every((id) => entries.some((entry) => entry.id === id))) throw new ProfileConflict();
    const remove = new Set(action.remove);
    const added = action.add.map((text, offset) => ({ id: sha256(JSON.stringify([turnId, index, offset])).slice(0, 24), text }));
    if (added.some((item) => entries.some((entry) => entry.id === item.id))) throw new ProfileConflict();
    const remaining = [...entries.filter(({ id }) => !remove.has(id)), ...added];
    const archive = action.target === 'diary' ? remaining.slice(0, Math.max(0, remaining.length - DIARY_WINDOW)) : [];
    const archived = new Set(archive.map(({ id }) => id));
    for (const id of archived) remove.add(id);
    const updated = appendEntries(dropEntries(raw, remove), added.filter(({ id }) => !archived.has(id)));
    const changes = [change(file, before, updated)];
    if (archive.length) {
      const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
      const archiveFile = `diary/${date}.md` as const;
      const previous = this.#read(archiveFile);
      const content = previous.raw ?? '# Diary archive\n';
      const previousIds = new Set(parseEntries(content, true).map(({ id }) => id));
      if (archive.some(({ id }) => previousIds.has(id))) throw new ProfileConflict();
      changes.push(change(archiveFile, previous, appendEntries(content, archive)));
    }
    return changes;
  }

  #backupPath(file: ProfileFile, slot: number): string {
    const directory = join(this.path, 'backups');
    privateDirectory(directory);
    return join(directory, `${file.replace('/', '-')}.${slot}.bak`);
  }

  #nextBackupSlot(file: ProfileFile): number {
    let oldestSlot = 0;
    let oldestTime: bigint | undefined;
    for (let slot = 0; slot < 5; slot++) {
      try {
        const info = lstatSync(this.#backupPath(file, slot), { bigint: true });
        if (!info.isFile()) throw new ProfileConflict();
        if (oldestTime === undefined || info.mtimeNs < oldestTime) {
          oldestSlot = slot;
          oldestTime = info.mtimeNs;
        }
      } catch (error) {
        if (missing(error)) return slot;
        throw error;
      }
    }
    return oldestSlot;
  }

  apply(changes: readonly FileChange[], recovering: boolean, written?: (file: ProfileFile) => void): void {
    const current = (change: FileChange): string | null => {
      try {
        return this.#read(change.file).hash;
      } catch (error) {
        if (error instanceof ProfileLimit || error instanceof TypeError || (error as NodeJS.ErrnoException).code === 'ELOOP') {
          throw new ProfileConflict();
        }
        throw error;
      }
    };
    // Check the whole batch before resuming any writes, then check again at each rename.
    for (const change of changes) {
      const hash = current(change);
      if (hash !== change.before.hash && (!recovering || hash !== change.after.hash)) throw new ProfileConflict();
    }
    for (const change of changes) {
      const hash = current(change);
      if (hash === change.after.hash) continue;
      if (hash !== change.before.hash) throw new ProfileConflict();
      const { path } = this.#location(change.file);
      if (change.before.raw !== null) {
        atomicWrite(this.#backupPath(change.file, change.backupSlot), change.before.raw);
      }
      atomicWrite(path, change.after.raw, () => {
        if (current(change) !== change.before.hash) throw new ProfileConflict();
      });
      written?.(change.file);
    }
  }
}
