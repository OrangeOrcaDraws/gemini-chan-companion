import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import type { BotIdentity, DirectEvent, DirectRoute, OwnerRoute } from '../platforms/types.js';
import { sameRoute, validUserId } from '../platforms/types.js';
import { transaction } from '../state/db.js';
import type { InstanceStore } from '../state/instanceStore.js';

const TTL = 10 * 60_000;
const SENDER_DELAY = 1000;

interface PairingRow {
  platform: BotIdentity['platform'];
  bot_id: string;
  digest: Uint8Array;
  issued_at: number;
  expires_at: number;
  attempts: number;
  sender_windows: string;
  seen: string;
}

export function pairingPin(event: DirectEvent): string | undefined {
  if (event.hasMedia || event.media?.length) return;
  if (/^\d{6}$/.test(event.text)) return event.text;
  if (event.platform === 'telegram') return /^\/start(?:@[A-Za-z0-9_]+)?\s+(\d{6})$/.exec(event.text)?.[1];
}

export class Pairing {
  #display?: { pin: string; expiresAt: number };

  constructor(readonly store: InstanceStore, readonly key: Buffer, readonly now = Date.now) {}

  #digest(pin: string, bot: { platform: string; botId: string }): Buffer {
    return createHmac('sha256', this.key).update(`${bot.platform}:${bot.botId}:${pin}`).digest();
  }

  #selected(bot: { platform: string; botId: string }): boolean {
    const current = this.store.settings().bot;
    return current?.platform === bot.platform && current.botId === bot.botId;
  }

  issue(bot: BotIdentity): { pin: string; expiresAt: number } {
    const now = this.now();
    return transaction(this.store.db, () => {
      if (this.store.owner() || !this.#selected(bot)) throw new Error('Pairing is unavailable');
      const previous = this.store.db.prepare('SELECT digest FROM pairing WHERE singleton=1').get()?.digest;
      let pin: string;
      let digest: Buffer;
      do {
        pin = randomInt(1_000_000).toString().padStart(6, '0');
        digest = this.#digest(pin, bot);
      } while (previous instanceof Uint8Array && timingSafeEqual(previous, digest));
      this.store.db.prepare('INSERT OR REPLACE INTO pairing VALUES (1, ?, ?, ?, ?, ?, 5, ?, ?)').run(
        bot.platform, bot.botId, digest, now, now + TTL, '{}', '[]',
      );
      return this.#display = { pin, expiresAt: now + TTL };
    });
  }

  display(): { pin?: string; expiresAt?: number; remaining: number } {
    const row = this.store.db.prepare('SELECT attempts, expires_at FROM pairing WHERE singleton=1').get();
    if (!row || Number(row.expires_at) <= this.now() || !row.attempts) return { remaining: 0 };
    return {
      pin: this.#display?.pin, expiresAt: Number(row.expires_at), remaining: Number(row.attempts),
    };
  }

  #bind(route: DirectRoute, pinEvent: string | null = null, boundAt = this.now()): OwnerRoute {
    const db = this.store.db;
    const generation = Number(db.prepare('UPDATE settings SET generation=generation+1 RETURNING generation').get()?.generation);
    db.prepare('INSERT INTO owner VALUES(1, ?, ?, ?, ?, ?, ?, ?)')
      .run(route.platform, route.botId, route.senderId, route.dmId, generation, boundAt, pinEvent);
    db.exec('DELETE FROM pairing');
    return { platform: route.platform, botId: route.botId, senderId: route.senderId, dmId: route.dmId, generation };
  }

  attempt(event: DirectEvent): OwnerRoute | undefined {
    const pin = pairingPin(event);
    if (!pin || !validUserId(event.platform, event.senderId) || !validUserId(event.platform, event.dmId)) return;
    return transaction(this.store.db, () => {
      if (this.store.owner() || !this.#selected(event)) return;
      const row = this.store.db.prepare('SELECT * FROM pairing WHERE singleton=1').get() as unknown as PairingRow | undefined;
      const now = this.now();
      if (!row || row.platform !== event.platform || row.bot_id !== event.botId
        || now >= row.expires_at || !row.attempts || event.receivedAt < row.issued_at
        || (event.sentAt !== undefined && event.sentAt < (event.platform === 'telegram'
          ? Math.floor(row.issued_at / 1000) * 1000 : row.issued_at))) return;
      const windows = JSON.parse(row.sender_windows) as Record<string, number>;
      const seen = JSON.parse(row.seen) as string[];
      if (now < (windows[event.senderId] ?? 0) || seen.includes(event.eventId)) return;
      if (timingSafeEqual(this.#digest(pin, event), row.digest)) return this.#bind(event, event.eventId, event.receivedAt);
      windows[event.senderId] = now + SENDER_DELAY;
      seen.push(event.eventId);
      this.store.db.prepare('UPDATE pairing SET attempts=attempts-1, sender_windows=?, seen=? WHERE singleton=1')
        .run(JSON.stringify(windows), JSON.stringify(seen));
    });
  }

  manual(route: DirectRoute): OwnerRoute {
    return transaction(this.store.db, () => {
      if (this.store.owner() || !this.#selected(route) || !validUserId(route.platform, route.senderId)
        || !validUserId(route.platform, route.dmId)) throw new Error('Manual binding is unavailable');
      return this.#bind(route);
    });
  }

}

// Pure routing guard: the binding and its timing metadata live only in the instance DB.
export function authorizeOwner(store: InstanceStore, event: DirectEvent, generation: number): OwnerRoute | undefined {
  const owner = store.owner();
  if (owner?.generation !== generation || !sameRoute(owner, event)) return;
  const bind = store.db.prepare('SELECT bound_at, pin_event FROM owner WHERE singleton=1').get()!;
  if (bind.pin_event === event.eventId || event.receivedAt < Number(bind.bound_at)) return;
  if (event.sentAt !== undefined) {
    const boundAt = Number(bind.bound_at);
    const threshold = event.platform === 'telegram' ? Math.floor(boundAt / 1000) * 1000 : boundAt;
    if (event.sentAt < threshold || (event.sentAt === threshold && pairingPin(event))) return;
  }
  return owner;
}
