import { randomUUID } from 'node:crypto';
import { missingPlanModel } from '../backends/antigravityAcp.js';
import type { LLMBackend } from '../backends/types.js';
import type { ProfileStore } from '../state/profileStore.js';
import { escapeActionMarkers, parseActions } from './actionParser.js';
import type { Character } from './promptAssembler.js';

const BATCH_SIZE = 30;
const DREAM_MIN_TURNS = 6;
const DREAM_INTERVAL_MS = 20 * 3_600_000;

export interface DreamResult {
  ran: boolean;
  reason?: string;
  mutatedTargets: string[];
  added: number;
  removed: number;
}

export function shouldDream(
  profile: ProfileStore,
  generation: number,
  now: Date,
  timezone: string,
): boolean {
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', hour12: false }).format(now)) % 24;
  if (hour < 2 || hour >= 6) return false;
  const state = profile.db.prepare('SELECT last_dream_at, last_turn_seq FROM dream_state WHERE singleton=1').get() as
    | { last_dream_at: string | null; last_turn_seq: number }
    | undefined;
  if (state?.last_dream_at && now.getTime() - Date.parse(state.last_dream_at) < DREAM_INTERVAL_MS) return false;
  const lastSeq = state?.last_turn_seq ?? 0;
  const row = profile.db.prepare(
    "SELECT COUNT(*) AS count FROM turns WHERE status='done' AND binding_generation=? AND seq > ?",
  ).get(generation, lastSeq) as { count: number } | undefined;
  return (row?.count ?? 0) >= (state && !state.last_dream_at ? 1 : DREAM_MIN_TURNS);
}

interface DreamOptions {
  generation: number;
  now?: Date;
  timezone?: string;
  sanitize?: (text: string) => string;
  signal?: AbortSignal;
  force?: boolean;
}

const skipped = (reason: string): DreamResult => ({ ran: false, reason, mutatedTargets: [], added: 0, removed: 0 });

export async function runDream(
  profile: ProfileStore, character: Character, backend: LLMBackend, options: DreamOptions,
): Promise<DreamResult> {
  const total: DreamResult = { ran: true, mutatedTargets: [], added: 0, removed: 0 };
  let more = false;
  do {
    const batch = await consolidateBatch(profile, character, backend, { ...options, force: options.force || more });
    if (!batch.ran) return { ...total, ran: false, reason: batch.reason };
    total.added += batch.added;
    total.removed += batch.removed;
    total.mutatedTargets = [...new Set([...total.mutatedTargets, ...batch.mutatedTargets])];
    more = Boolean(batch.more);
  } while (more);
  return total;
}

async function consolidateBatch(
  profile: ProfileStore, character: Character, backend: LLMBackend, options: DreamOptions,
): Promise<DreamResult & { more?: boolean }> {
  const now = options.now ?? new Date();
  const timezone = options.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const sanitize = options.sanitize ?? ((text: string) => text);

  const state = profile.db.prepare('SELECT last_dream_at, last_turn_seq FROM dream_state WHERE singleton=1').get() as
    | { last_dream_at: string | null; last_turn_seq: number }
    | undefined;
  const lastSeq = state?.last_turn_seq ?? 0;
  const rows = profile.db.prepare(
    `SELECT seq, user_text AS user, assistant_text AS assistant, created_at AS at FROM turns
     WHERE status='done' AND binding_generation=? AND seq > ? ORDER BY seq ASC LIMIT ?`,
  ).all(options.generation, lastSeq, BATCH_SIZE + 1) as { seq: number; user: string; assistant: string; at: string }[];
  const more = rows.length > BATCH_SIZE;
  if (more) rows.pop();
  const turns = rows.filter(({ assistant }) => !missingPlanModel(assistant));

  const snapshot = profile.snapshot();
  if (!options.force && rows.length < DREAM_MIN_TURNS && !(state && !state.last_dream_at && rows.length)) {
    return skipped('not-enough-turns');
  }
  const maxSeq = rows.at(-1)?.seq ?? lastSeq;

  const diary = snapshot.diary.slice(-32).map(({ id, text }) => ({ id, text: escapeActionMarkers(sanitize(text)) }));
  const memory = snapshot.memory.slice(-64).map(({ id, text }) => ({ id, text: escapeActionMarkers(sanitize(text)) }));
  const voice = snapshot.voice.slice(-32).map(({ id, text }) => ({ id, text: escapeActionMarkers(sanitize(text)) }));
  const recent = turns.map(({ user, assistant, at }) => ({
    at,
    user: escapeActionMarkers(sanitize(user)).slice(0, 400),
    assistant: escapeActionMarkers(sanitize(assistant)).slice(0, 400),
  }));

  const prefix = [
    'You are performing offline background memory consolidation ("Dreaming") for Gemini-chan Companion.',
    'Do NOT alter core persona/SOUL. Only consolidate DIARY, MEMORY, and VOICE notes.',
    'Goals:',
    '1. Merge duplicate or redundant notes and resolve contradictions (keep the newest fact).',
    '2. Convert relative dates ("tomorrow", "yesterday", "next week") into concrete calendar dates based on current time.',
    '3. Prune obsolete one-off chatter from memory/diary while keeping durable owner facts and emotional continuity.',
    '4. Distill any user feedback about speaking style, pacing, or phrasing into "voice" notes.',
    '5. Never store passwords, API keys, tokens, OTP codes, or medical/psychiatric diagnoses.',
    'Output ONLY a valid 3-line <companion-actions> block (v:1) with diary_mutate actions for target "memory", "diary", and/or "voice", OR reply with the single word NO_CHANGES if nothing needs updating.',
  ].join('\n');

  const latest = JSON.stringify({
    time: now.toISOString(),
    timezone,
    memory,
    diary,
    voice,
    recentTurns: recent,
  });

  const turnId = `dream-${randomUUID()}`;
  const generated = await backend.generate({
    prefix,
    history: [],
    latest,
    turnId,
    sessionId: randomUUID(),
    signal: options.signal,
  });

  const ctx = {
    entries: {
      diary: new Set(diary.map(({ id }) => id)),
      memory: new Set(memory.map(({ id }) => id)),
      voice: new Set(voice.map(({ id }) => id)),
    },
    assets: new Set<string>(),
    moods: character.moods,
  };

  const parsed = parseActions(generated.text, generated.finish, ctx);
  const mutations = parsed.actions.filter((action) => action.type === 'diary_mutate');
  const containsSecret = mutations.some((action) => action.add.some((item) => item !== sanitize(item)));

  if (options.signal?.aborted || generated.finish !== 'complete' || containsSecret || parsed.invalid
    || parsed.actions.length !== mutations.length || (!mutations.length && generated.text.trim() !== 'NO_CHANGES')) {
    return skipped('incomplete');
  }
  const mutatedTargets: string[] = [];
  let added = 0;
  let removed = 0;
  if (mutations.length) {
    const changes = mutations.flatMap((action, index) => profile.plan(action, snapshot, index, turnId, now));
    const hasSecretInFile = changes.some(({ before, after }) =>
      [before.raw, after.raw].some((raw) => raw !== null && sanitize(raw) !== raw));
    if (hasSecretInFile) return skipped('sensitive-content');
    if (changes.length) {
      profile.apply(changes, false);
      for (const action of mutations) {
        mutatedTargets.push(action.target);
        added += action.add.length;
        removed += action.remove.length;
      }
    }
  }

  profile.db.prepare(`INSERT INTO dream_state (singleton, last_dream_at, last_turn_seq)
    VALUES (1, ?, ?)
    ON CONFLICT(singleton) DO UPDATE SET last_dream_at=excluded.last_dream_at, last_turn_seq=excluded.last_turn_seq`)
    .run(more ? null : now.toISOString(), maxSeq);

  return { ran: true, mutatedTargets, added, removed, more };
}
