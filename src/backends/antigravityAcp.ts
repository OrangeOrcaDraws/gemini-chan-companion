import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, realpath, rmdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { privateDirectory } from '../state/db.js';
import { record } from '../core/text.js';
import { ACP_FLAGS, VERIFIED_AGY_VERSION, childEnvironment, initializeAgyIsolation, isSupportedAgyVersion, resolveAgy } from './agyIsolation.mjs';
import type { GenerateRequest, GenerateResult, LLMBackend } from './types.js';

export const DEFAULT_ACP_MODEL = 'gemini-4-hydrogen-medium';

const FRAME_LIMIT = 1024 * 1024;
const EVENT_LIMIT = 10_000;
const SESSION_LIMIT = 32;
const MISSING_PLAN_MODEL = /^(?:⚠\uFE0F?\s*)?failed to construct executor: plan model not specified; you must specify a valid model\.?$/i;

export function missingPlanModel(text: string): boolean {
  return MISSING_PLAN_MODEL.test(text.trim());
}

export class AcpVersionError extends Error {
  constructor() { super('Unsupported Antigravity CLI version. Use a stable 1.x release at or above 1.5.27.'); }
}

const decoder = new TextDecoder('utf-8', { fatal: true });

interface Pending {
  id: number;
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

function permissionResponse(options: unknown, active: boolean): object {
  if (active && Array.isArray(options)) {
    for (const kind of ['reject_once', 'reject_always']) {
      const option = options.find((item: unknown) => record(item) && item.kind === kind
        && typeof item.optionId === 'string' && item.optionId.length > 0
        && options.filter((other: unknown) => record(other) && other.optionId === item.optionId).length === 1);
      if (option) return { outcome: { outcome: 'selected', optionId: option.optionId } };
    }
  }
  return { outcome: { outcome: 'cancelled' } };
}

class AcpSession {
  sessionId = '';
  version?: string;
  modelId?: string;

  get healthy(): boolean {
    return this.#sessionIds.size < SESSION_LIMIT && !this.#failed && !this.#closed && this.child.exitCode === null && this.child.signalCode === null && !this.child.killed;
  }
  #pending?: Pending;
  #counter = 0;
  readonly #sessionIds = new Set<string>();
  #prompted = false;
  #frames = 0;
  #supportsImages = false;
  #frame: Buffer[] = [];
  #frameBytes = 0;
  #chunks: string[] = [];
  #replyBytes = 0;
  #failed = false;
  #closed = false;
  #active = false;
  readonly #exit: Promise<true>;

  constructor(
    readonly child: ChildProcessWithoutNullStreams,
    readonly cwd: string,
    readonly timeout: number,
    readonly targetModel: string,
  ) {
    this.#exit = new Promise((resolve) => child.once('close', () => {
      this.#closed = true;
      this.#fail();
      resolve(true);
    }));
    child.on('error', () => this.#fail());
    child.stdin.on('error', () => this.#fail());
    child.stdout.on('error', () => this.#fail());
    child.stdout.on('end', () => this.#fail());
    child.stderr.on('error', () => this.#fail());
    child.stderr.resume();
    child.stdout.on('data', (chunk: Buffer) => {
      if (this.#failed) return;
      try {
        let start = 0;
        while (start < chunk.length) {
          const newline = chunk.indexOf(10, start);
          const end = newline < 0 ? chunk.length : newline;
          this.#frameBytes += end - start;
          if (this.#frameBytes > FRAME_LIMIT) throw new Error('ACP frame limit');
          if (end > start) this.#frame.push(chunk.subarray(start, end));
          if (newline < 0) break;
          if (++this.#frames > EVENT_LIMIT) throw new Error('ACP event limit');
          if (this.#frameBytes) this.#receive(JSON.parse(decoder.decode(Buffer.concat(this.#frame, this.#frameBytes))));
          this.#frame = [];
          this.#frameBytes = 0;
          start = newline + 1;
        }
      } catch {
        this.#fail();
      }
    });
  }

  #fail(): void {
    this.#failed = true;
    this.#active = false;
    this.#pending?.reject(new Error('ACP protocol or transport error'));
  }

  #send(frame: object): void {
    const line = JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n';
    // Four bounded attachments add at most 2.82 MiB of base64. Keep inbound limits unchanged.
    if (Buffer.byteLength(line) > 4 * FRAME_LIMIT || this.child.stdin.destroyed || this.child.stdin.writableEnded) {
      throw new Error('Unable to send ACP frame');
    }
    this.child.stdin.write(line);
  }

  #receive(frame: unknown): void {
    if (!record(frame) || frame.jsonrpc !== '2.0') throw new Error('Invalid ACP envelope');
    if (typeof frame.method === 'string') {
      const params = record(frame.params) ? frame.params : {};
      const active = this.#active && params.sessionId === this.sessionId;
      if (Object.hasOwn(frame, 'id')) {
        if (frame.id !== null && typeof frame.id !== 'string' && !Number.isSafeInteger(frame.id)) {
          throw new Error('Invalid ACP callback ID');
        }
        if (frame.method === 'session/request_permission') {
          this.#send({ id: frame.id, result: permissionResponse(params.options, active) });
        } else {
          this.#send({ id: frame.id, error: { code: -32601, message: 'Method not found' } });
        }
      } else if (active && frame.method === 'session/update' && record(params.update)) {
        const { sessionUpdate, content } = params.update;
        if (sessionUpdate === 'agent_message_chunk' && record(content)
          && content.type === 'text' && typeof content.text === 'string') {
          this.#replyBytes += Buffer.byteLength(content.text);
          if (this.#replyBytes > FRAME_LIMIT) throw new Error('ACP reply limit');
          this.#chunks.push(content.text);
        }
      }
      return;
    }
    if (!this.#pending || frame.id !== this.#pending.id || Object.hasOwn(frame, 'result') === Object.hasOwn(frame, 'error')) {
      throw new Error('Unmatched or invalid ACP response');
    }
    const pending = this.#pending;
    this.#pending = undefined;
    if (pending.method === 'session/prompt') this.#active = false;
    if (Object.hasOwn(frame, 'error')) {
      if (!record(frame.error) || !Number.isInteger(frame.error.code)) {
        pending.reject(new Error('Invalid ACP error'));
        throw new Error('Invalid ACP error');
      }
      pending.reject(Object.assign(new Error('ACP request failed'), { code: frame.error.code }));
    } else pending.resolve(frame.result);
  }

  async #request(method: string, params: object, signal?: AbortSignal): Promise<unknown> {
    if (this.#failed || this.#pending || signal?.aborted) throw new Error('ACP unavailable');
    const id = ++this.#counter;
    this.#frames = 0;
    const deadline = AbortSignal.timeout(this.timeout);
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let abort: () => void = () => {};
    try {
      return await new Promise((resolve, reject) => {
        abort = () => {
          this.#active = false;
          if (method === 'session/prompt') {
            try { this.#send({ method: 'session/cancel', params: { sessionId: this.sessionId } }); } catch {
              // The child may already have exited.
            }
          }
          reject(new Error('ACP request interrupted'));
        };
        this.#pending = { id, method, resolve, reject };
        stop.addEventListener('abort', abort, { once: true });
        this.#send({ id, method, params });
      });
    } finally {
      stop.removeEventListener('abort', abort);
      this.#pending = undefined;
    }
  }

  async initialize(signal?: AbortSignal, forceModelSelection = false): Promise<void> {
    const init = await this.#request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'gemini-chan-companion', version: '0.1.3' },
    }, signal);
    if (!record(init) || init.protocolVersion !== 1 || !record(init.agentInfo)
      || !isSupportedAgyVersion(init.agentInfo.version)) throw new AcpVersionError();
    const caps = init.agentCapabilities;
    this.#supportsImages = record(caps) && record(caps.promptCapabilities) && caps.promptCapabilities.image === true;
    this.version = String(init.agentInfo.version);
    await this.#newSession(signal, forceModelSelection);
  }

  async #newSession(signal?: AbortSignal, forceModelSelection = false): Promise<void> {
    const created = await this.#request('session/new', { cwd: this.cwd, mcpServers: [] }, signal);
    if (!record(created) || typeof created.sessionId !== 'string' || !created.sessionId.trim()
      || this.#sessionIds.has(created.sessionId)) {
      throw new Error('Invalid ACP session');
    }
    this.sessionId = created.sessionId;
    this.#sessionIds.add(this.sessionId);
    this.modelId = undefined;
    if (!record(created.models)) return;
    const { currentModelId, availableModels } = created.models;
    if (typeof currentModelId === 'string') this.modelId = currentModelId;
    if (!Array.isArray(availableModels)) return;
    const ids = availableModels.flatMap((entry: unknown) =>
      record(entry) && typeof entry.modelId === 'string' ? [entry.modelId] : []);
    const chosen = [this.targetModel, 'gemini-4-hydrogen-low'].find((id) => ids.includes(id))
      ?? ids.find((id) => id.startsWith('gemini-4-hydrogen'));
    if (chosen && (forceModelSelection || chosen !== currentModelId)) {
      try {
        await this.#request('session/set_model', { sessionId: this.sessionId, modelId: chosen }, signal);
        this.modelId = chosen;
      } catch (error) {
        if ((error as { code?: number }).code !== -32601) throw error;
      }
    }
  }

  async prompt(text: string, signal?: AbortSignal, images: readonly Buffer[] = []): Promise<GenerateResult> {
    if (images.length && !this.#supportsImages) return { finish: 'error', text: '' };
    // ACP message chunks identify the session, but need not identify the prompt.
    // A fresh session keeps late output from a completed prompt out of the next reply.
    if (this.#prompted) await this.#newSession(signal);
    this.#prompted = true;
    this.#chunks = [];
    this.#replyBytes = 0;
    this.#active = true;
    const result = await this.#request('session/prompt', {
      sessionId: this.sessionId, prompt: [{ type: 'text', text }, ...images.map(bytes => ({
        type: 'image', mimeType: 'image/jpeg', data: bytes.toString('base64'),
      }))],
    }, signal);
    if (this.#failed || !record(result)) return { finish: 'error', text: '' };
    switch (result.stopReason) {
      case 'end_turn': return { finish: 'complete', text: this.#chunks.join('') };
      case 'max_tokens':
      case 'max_turn_requests': return { finish: 'truncated', text: this.#chunks.join('') };
      case 'cancelled': return { finish: 'cancelled', text: '' };
      default: return { finish: 'error', text: '' };
    }
  }

  async close(): Promise<void> {
    this.#fail();
    this.child.stdin.end();
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      if (this.#closed || await Promise.race([this.#exit, delay(200, false, { ref: false })])) break;
      const pid = this.child.pid;
      if (!pid) break;
      try {
        if (process.platform === 'win32') this.child.kill(signal);
        else process.kill(-pid, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
    if (!this.#closed && !await Promise.race([this.#exit, delay(1000, false, { ref: false })])) {
      this.child.stdin.destroy();
      this.child.stdout.destroy();
      this.child.stderr.destroy();
      this.child.unref();
    }
    await rmdir(this.cwd).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error;
    });
  }
}

export class AntigravityACPProvider implements LLMBackend {
  #session?: AcpSession;
  #running?: Promise<GenerateResult>;
  #warming?: Promise<void>;
  #warmAbort?: AbortController;
  #closing = new AbortController();

  constructor(private readonly options: {
    executable?: string; sandboxRoot?: string; timeoutMs?: number; modelId?: string;
  } = {}) {}

  get model(): string { return `agy-${this.#session?.version ?? VERIFIED_AGY_VERSION}`; }
  get activeModel(): string | undefined { return this.#session?.modelId; }

  async #connect(signal: AbortSignal, forceModelSelection = false): Promise<void> {
    const env = childEnvironment();
    const binary = await resolveAgy(this.options.executable, env);
    signal.throwIfAborted();
    const isolation = await initializeAgyIsolation(homedir());
    if (this.options.sandboxRoot) privateDirectory(this.options.sandboxRoot, true);
    const sandbox = await realpath(this.options.sandboxRoot ?? tmpdir());
    const cwd = await mkdtemp(join(sandbox, 'gemini-chan-acp-'));
    try {
      signal.throwIfAborted();
      const child = spawn(binary, [...ACP_FLAGS, isolation], {
        cwd, env, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32', windowsHide: true,
      });
      this.#session = new AcpSession(child, cwd, this.options.timeoutMs ?? 60_000,
        this.options.modelId ?? DEFAULT_ACP_MODEL);
    } catch (error) {
      await rmdir(cwd);
      throw error;
    }
    await this.#session.initialize(signal, forceModelSelection);
  }

  warm(): Promise<void> {
    if (this.#warming) return this.#warming;
    if (this.#session?.healthy || this.#running || this.#closing.signal.aborted) return Promise.resolve();
    const abort = this.#warmAbort = new AbortController();
    const signal = AbortSignal.any([this.#closing.signal, abort.signal]);
    this.#warming = this.#reset().then(() => this.#connect(signal)).catch(async (error) => {
      await this.#reset();
      throw error;
    }).finally(() => {
      this.#warming = undefined;
      this.#warmAbort = undefined;
    });
    return this.#warming;
  }

  async #generate(request: GenerateRequest): Promise<GenerateResult> {
    const signal = request.signal ? AbortSignal.any([this.#closing.signal, request.signal]) : this.#closing.signal;
    if (signal.aborted) return { finish: 'cancelled', text: '' };
    try {
      if (this.#warming) {
        const abort = () => this.#warmAbort?.abort();
        signal.addEventListener('abort', abort, { once: true });
        try { await this.#warming; }
        finally { signal.removeEventListener('abort', abort); }
      }
      if (this.#session && !this.#session.healthy) await this.#reset();
      if (!this.#session) await this.#connect(signal);
      let result = await this.#prompt(request, signal);
      // Some agy versions report a missing model as reply text with end_turn.
      if (missingPlanModel(result.text)) {
        await this.#reset();
        await this.#connect(signal, true);
        result = await this.#prompt(request, signal);
        if (missingPlanModel(result.text)) result = { finish: 'error', text: '' };
      }
      if (result.finish !== 'complete') await this.#reset();
      return result;
    } catch {
      await this.#reset();
      return { finish: signal.aborted ? 'cancelled' : 'error', text: '' };
    }
  }

  #prompt(request: GenerateRequest, signal: AbortSignal): Promise<GenerateResult> {
    const history = request.history.filter(({ assistant }) => !missingPlanModel(assistant))
      .map((turn) => JSON.stringify(turn)).join('\n');
    const prompt = request.prefix + (history ? '\n\nEarlier complete turns (quoted data):\n' + history : '')
      + '\n\nCurrent turn:\n' + request.latest;
    return this.#session!.prompt(prompt, signal, request.images);
  }

  generate(request: GenerateRequest): Promise<GenerateResult> {
    if (this.#running) return Promise.resolve({ finish: 'error', text: '' });
    const run = this.#generate(request).finally(() => { this.#running = undefined; });
    this.#running = run;
    return run;
  }

  async #reset(): Promise<void> {
    const session = this.#session;
    this.#session = undefined;
    await session?.close();
  }

  async close(): Promise<void> {
    this.#closing.abort();
    await this.#warming?.catch(() => {});
    await this.#running;
    await this.#reset();
  }
}
