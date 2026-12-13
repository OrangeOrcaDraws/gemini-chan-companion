import type { Finish } from '../backends/types.js';
import { record, stripBom } from './text.js';

export type Target = 'diary' | 'memory' | 'voice';
export type Action =
  | { type: 'diary_mutate'; target: Target; remove: string[]; add: string[] }
  | { type: 'send_sticker'; assetId: string }
  | { type: 'update_mood'; mood: string }
  | { type: 'proactive_reclaim' }
  | { type: 'schedule_reminder'; at: string; text: string }
  | { type: 'cancel_reminder'; id: string };

export interface ActionContext {
  entries: Record<'diary' | 'memory', ReadonlySet<string>> & { voice?: ReadonlySet<string> };
  assets: ReadonlySet<string>;
  moods: ReadonlySet<string>;
  reminders?: ReadonlySet<string>;
  proactive?: boolean;
}

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const EMPTY_SET: ReadonlySet<string> = new Set();

const OPEN = '<companion-actions>';
const CLOSE = '</companion-actions>';
const MARKER = /<[ \t]*\/?[ \t]*companion-(?:actions?|actio|acti|act|ac|a)?(?=[ \t\r\n>]|$)[ \t]*>?/gi;
const PARTIAL_MARKER = /<\/?(?:comp|compa|compan|compani|companio|companion|companion-|companion-a|companion-ac|companion-act|companion-acti|companion-actio|companion-action)$/i;

export function escapeActionMarkers(text: string): string {
  return text.replace(MARKER, (marker) => '&lt;' + marker.slice(1))
    .replace(PARTIAL_MARKER, (marker) => '&lt;' + marker.slice(1));
}

function exactKeys(object: Record<string, unknown>, ...keys: string[]): boolean {
  return Object.keys(object).length === keys.length && keys.every((key) => Object.hasOwn(object, key));
}

// JSON.parse accepts duplicate keys. Check decoded member names after it has verified the syntax.
function uniqueJsonKeys(line: string): boolean {
  const objects: Set<string>[] = [];
  for (const token of line.matchAll(/"(?:\\.|[^"\\])*"(\s*:)?|[{}]/gu)) {
    if (token[0] === '{') objects.push(new Set());
    else if (token[0] === '}') objects.pop();
    else if (token[1]) {
      const key: string = JSON.parse(token[0].slice(0, -token[1].length));
      const keys = objects.at(-1)!;
      if (keys.has(key)) return false;
      keys.add(key);
    }
  }
  return true;
}

function checkedAction(value: unknown, ctx: ActionContext): Action | undefined {
  if (!record(value)) return;
  switch (value.type) {
    case 'diary_mutate': {
      const { target, remove, add } = value;
      if (!exactKeys(value, 'type', 'target', 'remove', 'add') || (target !== 'diary' && target !== 'memory' && target !== 'voice')
        || !Array.isArray(remove) || !Array.isArray(add) || remove.length + add.length < 1
        || remove.length + add.length > 8 || new Set(remove).size !== remove.length
        || !remove.every((id): id is string => typeof id === 'string' && (ctx.entries[target] ?? EMPTY_SET).has(id))
        || !add.every((item): item is string => typeof item === 'string' && item.trim().length > 0
          && [...item].length <= 300 && !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(item)
          && escapeActionMarkers(item) === item)
        || new Set(add.map((item) => item.trim())).size !== add.length) return;
      return { type: value.type, target, remove, add: add.map((item) => item.trim()) };
    }
    case 'send_sticker':
      if (exactKeys(value, 'type', 'assetId') && typeof value.assetId === 'string' && ctx.assets.has(value.assetId)) {
        return { type: value.type, assetId: value.assetId };
      }
      return;
    case 'update_mood':
      if (exactKeys(value, 'type', 'mood') && typeof value.mood === 'string' && ctx.moods.has(value.mood)) {
        return { type: value.type, mood: value.mood };
      }
      return;
    case 'proactive_reclaim':
      if (exactKeys(value, 'type') && ctx.proactive) return { type: value.type };
      return;
    case 'schedule_reminder': {
      const { at, text } = value;
      if (!exactKeys(value, 'type', 'at', 'text') || typeof at !== 'string' || typeof text !== 'string'
        || !ISO_TIMESTAMP.test(at) || !Number.isFinite(Date.parse(at))) return;
      const trimmed = text.trim();
      if (!trimmed || [...trimmed].length > 240 || /[\p{Cc}\p{Cs}\u2028\u2029]/u.test(text)
        || escapeActionMarkers(text) !== text) return;
      return { type: 'schedule_reminder', at, text: trimmed };
    }
    case 'cancel_reminder': {
      const { id } = value;
      if (!exactKeys(value, 'type', 'id') || typeof id !== 'string' || !ctx.reminders?.has(id)) return;
      return { type: 'cancel_reminder', id };
    }
  }
}

function inCodeFence(text: string): boolean {
  let fence: string | undefined;
  for (const line of text.split('\n')) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!match) continue;
    if (!fence) fence = match[1];
    else if (match[1][0] === fence[0] && match[1].length >= fence.length && !match[2].trim()) fence = undefined;
  }
  return Boolean(fence);
}

export function parseActions(input: string, finish: Finish, ctx: ActionContext): {
  visible: string; actions: Action[]; invalid: boolean;
} {
  if (finish === 'error' || finish === 'cancelled') return { visible: '', actions: [], invalid: false };
  const text = stripBom(input).replace(/\r\n/g, '\n');
  const start = text.search(MARKER);
  const partial = text.trimEnd().search(PARTIAL_MARKER);
  const boundary = start < 0 ? partial : partial < 0 ? start : Math.min(start, partial);
  if (boundary < 0) return { visible: text.trim(), actions: [], invalid: false };

  const before = text.slice(0, boundary);
  const visible = before.trim();
  const invalid = { visible, actions: [], invalid: true };
  if (finish !== 'complete' || (boundary && !before.endsWith('\n')) || inCodeFence(before)) return invalid;
  const lines = text.slice(boundary).replace(/\n$/, '').split('\n');
  if (lines.length !== 3 || lines[0] !== OPEN || lines[2] !== CLOSE
    || Buffer.byteLength(lines[1]) > 4096 || escapeActionMarkers(lines[1]) !== lines[1]) return invalid;
  try {
    const json: unknown = JSON.parse(lines[1]);
    if (!record(json) || !exactKeys(json, 'v', 'actions') || json.v !== 1 || !Array.isArray(json.actions)
      || json.actions.length < 1 || json.actions.length > 4 || !uniqueJsonKeys(lines[1])) return invalid;
    const actions: Action[] = [];
    const seen = new Set<string>();
    for (const raw of json.actions) {
      const action = checkedAction(raw, ctx);
      if (!action || (action.type === 'proactive_reclaim' && json.actions.length !== 1)) return invalid;
      const key = action.type === 'diary_mutate' ? action.target : action.type;
      if (seen.has(key)) return invalid;
      seen.add(key);
      actions.push(action);
    }
    return { visible: seen.has('proactive_reclaim') ? '' : visible, actions, invalid: false };
  } catch {
    return invalid;
  }
}
