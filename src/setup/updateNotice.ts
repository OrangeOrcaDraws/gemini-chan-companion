import type { OwnerRoute, PlatformAdapter } from '../platforms/types.js';
import { localTime } from '../proactive/schedule.js';
import type { InstanceStore } from '../state/instanceStore.js';

// Only public release links go into DMs. Never send a setup ticket or accept install commands from chat.
export async function notifyUpdate(instance: InstanceStore, version: string, adapter: PlatformAdapter,
  canDispatch: (owner: OwnerRoute) => boolean, now: number, timezone: string): Promise<void> {
  const owner = instance.owner();
  if (!owner || !canDispatch(owner) || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version)) return;
  const { hour } = localTime(new Date(now), timezone);
  if (hour < 8 || hour >= 23) return;

  // Claim before sending. A lost receipt must not result in duplicate alerts after a restart.
  instance.db.exec(`CREATE TABLE IF NOT EXISTS update_notices (
    generation INTEGER NOT NULL, version TEXT NOT NULL, PRIMARY KEY (generation, version)
  )`);
  const claimed = instance.db.prepare('INSERT OR IGNORE INTO update_notices(generation, version) VALUES (?, ?)')
    .run(owner.generation, version);
  if (!claimed.changes) return;
  const text = `Gemini-chan Companion v${version} is available. You can keep chatting or update from Software updates on your computer.\nhttps://github.com/OrangeOrcaDraws/gemini-chan-companion/releases/tag/v${version}`;
  await adapter.sendText(owner, text, () => canDispatch(owner)).catch(() => undefined);
}
