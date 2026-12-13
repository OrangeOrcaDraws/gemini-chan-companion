import type { DatabaseSync } from 'node:sqlite';
import { transaction } from '../state/db.js';
import { parseActions } from '../core/actionParser.js';
import { dailySchedule, localTime, type ScheduleSeeds } from './schedule.js';

const HOUR = 3_600_000;
export const SLOT_MS = HOUR / 2;
const BACKOFF = 48 * HOUR;
const RECLAIM = '<companion-actions>\n{"v":1,"actions":[{"type":"proactive_reclaim"}]}\n</companion-actions>';

export interface ProactiveTemplate {
  topic: string;
  text: string;
  moods?: readonly string[];
  event?: 'paired' | 'owner_message';
}

export interface Binding { generation: number; boundAt: number }
interface State {
  last_activity: string;
  last_roll_slot: string | null;
  last_sent: string | null;
  paused_until: string | null;
  misses: number;
  unanswered: number;
  activity_event: 'paired' | 'owner_message';
}

const stamp = (ms: number) => new Date(ms).toISOString();
const elapsed = (now: number, then: string | null) => then ? now - Date.parse(then) : Infinity;
const empty = new Set<string>();

function eligible(now: number, hour: number, state: State): boolean {
  return hour >= 8 && hour < 23 && elapsed(now, state.last_activity) >= HOUR
    && elapsed(now, state.last_sent) >= 2 * HOUR && elapsed(now, state.paused_until) >= 0;
}

export function probability(hour: number, hoursSinceActivity: number, misses: number): number {
  return Math.min(100, (hour < 18 ? 12 : 20) * (hoursSinceActivity < 3 ? 0.5 : 1) + Math.min(16, misses * 2));
}

export class ProactiveScheduler {
  constructor(
    readonly db: DatabaseSync,
    readonly seeds: ScheduleSeeds,
    readonly templates: readonly ProactiveTemplate[],
    readonly timezone: string,
    readonly now = Date.now,
    readonly random = Math.random,
  ) {}

  #state(binding: Binding): State {
    this.db.prepare(`INSERT INTO proactive_state (singleton, generation, timezone, last_activity)
      VALUES (1, ?, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET generation=excluded.generation, timezone=excluded.timezone,
        last_activity=excluded.last_activity, last_roll_slot=NULL, last_sent=NULL, misses=0,
        unanswered=0, paused_until=NULL, activity_event='paired'
      WHERE generation <> excluded.generation`).run(binding.generation, this.timezone, stamp(binding.boundAt));
    return this.db.prepare('SELECT * FROM proactive_state WHERE singleton=1').get() as unknown as State;
  }

  ownerActivity(binding: Binding): void {
    this.#state(binding);
    this.db.prepare(`UPDATE proactive_state SET last_activity=?, activity_event='owner_message', misses=0,
      unanswered=0, paused_until=NULL WHERE generation=?`).run(stamp(this.now()), binding.generation);
  }

  async tick(
    binding: Binding | undefined,
    mood: () => string,
    canSend: () => boolean,
    send: (text: string, canDispatch: () => boolean) => Promise<string | undefined>,
    expectedSlot = Math.floor(this.now() / SLOT_MS),
    compose?: (info: { slot: number; topic: string; activity: string; mood: string; fallbackText: string }) => Promise<string | undefined>,
  ): Promise<'skipped' | 'missed' | 'reclaimed' | 'sent' | 'unknown'> {
    if (!binding) return 'skipped';
    const now = this.now();
    const slot = Math.floor(now / SLOT_MS);
    if (slot !== expectedSlot) return 'skipped';
    const state = this.#state(binding);
    // Epoch slots are monotonic across a repeated DST hour. Never replay missed or ambiguous sends.
    if (state.last_roll_slot !== null && Number(state.last_roll_slot) >= slot) return 'skipped';
    this.db.prepare('UPDATE proactive_state SET timezone=?, last_roll_slot=? WHERE generation=?')
      .run(this.timezone, String(slot), binding.generation);
    const schedule = dailySchedule(this.db, this.seeds, new Date(now), this.timezone);
    const time = localTime(new Date(now), this.timezone);
    if (!canSend() || !eligible(now, time.hour, state)) return 'skipped';

    if (state.paused_until) {
      this.db.prepare('UPDATE proactive_state SET unanswered=0, paused_until=NULL WHERE generation=?')
        .run(binding.generation);
    }
    const chance = probability(time.hour, elapsed(now, state.last_activity) / HOUR, state.misses);
    if (this.random() * 100 >= chance) {
      this.db.prepare('UPDATE proactive_state SET misses=misses+1 WHERE generation=?').run(binding.generation);
      return 'missed';
    }
    this.db.prepare('UPDATE proactive_state SET misses=0 WHERE generation=?').run(binding.generation);
    const currentActivity = schedule.activities[time.period];
    const topic = currentActivity.topic;
    const currentMood = mood();
    const matches = this.templates.filter((template) => template.topic === topic
      && (!template.moods || template.moods.includes(currentMood))
      && (!template.event || template.event === state.activity_event));
    const candidate = matches[Math.floor(this.random() * matches.length)];
    const { visible: templateVisible, actions, invalid } = parseActions(candidate?.text ?? RECLAIM, 'complete', {
      entries: { diary: empty, memory: empty }, assets: empty, moods: empty, proactive: true,
    });
    let visible = (!invalid && !actions.length && templateVisible) ? templateVisible : '';
    if (compose) {
      const composed = await compose({ slot, topic, activity: currentActivity.text, mood: currentMood, fallbackText: visible });
      visible = composed?.trim() ?? '';
    }
    if (!visible) return 'reclaimed';

    let cancelled = false;
    const canDispatch = () => {
      const at = this.now();
      if (Math.floor(at / SLOT_MS) !== slot || !canSend()
        || !eligible(at, localTime(new Date(at), this.timezone).hour, this.#state(binding))) cancelled = true;
      return !cancelled;
    };
    if (!canDispatch()) return 'skipped';
    // The slot is already durable. A lost acknowledgement won't cause a retry.
    this.db.prepare("INSERT INTO proactive_deliveries VALUES (?, ?, 'sending', NULL)").run(binding.generation, slot);
    let remoteId: string | undefined;
    try {
      remoteId = await send(visible, canDispatch);
    } finally {
      transaction(this.db, () => {
        this.db.prepare('UPDATE proactive_deliveries SET status=?, remote_message_id=? WHERE generation=? AND slot=?')
          .run(remoteId ? 'sent' : cancelled ? 'cancelled' : 'unknown', remoteId ?? null, binding.generation, slot);
        if (!remoteId) return;
        const sent = this.now();
        // A message arriving while the platform acknowledges the send breaks the unanswered streak.
        this.db.prepare(`UPDATE proactive_state SET last_sent=?,
          unanswered=unanswered+CASE WHEN last_activity=? THEN 1 ELSE 0 END,
          paused_until=CASE WHEN last_activity=? AND unanswered>=1 THEN ? ELSE paused_until END
          WHERE generation=?`).run(stamp(sent), state.last_activity, state.last_activity, stamp(sent + BACKOFF), binding.generation);
      });
    }
    return remoteId ? 'sent' : cancelled ? 'skipped' : 'unknown';
  }
}
