export const open = '<companion-actions>';
export const close = '</companion-actions>';
export const body = 'Okay, I heard you.';
export const diary = { type: 'diary_mutate', target: 'diary', remove: [], add: ['Take the telescope on Thursday.'] };
export const memory = { type: 'diary_mutate', target: 'memory', remove: [], add: ['Prefers jasmine tea.'] };
export const sticker = { type: 'send_sticker', assetId: '05_eureka_sparkle' };
export const mood = { type: 'update_mood', mood: 'bright' };
export const reclaim = { type: 'proactive_reclaim' };

export function block(actions, visible = body) {
  return rawBlock(JSON.stringify({ v: 1, actions }), visible);
}
function rawBlock(line, visible = body) {
  return [visible, open, line, close].filter(Boolean).join('\n');
}

export const validBlock = block([diary]);
export const malformed = [
  ['missing closing line', validBlock.slice(0, -(close.length + 1))],
  ['cut opening marker', body + '\n<companion-act'],
  ['cut closing marker', validBlock.slice(0, -4)],
  ['truncated JSON', rawBlock('{"v":1,"actions":[{"type":')],
  ['two blocks', validBlock + '\n' + block([mood], '')],
  ['nested markers', [body, open, open, close, close].join('\n')],
  ['damaged opening marker', validBlock.replace(open, '< companion-action>')],
  ['inline opening marker', validBlock.replace('\n' + open, ' ' + open)],
  ['indented marker', validBlock.replace(open, ' ' + open)],
  ['text after closing line', validBlock + '\nThanks!'],
  ['code-fence example', body + '\n' + '```txt\n' + block([mood], '') + '\n```'],
  ['unterminated code fence', body + '\n~~~json\n' + block([mood], '')],
  ['multiline JSON', rawBlock('{"v":1,\n"actions":[]}')],
  ['wrong version', rawBlock('{"v":2,"actions":[{"type":"update_mood","mood":"bright"}]}')],
  ['duplicate JSON key', rawBlock('{"v":2,"v":1,"actions":[{"type":"update_mood","mood":"bright"}]}')],
  ['duplicate escaped JSON key', rawBlock(String.raw`{"v":1,"actions":[{"type":"update_mood","mood":"calm","m\u006fod":"bright"}]}`)],
  ['extra envelope field', rawBlock('{"v":1,"actions":[],"priority":1}')],
  ['no actions', block([])],
  ['too many actions', block([diary, memory, sticker, mood, reclaim])],
  ['duplicate diary target', block([diary, diary])],
  ['duplicate sticker', block([sticker, sticker])],
  ['unknown action', block([{ type: 'erase_all' }])],
  ['unknown target', block([{ ...diary, target: '../USER.md' }])],
  ['extra action field', block([{ ...mood, path: 'USER.md' }])],
  ['unknown mood in otherwise valid group', block([diary, { ...mood, mood: 'unlisted' }])],
  ['unknown asset', block([{ ...sticker, assetId: 'anything.webp' }])],
  ['unknown remove ID', block([{ ...diary, remove: ['not-on-screen'] }])],
  ['duplicate IDs', block([{ ...diary, remove: ['entry-1', 'entry-1'] }])],
  ['too many items', block([{ ...diary, add: Array.from({ length: 9 }, (_, i) => `item ${i}`) }])],
  ['entry over 300 characters', block([{ ...diary, add: ['x'.repeat(301)] }])],
  ['multiline entry', block([{ ...diary, add: ['line one\nline two'] }])],
  ['escaped nested marker', rawBlock(String.raw`{"v":1,"actions":[{"type":"diary_mutate","target":"diary","remove":[],"add":["\u003ccompanion-actions\u003e"]}]}`)],
  ['payload over 4 KiB', block([{ ...diary, add: ['🌙'.repeat(300), '🌕'.repeat(300), '☀️'.repeat(150), '✨'.repeat(300)] }])],
  ['reclaim in ordinary turn', block([reclaim])],
  ['reclaim alongside other action', block([mood, reclaim])],
];
