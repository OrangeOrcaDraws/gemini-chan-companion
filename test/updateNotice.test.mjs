import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { notifyUpdate } from '../dist/setup/updateNotice.js';

test('release notices wait for daytime and a paired owner, avoid duplicates and use a fixed public URL', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let owner;
  const deliveries = [];
  const run = (hour, version = '0.1.2', connected = true) => notifyUpdate({ db, owner: () => owner }, version, {
    async sendText(route, text, allowed) {
      deliveries.push([route.generation, text, allowed()]);
      throw new Error('ambiguous delivery');
    },
  }, (route) => connected && route.generation === owner.generation, Date.UTC(2026, 11, 13, hour), 'UTC');
  await run(12);
  owner = { generation: 7 };
  await run(7);
  await run(23);
  await run(9, '0.1.2', false);
  await run(9, '0.1.2\nhttps://example.com');
  assert.equal(deliveries.length, 0);
  await Promise.all([run(8), run(8)]);
  await run(12);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0][2], true);
  assert.ok(deliveries[0][1].endsWith('https://github.com/OrangeOrcaDraws/gemini-chan-companion/releases/tag/v0.1.2'));
  assert.doesNotMatch(deliveries[0][1], /ticket|localhost|127\.0\.0\.1/);
  await run(15, '0.1.3');
  owner = { generation: 8 };
  await run(16, '0.1.3');
  assert.deepEqual(deliveries.map(d => d[0]), [7, 7, 8]);
});
