import assert from 'node:assert/strict';
import { test } from 'node:test';
import { escapeActionMarkers, parseActions } from '../dist/core/actionParser.js';
import { block, body, diary, malformed, memory, mood, reclaim, sticker, validBlock } from './fixtures/actions.mjs';

const context = { entries: { diary: new Set(['entry-1']), memory: new Set(['memory-1']) },
  assets: new Set(['05_eureka_sparkle']), moods: new Set(['bright']) };

for (const action of [diary, sticker, mood, reclaim]) {
  test(`accepts legal ${action.type}`, () => {
    const proactive = action === reclaim;
    const parsed = parseActions(block([action]).replaceAll('\n', '\r\n') + '\r\n', 'complete', { ...context, proactive });
    assert.deepEqual(parsed, { actions: [action], visible: proactive ? '' : body, invalid: false });
  });
}

test('accepts four distinct action slots, including removal from a current target', () => {
  const changes = [{ ...diary, remove: ['entry-1'] }, { ...memory, remove: ['memory-1'] }, mood, sticker];
  assert.deepEqual(parseActions(block(changes), 'complete', context).actions, changes);
});

for (const [name, message] of malformed) {
  test(`rejects ${name} and keeps safe visible text`, () => {
    const parsed = parseActions(message, 'complete', context);
    assert.equal(parsed.invalid, true);
    assert.ok(parsed.visible.startsWith(body));
    assert.equal(parsed.visible.includes('companion-act'), false);
    assert.deepEqual(parsed.actions, []);
  });
}

test('even a valid action block is ignored with an incomplete finish', () => {
  assert.deepEqual(parseActions(validBlock, 'truncated', context), { actions: [], visible: body, invalid: true });
  for (const state of ['error', 'cancelled']) {
    assert.deepEqual(parseActions(validBlock, state, context), { actions: [], visible: '', invalid: false });
  }
  assert.deepEqual(parseActions(body, 'truncated', context), { actions: [], visible: body, invalid: false });
});

test('a quoted action block is rendered as literal text and has no action', () => {
  const escaped = escapeActionMarkers(validBlock);
  assert.match(escaped, /&lt;companion-actions>/);
  assert.match(escaped, /&lt;\/companion-actions>/);
  assert.deepEqual(parseActions(escaped, 'complete', context), { actions: [], visible: escaped, invalid: false });
});
