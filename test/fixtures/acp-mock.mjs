import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { block, diary, mood, sticker } from './actions.mjs';

const [trace, mode, ...args] = process.argv.slice(2);
const isolated = 'gemini-chan-companion-readonly';
assert.deepEqual(args, ['acp', '--stdio', '--sandbox', '--disable-telemetry',
  '--include-default-customizations=false', `--cli_dir_name=${isolated}`]);
assert.deepEqual(JSON.parse(readFileSync(join(homedir(), '.gemini', 'antigravity-cli', isolated, 'settings.json'), 'utf8')), {
  agentMode: '', toolPermission: 'strict',
  permissions: { deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'] },
});
assert.equal(process.env.GEMINI_API_KEY, undefined);
assert.equal(process.env.TELEGRAM_BOT_TOKEN, undefined);
assert.equal(process.env.DISCORD_BOT_TOKEN, undefined);
assert.deepEqual(readdirSync(process.cwd()), []);

let id = 'fixture-session';
let sessions = 0;
let lateSessionId;
function log(event) { appendFileSync(trace, JSON.stringify({ pid: process.pid, ...event }) + '\n'); }
function send(message) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'); }
function update(text, sessionUpdate = 'agent_message_chunk', sessionId = id) {
  return { method: 'session/update', params: { sessionId, update: { sessionUpdate, content: { type: 'text', text } } } };
}

const callbacks = new Map([
  ['unknown', { method: 'fs/read_text_file', params: {}, error: -32601 }],
  ['deny', { method: 'session/request_permission', params: { sessionId: id, options: [
    { kind: 'allow_once', optionId: 'allow' },
    { kind: 'reject_always', optionId: 'always' },
    { kind: 'reject_once', optionId: 'deny' },
  ] }, outcome: { outcome: 'selected', optionId: 'deny' } }],
  ['no-deny', { method: 'session/request_permission', params: { sessionId: id, options: [
    { kind: 'allow_once', optionId: 'allow' }, { kind: 'not_reject_once', optionId: 'imposter' },
  ] }, outcome: { outcome: 'cancelled' } }],
  ['conflicting', { method: 'session/request_permission', params: { sessionId: id, options: [
    { kind: 'allow_once', optionId: 'shared' }, { kind: 'reject_once', optionId: 'shared' },
  ] }, outcome: { outcome: 'cancelled' } }],
  ['foreign', { method: 'session/request_permission', params: { sessionId: 'other', options: [
    { kind: 'reject_once', optionId: 'deny' },
  ] }, outcome: { outcome: 'cancelled' } }],
]);
let waiting;
let requests = 0;
let modelSelected = false;
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  const message = JSON.parse(line);
  assert.equal(message.jsonrpc, '2.0');
  if (message.method === 'initialize') {
    log({ method: message.method });
    assert.equal(message.params.protocolVersion, 1);
    assert.deepEqual(message.params.clientCapabilities, {});
    send({ id: message.id, result: { protocolVersion: 1,
      agentCapabilities: { promptCapabilities: { image: mode === "visual" } },
      agentInfo: { version: mode === 'version' ? '9.9.9' : mode.startsWith('model') ? '1.5.28' : '1.5.27' } } });
  } else if (message.method === 'session/new') {
    assert.equal(message.params.cwd, process.cwd());
    assert.deepEqual(message.params.mcpServers, []);
    const models = mode.startsWith('model') ? {
      currentModelId: mode.startsWith('model-missing-plan') ? 'gemini-4-hydrogen-medium' : 'gemini-4-neon-high',
      availableModels: ['gemini-4-neon-high', 'gemini-4-hydrogen-low',
        ...(mode === 'model-fallback' ? [] : ['gemini-4-hydrogen-medium'])].map((modelId) => ({ modelId })),
    } : undefined;
    if (models) log({ method: message.method });
    if (mode === 'model-hang') continue;
    if (sessions++) id = `fixture-session-${sessions}`;
    send({ id: message.id, result: { sessionId: id, models } });
  } else if (message.method === 'session/set_model') {
    assert.equal(message.params.sessionId, id);
    log({ method: message.method, modelId: message.params.modelId });
    if (mode === 'model-legacy') send({ id: message.id, error: { code: -32601, message: 'fixture error' } });
    else {
      modelSelected = true;
      send({ id: message.id, result: {} });
    }
  } else if (message.method === 'session/prompt') {
    assert.equal(message.params.sessionId, id);
    assert.deepEqual(Object.keys(message.params.prompt[0]), ['type', 'text']);
    assert.equal(message.params.prompt[0].type, 'text');
    const prompt = message.params.prompt[0].text;
    log({ method: message.method, prompt, sessionId: id });
    if (mode === 'visual') {
      assert.deepEqual(message.params.prompt.slice(1), prompt.endsWith('photos')
        ? ['one', 'two'].map(data => ({ type: 'image', mimeType: 'image/jpeg', data: Buffer.from(data).toString('base64') }))
        : []);
      send(update('OK'));
      send({ id: message.id, result: { stopReason: 'end_turn' } });
      continue;
    }
    if (mode === 'dream') {
      send(update('NO_CHANGES'));
      send({ id: message.id, result: { stopReason: 'end_turn' } });
      continue;
    }
    if (mode.startsWith('model-missing-plan')) {
      const warning = '⚠️ failed to construct executor: plan model not specified; you must specify a valid model';
      if (mode === 'model-missing-plan-quoted') send(update('The warning was: ' + warning));
      else if (!modelSelected || mode === 'model-missing-plan-persistent') {
        send(update(warning.slice(0, 40)));
        send(update(warning.slice(40)));
      } else send(update('Recovered reply.'));
      send({ id: message.id, result: { stopReason: 'end_turn' } });
      continue;
    }
    if (prompt.endsWith('hang')) {
      send(update('partial output'));
      continue;
    }
    if (prompt.endsWith('bad frame')) {
      process.stdout.write('not json\n');
      continue;
    }
    if (prompt.endsWith('oversized frame')) {
      process.stdout.write(' '.repeat(1024 * 1024 + 1));
      continue;
    }
    if (prompt.endsWith('truncated')) {
      send(update('Partial line.'));
      send({ id: message.id, result: { stopReason: 'max_tokens' } });
      continue;
    }
    if (++requests === 1) {
      waiting = { id: message.id, received: new Set() };
      for (const [name, { method, params }] of callbacks) send({ id: name, method, params });
    } else {
      send(update('after the response', 'agent_message_chunk', lateSessionId));
      send(update('Still here.'));
      send({ id: message.id, result: { stopReason: 'end_turn' } });
    }
  } else if (message.method === 'session/cancel') {
    log({ method: message.method });
    send(update('late cancelled output'));
  } else {
    assert.ok(waiting);
    const expected = callbacks.get(message.id);
    assert.ok(expected);
    if (expected.error) assert.equal(message.error.code, expected.error);
    else assert.deepEqual(message.result, { outcome: expected.outcome });
    waiting.received.add(message.id);
    log({ callback: message.id });
    if (waiting.received.size === callbacks.size) {
      send(update('thinking', 'agent_thought_chunk'));
      send(update('unrelated', 'agent_message_chunk', 'other'));
      send(update('tool payload', 'tool_call'));
      const frame = Buffer.from('\uFEFF' + JSON.stringify({ jsonrpc: '2.0', ...update('Hello ✨') }) + '\r\n');
      const boundary = frame.indexOf(Buffer.from('✨')) + 1;
      process.stdout.write(frame.subarray(0, boundary));
      await new Promise((resolve) => setTimeout(resolve, 12));
      process.stdout.write(frame.subarray(boundary));
      send(update(' again.' + (mode === 'cli' ? '\n' + block([diary, mood, sticker], '') : '')));
      send({ id: waiting.id, result: { stopReason: 'end_turn' } });
      lateSessionId = id;
      waiting = undefined;
      if (mode === 'model-exit') setTimeout(() => process.exit(0), 50);
    }
  }
}
