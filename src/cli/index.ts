#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { stdin, stdout, stderr } from 'node:process';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { AntigravityACPProvider, DEFAULT_ACP_MODEL } from '../backends/antigravityAcp.js';
import { GEMINI_MODELS, GeminiAPIProvider, validGeminiModel } from '../backends/geminiApi.js';
import type { Action } from '../core/actionParser.js';
import { CompanionEngine, type TurnResult } from '../core/companionEngine.js';
import { redact } from '../core/text.js';
import { secretDirectory, SecretStore } from '../state/secretStore.js';
import { runDream } from '../core/dreamer.js';
import { loadCharacter, type Character } from '../core/promptAssembler.js';
import { STICKER_ERRORS } from '../platforms/assetSync.js';
import { privateDirectory } from '../state/db.js';
import { ProfileStore } from '../state/profileStore.js';
import { instanceRoot, InstanceStore } from '../state/instanceStore.js';
import { startSetupServer } from '../setup/server.js';
import { doctor } from '../setup/doctor.js';
import { manageService } from '../setup/osService.js';
import { CompanionService, unbindOffline } from '../setup/service.js';

const USAGE = [
  'Usage:',
  '  gemini-chan-companion setup|start [--port PORT] [--data-dir PATH]',
  '  gemini-chan-companion status|unbind|doctor [--data-dir PATH]',
  '  gemini-chan-companion dream --backend acp|gemini-api [--model MODEL] [--data-dir PATH]',
  '  gemini-chan-companion service install|uninstall|status [--data-dir PATH]',
  '  gemini-chan-companion chat --backend acp|gemini-api [--model MODEL] [--data-dir PATH]',
  '  gemini-chan-companion check-prefix --backend acp|gemini-api [--model MODEL] [--data-dir PATH]',
  '',
  'Gemini API requires GEMINI_API_KEY in your local environment.',
  `Gemini API suggested models: ${GEMINI_MODELS.join(', ')}`,
  `Antigravity CLI defaults to ${DEFAULT_ACP_MODEL}.`,
  'During chat, enter /exit or press Ctrl+C to quit.',
].join('\n');

class CliError extends Error {}

function summarize(action: Action, character: Character): string {
  switch (action.type) {
    case 'diary_mutate': return `${action.target}: +${action.add.length}, -${action.remove.length}`;
    case 'update_mood': return `mood: ${action.mood}`;
    case 'send_sticker': {
      const id = character.stickerFallbacks.get(action.assetId) ?? action.assetId;
      const emoji = character.assets.get(id) ?? character.memes.find((meme) => meme.id === id)?.emoji;
      return `sticker: ${emoji} (${id})`;
    }
    case 'proactive_reclaim': return 'proactive turn reclaimed';
    case 'schedule_reminder': return `reminder: ${action.at} (${action.text})`;
    case 'cancel_reminder': return `reminder cancelled: ${action.id}`;
  }
}

function printTurn(engine: CompanionEngine, result: TurnResult): void {
  if (result.replayed) return;
  const { visible, actions, usage } = result;
  const db = engine.profile.db;
  const hasOutput = db.prepare("UPDATE outbox SET status='sending' WHERE id=? AND status='ready'").run(result.turnId).changes;
  if (hasOutput) {
    // Chat text is data, including any escape codes emitted by a model.
    const printable = visible.replace(/[\x00-\x08\x0B-\x1F\x7F-\x9F]/g, '');
    if (printable) stdout.write(`${engine.character.name}> ${printable}\n`);
    if (actions.length) stdout.write(`  ${actions.map((action) => summarize(action, engine.character)).join(' | ')}\n`);
    db.prepare("UPDATE outbox SET status='sent' WHERE id=? AND status='sending'").run(result.turnId);
  }
  if (result.status === 'conflict') stderr.write('Profile changes conflicted with a local edit or file limit. Review your profile and backups.\n');
  if (result.invalidActions) stdout.write('  Action block discarded.\n');
  if (result.finish !== 'complete') stdout.write(`  Backend finish: ${result.finish}.\n`);
  const prefixCount = result.measuredPrefixTokens === undefined
    ? `~${result.estimatedPrefixTokens} tokens (estimated)` : `${result.measuredPrefixTokens} tokens (measured)`;
  const tokenStats = usage
    ? ` | input=${usage.promptTokenCount ?? 'n/a'} output=${usage.candidatesTokenCount ?? 'n/a'} cached=${usage.cachedContentTokenCount ?? 'n/a'} total=${usage.totalTokenCount ?? 'n/a'}`
    : '';
  stdout.write(`  Prefix SHA-256 ${result.prefixHash} | ${prefixCount}${tokenStats}\n`);
}

function openSetupPage(url: string): void {
  if (!stdout.isTTY || process.env.CI || process.env.NODE_TEST_CONTEXT) return;
  const [file, ...args] = process.platform === 'darwin' ? ['/usr/bin/open', url]
    : process.platform === 'win32' ? ['rundll32', 'url.dll,FileProtocolHandler', url]
      : ['xdg-open', url];
  try {
    const browser = spawn(file, args, { stdio: 'ignore', detached: true, windowsHide: true });
    browser.on('error', () => {});
    browser.unref();
  } catch {
    // The link is already available in the terminal.
  }
}

async function runService(dataDir: string | undefined, port: string | undefined, proactive: boolean, managed: boolean): Promise<void> {
  if (port !== undefined && (!/^\d{1,5}$/.test(port) || Number(port) > 65535)) throw new CliError('Choose a valid local port.');
  let stop!: () => void;
  let connectionLost = false;
  const shutdown = new Promise<void>((resolve) => { stop = resolve; });
  const service = new CompanionService({
    dataDir, log: (message) => stderr.write(message),
    onDisconnect: managed ? () => { connectionLost = true; stop(); } : undefined,
  });
  let server: Awaited<ReturnType<typeof startSetupServer>> | undefined;
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    if (!managed) {
      server = await startSetupServer(service, port === undefined ? 3847 : Number(port));
      stdout.write(`Open the local setup page within 5 minutes:\n${server.url}\n`);
      if (!proactive || !service.status().owner) openSetupPage(server.url);
    }
    const initializing = service.initialize().then(() => {
      if (managed && !service.status().connected) throw new CliError('Background service could not connect its configured bot.');
      if (proactive) service.startProactive();
      service.startUpdates(proactive);
    });
    initializing.catch(() => stop());
    await shutdown;
    const closing = service.close();
    await Promise.all([initializing, closing]);
    if (connectionLost) throw new CliError('Background service lost its bot connection.');
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    try { await server?.close(); } finally { await service.close(); }
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      backend: { type: 'string' },
      model: { type: 'string' },
      'data-dir': { type: 'string' },
      port: { type: 'string' },
      managed: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help || !process.argv.slice(2).length) {
    stdout.write(USAGE + '\n');
    return;
  }
  const [command, operation] = positionals;
  if (values.managed && (command !== 'start' || values.port !== undefined)) throw new CliError(USAGE);
  if (values['data-dir'] === '') throw new CliError('Provide a nonempty --data-dir path.');
  if (command === 'doctor' || command === 'service') {
    if (values.backend !== undefined || values.model !== undefined || values.port !== undefined) throw new CliError(USAGE);
    const dir = values['data-dir'];
    if (command === 'doctor' && positionals.length === 1) {
      stdout.write(await doctor(dir) + '\n');
      return;
    }
    if (command !== 'service' || positionals.length !== 2
      || (operation !== 'install' && operation !== 'status' && operation !== 'uninstall')) throw new CliError(USAGE);
    if (operation === 'install') {
      const { bound, engine, bot } = InstanceStore.inspect(dir);
      if (!bound || !engine || !bot) throw new CliError('Finish setup and pair your bot before installing the service.');
    }
    let status;
    try { status = await manageService(operation, instanceRoot(dir)); }
    catch {
      throw new CliError('Could not manage the background service. Use a permanent install and run this command from your signed-in user session.');
    }
    stdout.write(`Background service: ${status}\n`);
    return;
  }
  if (positionals.length === 1 && (command === 'setup' || command === 'start' || command === 'status' || command === 'unbind')) {
    if (values.backend !== undefined || values.model !== undefined
      || ((command === 'status' || command === 'unbind') && values.port !== undefined)) throw new CliError(USAGE);
    if (command === 'status') {
      const { engine, bot, bound, stickers } = InstanceStore.inspect(values['data-dir']);
      const reason = STICKER_ERRORS.find((error) => error === stickers?.error);
      const stickerLine = stickers ? `${stickers.ready}/${stickers.total} ready${stickers.syncing ? ' (syncing)' : reason ? ` (${reason})` : ''}`
        : bound ? 'waiting for sync' : 'pair a bot to sync';
      stdout.write(`Engine: ${engine?.backend ?? 'not configured'}\nPlatform: ${bot?.platform ?? 'not configured'}\nOwner: ${bound ? 'paired' : 'unpaired'}\nStickers: ${stickerLine}\n`);
    } else if (command === 'unbind') {
      stderr.write('Unbinding keeps local memories and diary entries. The next paired account will inherit them. For another person, use setup --data-dir with a new private directory.\n');
      try { unbindOffline(values['data-dir']); } catch (error) {
        if (error instanceof Error && error.message === 'Another companion is using this data directory') {
          throw new CliError('Use Unbind owner in the running setup page, or stop the companion first.');
        }
        throw error;
      }
      stdout.write('Owner unbound and pairing PIN revoked.\n');
    } else await runService(values['data-dir'], values.port, command === 'start', Boolean(values.managed));
    return;
  }
  if (values.port !== undefined) throw new CliError(USAGE);
  if (positionals.length !== 1 || (command !== 'chat' && command !== 'check-prefix' && command !== 'dream')
    || (values.backend !== 'acp' && values.backend !== 'gemini-api')) throw new CliError(USAGE);
  if (values.backend === 'acp' && values.model !== undefined) throw new CliError('ACP uses the model selected by agy. Omit --model.');
  const key = process.env.GEMINI_API_KEY;
  if (values.backend === 'gemini-api') {
    if (!key?.trim()) throw new CliError('Set GEMINI_API_KEY in your local environment.');
    if (values.model !== undefined && (!validGeminiModel(values.model) || values.model === key)) {
      throw new CliError('Enter a valid Gemini model ID.');
    }
  }
  const character = loadCharacter();
  const profile = new ProfileStore({
    dataDir: values['data-dir'], characterId: character.id, seedDiary: character.seedDiary,
    moods: character.moods, defaultMood: character.defaultMood,
  });
  let engine: CompanionEngine | undefined;
  const abort = new AbortController();
  let terminal: ReturnType<typeof createInterface> | undefined;
  const stop = () => { abort.abort(); terminal?.close(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const sandboxRoot = join(profile.root, 'private', 'sandboxes');
    if (values.backend === 'acp') privateDirectory(sandboxRoot);
    const backend = values.backend === 'acp'
      ? new AntigravityACPProvider({ sandboxRoot })
      : new GeminiAPIProvider(key!, values.model);
    engine = new CompanionEngine(profile, character, backend, {
      backendId: values.backend,
      secrets: [key, process.env.GOOGLE_API_KEY, process.env.TELEGRAM_BOT_TOKEN, process.env.DISCORD_BOT_TOKEN]
        .filter((secret): secret is string => Boolean(secret)),
    });
    if (engine.recoveryConflicts.length) {
      stderr.write(`Recovered profile with ${engine.recoveryConflicts.length} conflicting turn(s). Review your profile and backups.\n`);
    }
    if (command === 'check-prefix') {
      const { prefix, measured } = await engine.verifyPrefix(abort.signal);
      stdout.write(`Prefix SHA-256 ${prefix.hash}\nEstimated tokens: ${prefix.estimatedTokens}\n`);
      if (measured !== undefined) stdout.write(`Measured tokens (${backend.model}): ${measured}\n`);
      return;
    }
    if (command === 'dream') {
      const { generation, engine: configured, bot } = InstanceStore.inspect(profile.root);
      const secrets = [...(engine.options.secrets ?? [])];
      const refs = [bot?.tokenRef, configured?.backend === 'gemini-api' ? configured.keyRef : undefined];
      if (refs.some(Boolean)) {
        const vault = new SecretStore(secretDirectory(profile.root));
        for (const ref of refs) if (ref) secrets.push(vault.read(ref));
      }
      const result = await runDream(profile, character, backend, {
        generation: generation ?? 0,
        sanitize: (text) => redact(text, secrets),
        force: true,
        signal: abort.signal,
      });
      if (!result.ran) throw new CliError('Memory consolidation incomplete. Unprocessed turns will be retried.');
      stdout.write(`Dream consolidation complete: ${result.mutatedTargets.length ? result.mutatedTargets.join(', ') : 'no changes'} (+${result.added}, -${result.removed})\n`);
      return;
    }
    terminal = createInterface({ input: stdin, output: stdout, terminal: Boolean(stdin.isTTY && stdout.isTTY), prompt: 'You> ' });
    terminal.on('SIGINT', stop);
    const interactive = Boolean(stdin.isTTY && stdout.isTTY);
    stdout.write(`Chat with ${character.name} using ${backend.model}. Enter /exit to quit.\n`);
    const ready = profile.db.prepare(`
      SELECT turns.result FROM outbox JOIN turns ON turns.id = outbox.turn_id
      WHERE outbox.status = 'ready' AND outbox.binding_generation = 0 ORDER BY turns.seq
    `).all();
    for (const row of ready) printTurn(engine, JSON.parse(String(row.result)) as TurnResult);
    if (interactive) terminal.prompt();
    for await (const line of terminal) {
      if (abort.signal.aborted || line.trim() === '/exit') break;
      if (Buffer.byteLength(line) > 8192) stderr.write('Enter a message of at most 8 KiB.\n');
      else if (line.trim()) {
        const result = await engine.turn({ turnId: randomUUID(), text: line, signal: abort.signal });
        if (!abort.signal.aborted) printTurn(engine, result);
      }
      if (interactive) terminal.prompt();
    }
  } finally {
    terminal?.close();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    if (engine) await engine.close();
    else profile.close();
  }
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : '';
  const safe = error instanceof CliError
    || /^(?:Gemini prefix token count unavailable|Another companion is using this data directory|Expected a private data directory|Invalid mood\.json|Fixed prefix has \d+ tokens; more than 4096 are required)$/.test(message);
  stderr.write((safe ? message : 'Companion stopped. Check the command, backend, and local profile.') + '\n');
  process.exitCode = 1;
}
