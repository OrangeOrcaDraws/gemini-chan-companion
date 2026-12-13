import type { DatabaseSync } from 'node:sqlite';

export const PERIODS = ['Morning', 'Midday', 'Afternoon', 'Evening', 'Late Night'] as const;
export type Period = typeof PERIODS[number];
export interface Activity { topic: string; text: string }
export type ScheduleSeeds = Readonly<Record<Period, readonly Activity[]>>;
export interface DailySchedule { date: string; period: Period; activities: Record<Period, Activity> }

export function localTime(now: Date, timezone: string): { date: string; hour: number; period: Period } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, calendar: 'gregory', numberingSystem: 'latn',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)!.value;
  const hour = Number(part('hour'));
  const period = hour < 6 || hour >= 23 ? 'Late Night' : hour < 11 ? 'Morning'
    : hour < 14 ? 'Midday' : hour < 18 ? 'Afternoon' : 'Evening';
  return { date: `${part('year')}-${part('month')}-${part('day')}`, hour, period };
}

export function dailySchedule(db: DatabaseSync, seeds: ScheduleSeeds, now: Date, timezone: string): DailySchedule {
  const { date, period } = localTime(now, timezone);
  const saved = db.prepare('SELECT activities FROM daily_schedules WHERE local_date=?').get(date);
  if (saved) return { date, period, activities: JSON.parse(String(saved.activities)) as DailySchedule['activities'] };

  // Use the local calendar day as the index so restarts, gaps and DST don't change the rotation.
  const day = Date.parse(date) / 86_400_000;
  const previous = new Set(db.prepare(`SELECT activities FROM daily_schedules
    WHERE local_date >= date(?, '-3 days') AND local_date < ?`).all(date, date)
    .flatMap((row) => Object.values(JSON.parse(String(row.activities)) as DailySchedule['activities'])
      .map(({ text }) => text)));
  const activities = {} as DailySchedule['activities'];
  PERIODS.forEach((slot, index) => {
    const pool = seeds[slot];
    const position = day + index * 3;
    const start = ((position % pool.length) + pool.length) % pool.length;
    activities[slot] = [...pool.slice(start), ...pool.slice(0, start)].find(({ text }) => !previous.has(text)) ?? pool[start];
  });
  db.prepare('INSERT INTO daily_schedules VALUES (?, ?)').run(date, JSON.stringify(activities));
  return { date, period, activities };
}
