import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GEMINI_MODELS, GeminiAPIProvider } from '../dist/backends/geminiApi.js';
import { block, body, diary } from './fixtures/actions.mjs';

const input = {
  prefix: 'Stable Gemini-chan persona',
  history: [{ user: 'Earlier question', assistant: 'Earlier reply' }],
  latest: 'Current question with current context',
  turnId: 'event',
  sessionId: 'session',
};

test('Gemini uses system instruction, ordered history, no tools, one visible candidate, and usage', async () => {
  const usage = { promptTokenCount: 7100, candidatesTokenCount: 74, cachedContentTokenCount: 6500, totalTokenCount: 7174 };
  const completeText = block([diary]);
  const client = { models: {
    async generateContent(request) {
      assert.equal(request.config.systemInstruction, input.prefix);
      assert.equal(request.config.candidateCount, 1);
      assert.equal(request.config.tools, undefined);
      assert.deepEqual(request.config.automaticFunctionCalling, { disable: true });
      assert.deepEqual(request.contents, [
        { role: 'user', parts: [{ text: 'Earlier question' }] },
        { role: 'model', parts: [{ text: 'Earlier reply' }] },
        { role: 'user', parts: [{ text: input.latest }] },
      ]);
      return { candidates: [{ finishReason: 'STOP', content: { parts: [
        { thought: true, text: 'private thought' },
        { text: completeText.slice(0, body.length) }, { text: completeText.slice(body.length) },
      ] } }], usageMetadata: usage };
    },
    async countTokens(request) {
      assert.equal(request.contents, input.prefix);
      assert.ok(GEMINI_MODELS.includes(request.model));
      return { totalTokens: 7012 };
    },
  } };
  for (const model of GEMINI_MODELS) {
    const backend = new GeminiAPIProvider('test-secret', model, client);
    assert.deepEqual(await backend.generate(input), { finish: 'complete', text: completeText,
      usage: { ...usage, thoughtsTokenCount: undefined } });
    assert.equal(await backend.countTokens(input.prefix), 7012);
  }
});

test('Gemini discards blocked or tool-bearing replies and marks token-limit replies as truncated', async () => {
  const text = block([diary]);
  for (const [response, finish, expected] of [
    [{ promptFeedback: { blockReason: 'SAFETY' }, candidates: [] }, 'error', ''],
    [{ candidates: [{ finishReason: 'RECITATION', content: { parts: [{ text }] } }] }, 'error', ''],
    [{ candidates: [{ finishReason: 'STOP', content: { parts: [{ text }, { functionCall: {} }] } }] }, 'error', ''],
    [{ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text }] } }] }, 'truncated', text],
  ]) {
    const provider = new GeminiAPIProvider('test-secret', undefined, { models: { generateContent: async () => response } });
    const result = await provider.generate(input);
    assert.equal(result.finish, finish);
    assert.equal(result.text, expected);
  }
});

test('Gemini SDK errors do not expose credentials and cancellation prevents a request', async () => {
  const provider = new GeminiAPIProvider('test-secret', undefined, { models: {
    generateContent: async () => { throw new Error('key=test-secret'); },
    countTokens: async () => { throw new Error('key=test-secret'); },
  } });
  await assert.rejects(provider.countTokens(input.prefix), /^Error: Gemini prefix token count unavailable$/);
  assert.deepEqual(await provider.generate(input), { finish: 'error', text: '' });
  assert.deepEqual(await provider.generate({ ...input, signal: AbortSignal.abort() }), { finish: 'cancelled', text: '' });
});

test('the installed SDK shapes both requests for the official Gemini Developer API without network access', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const request = new Request(url, init);
    const path = new URL(request.url);
    assert.equal(path.origin, 'https://generativelanguage.googleapis.com');
    assert.equal(request.headers.get('x-goog-api-key'), 'fixture-key');
    const body = await request.json();
    requests.push({ path: path.pathname, body });
    const payload = path.pathname.endsWith(':countTokens')
      ? { totalTokens: 7000 }
      : { candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'Hello.' }] } }],
        usageMetadata: { cachedContentTokenCount: 6000 } };
    return Response.json(payload);
  });
  const backend = new GeminiAPIProvider('fixture-key');
  assert.equal(await backend.countTokens(input.prefix), 7000);
  const result = await backend.generate(input);
  assert.equal(result.text, 'Hello.');
  assert.equal(result.usage.cachedContentTokenCount, 6000);
  assert.match(requests[0].path, /\/models\/gemini-3\.5-flash-lite:countTokens$/);
  assert.equal(requests[0].body.contents[0].parts[0].text, input.prefix);
  assert.match(requests[1].path, /\/models\/gemini-3\.5-flash-lite:generateContent$/);
  assert.equal(requests[1].body.systemInstruction.parts[0].text, input.prefix);
  assert.equal(requests[1].body.tools, undefined);
});

test('Gemini sends ordered JPEGs with the current caption only', async () => {
  const calls = [];
  const provider = new GeminiAPIProvider('fake', undefined, { models: { async generateContent(request) {
    calls.push(request.contents);
    return { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'OK' }] } }] };
  } } });
  const images = [Buffer.from('frame one'), Buffer.from('frame two')];
  await provider.generate({ ...input, images });
  await provider.generate(input);
  assert.deepEqual(calls[0].at(-1).parts, [{ text: input.latest }, ...images.map(bytes => ({
    inlineData: { mimeType: 'image/jpeg', data: bytes.toString('base64') },
  }))]);
  assert.ok(!JSON.stringify(calls[0].slice(0, -1)).includes('inlineData'));
  assert.ok(!JSON.stringify(calls[1]).includes('inlineData'));
});
