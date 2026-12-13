'use strict';

const get = (id) => document.getElementById(id);
const readTicket = () => new URLSearchParams(location.hash.slice(1)).get('ticket');
const ticket = readTicket();
if (location.hash) history.replaceState(null, '', location.pathname);
window.addEventListener('hashchange', () => {
  if (readTicket()) location.reload();
});
let csrf;
let state;
let currentFile;
let busy = false;
let editingBot = false;
let stopped = false;
let refreshId = 0;

function notify(message = '', error = false) {
  get('notice').textContent = message;
  get('notice').toggleAttribute('data-error', error);
}

async function request(path, data) {
  const options = { credentials: 'same-origin', cache: 'no-store' };
  if (data !== undefined) {
    options.method = 'POST';
    options.headers = { 'Content-Type': 'application/json' };
    if (csrf) options.headers['X-CSRF-Token'] = csrf;
    options.body = JSON.stringify(data);
  }
  const response = await fetch(path, options);
  if (!response.ok) {
    const value = await response.json().catch(() => ({}));
    throw Object.assign(new Error(value.error ?? 'The local setup page is temporarily unavailable.'), { status: response.status });
  }
  const value = await response.json();
  return value;
}

function engineFields() {
  const api = get('engine').value === 'gemini-api';
  get('gemini-settings').hidden = !api;
  get('agy-info').hidden = api;
  get('key').required = api && state?.engine?.backend !== 'gemini-api';
  get('key').placeholder = state?.engine?.backend === 'gemini-api' ? 'Saved key on this computer' : '';
}

function platformFields() {
  const discord = get('platform').value === 'discord';
  get('discord-help').hidden = !discord;
  get('telegram-help').hidden = discord;
  get('connect-bot').textContent = discord ? 'Connect Discord Bot' : 'Connect Telegram Bot';
}

function sessionExpired(error) {
  if (error.status !== 401 && error.status !== 403) return false;
  stopped = true;
  get('wizard').hidden = true;
  get('connection').textContent = 'Open the setup link shown in your terminal. If it expired, restart the companion.';
  notify();
  return true;
}

const stickerErrors = {
  PACK_SHORT_NAME_INVALID: 'Telegram rejected the sticker pack name.',
  SHORTNAME_OCCUPIED: 'Telegram says the sticker pack name is taken.',
  PEER_ID_INVALID: 'Telegram could not find your chat.',
  BOT_WAS_BLOCKED: 'This Telegram bot was blocked.',
  USER_IS_BOT: 'Telegram rejected the account for this pack.',
  STICKER_MATCH_AMBIGUOUS: 'Multiple stickers match. Sync paused for this item. Your stickers were left in place.',
  RETRY_AFTER: 'The platform asked us to wait. Try again shortly.',
  NETWORK_ERROR: 'Could not reach the sticker service.',
  STICKER_PNG_DIMENSIONS: 'Telegram rejected the sticker dimensions.',
  STICKER_FILE_INVALID: 'Telegram rejected a sticker file.',
  STICKER_VIDEO_NOWEBM: 'Telegram rejected the sticker format.',
};

function renderUpdates(update) {
  if (!update) return;
  const { currentVersion, automaticChecks, automaticInstall, available, dismissed, phase, error, checkedAt, installedVersion } = update;
  const checking = phase === 'checking';
  const installing = phase === 'installing';
  const installable = Boolean(available?.installable);
  const banner = installing || (available && !dismissed) || installedVersion;
  const status = installing ? 'Installing the update…' : error
    || (checking ? 'Checking GitHub for updates…'
      : installedVersion ? `Version ${installedVersion} is installed. It will take effect the next time Companion starts.`
      : available ? `Version ${available.version} is available.`
      : checkedAt ? 'You’re up to date.' : 'Check GitHub for the latest version.');
  get('update-banner').hidden = !banner;
  get('update-heading').textContent = installedVersion && !available ? 'Update installed' : 'Companion update available';
  get('update-banner-status').textContent = status;
  get('update-version').textContent = `Running version ${currentVersion}`;
  get('update-status').textContent = status;
  get('automatic-checks').checked = automaticChecks;
  get('automatic-install').checked = automaticInstall;
  get('automatic-install').disabled = !update.canInstall || !automaticChecks;
  const checks = 'By default, Companion checks GitHub at startup and once a day. With auto-install off, Companion can notify your paired chat once per version.';
  const install = update.canInstall
    ? 'Installed updates take effect the next time Companion starts.'
    : 'For this installation, update manually from GitHub Releases.';
  const preview = update.previewChannel ? ' This version also receives preview releases.' : '';
  get('update-help').textContent = `${checks} ${install}${preview}`;
  get('check-updates').disabled = Boolean(phase);
  get('update-now').hidden = !installable;
  get('update-from-settings').hidden = !installable;
  get('update-now').disabled = Boolean(phase);
  get('update-from-settings').disabled = Boolean(phase);
  get('update-later').hidden = !available || installing;
  for (const id of ['update-release', 'update-settings-release']) {
    const release = get(id);
    release.hidden = !available || (id === 'update-release' && installable);
    if (available) release.href = available.url;
    else release.removeAttribute('href');
  }
}

async function refresh() {
  const id = ++refreshId;
  const next = await request('/api/status');
  if (id !== refreshId || stopped) return;
  const first = !state;
  const wasConfigured = Boolean(state?.engine);
  state = next;
  csrf = state.csrf;
  const { engine, bot, connected, owner, pairing, stickers, issues } = state;
  if (first) {
    for (const model of state.models) get('models').append(new Option(model, model));
    get('platform').value = bot?.platform ?? 'telegram';
    get('engine').value = engine?.backend ?? (state.agy ? 'acp' : 'gemini-api');
    get('model').value = engine?.backend === 'gemini-api' ? engine.model : state.models[0];
    get('engine-settings').open = !engine;
  } else if (!wasConfigured && engine && !busy) {
    get('engine').value = engine.backend;
    get('engine-settings').open = false;
  }
  platformFields();
  engineFields();
  const name = engine?.backend === 'acp'
    ? engine.model && engine.model !== 'gemini-4-hydrogen-medium' ? `Antigravity CLI (${engine.model})`
      : 'Antigravity CLI (Gemini 4 Hydrogen · Medium)'
    : engine ? `Gemini API (${engine.model})` : '';
  get('engine-status').textContent = engine ? `✓ AI Engine Ready: ${name}` : 'Set up your AI engine';
  get('engine-action').textContent = engine ? owner ? 'Engine Settings' : 'Change engine' : 'Engine Settings';
  get('agy-info').textContent = state.agy ? 'Antigravity CLI detected on this computer.'
    : 'Install and sign in to the official Antigravity CLI to use this engine.';
  if (get('web-headlines')) get('web-headlines').checked = Boolean(state.preferences?.webHeadlines);
  renderUpdates(state.updates);

  const discord = bot?.platform === 'discord';
  const platform = discord ? 'Discord' : 'Telegram';
  const handle = !discord && bot?.link ? '@' + new URL(bot.link).pathname.slice(1) : '';
  get('connection').textContent = !connected && bot ? `${platform} disconnected. Reconnect to continue.`
    : issues.find((issue) => !issue.startsWith('Some stickers could not be synced.')) ?? '';
  get('connection-settings').hidden = !bot;
  if (bot && !connected && !owner) get('connection-settings').open = true;
  get('profile-settings').hidden = !owner;
  get('reconnect').hidden = !bot || connected;
  get('owner').textContent = owner ? `Owner ID ${owner.senderId}` : '';
  get('unbind').hidden = !owner;
  get('change-bot').hidden = Boolean(owner) || !bot;
  get('bot-step').hidden = Boolean(owner);
  get('platform-form').hidden = connected && !editingBot;
  get('bot-connected').hidden = !connected;
  get('bot-connected').textContent = `✓ Connected to ${handle || platform}`;

  get('pairing').hidden = !connected || Boolean(owner);
  const link = get('pair-link');
  link.hidden = !bot?.link || (!discord && !pairing?.pin);
  if (bot?.link) {
    const pairUrl = new URL(bot.link);
    if (!discord && pairing?.pin) pairUrl.searchParams.set('start', pairing.pin);
    link.href = pairUrl.href;
    link.textContent = discord ? '1. Invite Bot to Your Private Server ↗' : `Open ${handle} & Pair in 1 Click ↗`;
  } else link.removeAttribute('href');
  get('copy-bot').textContent = discord ? 'Copy Invite Link' : 'Copy Bot Link';
  get('pin-instructions').textContent = discord
    ? '2. Open the bot’s profile and send this PIN in a direct message.'
    : `Or send the PIN to your new bot ${handle}. Send it there instead of BotFather.`;
  get('pin').textContent = pairing?.pin ?? '– – –';
  get('copy-pin').hidden = !pairing?.pin;
  get('pin-status').textContent = pairing?.pin
    ? `Valid until ${new Date(pairing.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}. ${pairing.remaining} tries left.`
    : 'Click New PIN to pair.';

  get('bound').hidden = !owner;
  const destination = `${platform}${handle ? ` (${handle})` : ''}`;
  get('bound-title').textContent = connected && engine ? `🎉 All set! Gemini-chan is live on ${destination}`
    : `Gemini-chan is paired on ${destination}`;
  get('finish-engine').hidden = Boolean(engine);
  const chat = get('chat-link');
  chat.hidden = !connected || !owner;
  if (owner && connected) chat.href = discord ? `https://discord.com/channels/@me/${owner.dmId}` : bot.link;
  const reason = stickers.error && (stickerErrors[stickers.error] ?? 'Some stickers could not be confirmed.');
  get('stickers').textContent = !connected ? '' : stickers.syncing ? 'Stickers: syncing…'
    : `Stickers: ${stickers.ready}/${stickers.total} ready${reason ? ` · ${reason}` : stickers.ready && stickers.ready === stickers.total ? ' ✓' : ''}`;
  get('retry-stickers').hidden = !connected || stickers.syncing || (!reason && stickers.ready === stickers.total);
  get('wizard').hidden = false;
}

function action(element, event, run, success) {
  element.addEventListener(event, async (input) => {
    input.preventDefault();
    if (busy) return;
    busy = true;
    refreshId++;
    const button = input.submitter ?? element;
    button.disabled = true;
    try {
      if (await run() !== false) {
        await refresh();
        notify(success);
      }
    } catch (error) {
      if (!sessionExpired(error)) notify(error.message || 'Could not reach the local setup page.', true);
    } finally {
      button.disabled = false;
      busy = false;
      renderUpdates(state?.updates);
    }
  });
}

if (get('check-updates')) {
  action(get('check-updates'), 'click', () => request('/api/updates/check', {}));
  action(get('update-now'), 'click', () => request('/api/updates/install', {}));
  action(get('update-from-settings'), 'click', () => request('/api/updates/install', {}));
  action(get('update-later'), 'click', () => request('/api/updates/dismiss', { version: state.updates.available.version }));
  const saveUpdates = () => request('/api/updates/preferences', {
    automaticChecks: get('automatic-checks').checked,
    automaticInstall: get('automatic-checks').checked && get('automatic-install').checked,
  });
  action(get('automatic-checks'), 'change', saveUpdates);
  action(get('automatic-install'), 'change', saveUpdates);
}

get('engine').addEventListener('change', engineFields);
get('platform').addEventListener('change', platformFields);
if (get('web-headlines')) {
  action(get('web-headlines'), 'change', () => request('/api/preferences', { webHeadlines: get('web-headlines').checked }), 'Preference saved.');
}
action(get('engine-form'), 'submit', async () => {
  const backend = get('engine').value;
  const data = backend === 'gemini-api' ? { backend, model: get('model').value, key: get('key').value } : { backend };
  get('key').value = '';
  await request('/api/engine', data);
  get('engine-settings').open = false;
}, 'Engine saved.');
action(get('platform-form'), 'submit', async () => {
  const token = get('token').value;
  get('token').value = '';
  await request('/api/platform', { platform: get('platform').value, token });
  editingBot = false;
});
action(get('regenerate'), 'click', () => request('/api/pin', {}), 'New PIN ready.');
get('change-bot').addEventListener('click', () => {
  editingBot = true;
  get('platform-form').hidden = false;
  get('platform').focus();
});
async function copy(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    notify(`${label} copied.`);
  } catch {
    const value = prompt(`Copy this ${label.toLowerCase()}`, text);
    if (value !== null) notify();
  }
}
get('copy-bot').addEventListener('click', () => { if (state.bot?.link) void copy(state.bot.link, 'Link'); });
get('copy-pin').addEventListener('click', () => { if (state.pairing?.pin) void copy(state.pairing.pin, 'PIN'); });
action(get('retry-stickers'), 'click', () => request('/api/stickers/sync', {}));
action(get('reconnect'), 'click', () => request('/api/reconnect', {}), 'Bot reconnected.');
action(get('manual-form'), 'submit', async () => {
  await request('/api/manual', { senderId: get('sender').value });
  get('sender').value = '';
}, 'Owner bound.');
action(get('unbind'), 'click', () => confirm('Unbind and stop this bot?\n\nYour local notes, memories and diary will stay here. The next paired account will use them. Only reconnect your own account. For a different person, use a separate data directory.')
  ? request('/api/unbind', { confirm: true }) : false, 'Owner unbound.');
action(get('load-file'), 'click', async () => {
  const editor = get('content');
  if (currentFile && editor.value !== currentFile.text && !confirm('Discard your unsaved edits?')) return false;
  const file = get('file').value;
  const data = await request('/api/profile/open', { file });
  get('content-label').textContent = file;
  editor.value = data.text;
  editor.readOnly = !data.editable;
  get('save-file').hidden = !data.editable;
  get('editor').hidden = false;
  currentFile = { file, version: data.version, text: editor.value };
  editor.focus();
  if (!data.editable) {
    notify('This file contains credential-like text. Edit the original file locally.', true);
    return false;
  }
}, 'File opened.');
action(get('editor'), 'submit', async () => {
  const { file, version } = currentFile;
  await request('/api/profile', { file, version, text: get('content').value });
  const saved = await request('/api/profile/open', { file });
  get('content').value = saved.text;
  currentFile = { file, version: saved.version, text: get('content').value };
}, 'Profile saved.');

(async () => {
  let delay = 2000;
  const poll = async () => {
    if (stopped) return;
    if (!busy && (!document.hidden || !state)) {
      try {
        await refresh();
        delay = 2000;
      } catch (error) {
        if (sessionExpired(error)) return;
        delay = Math.min(delay * 2, 8000);
      }
    }
    setTimeout(poll, delay);
  };
  if (ticket) {
    try { csrf = (await request('/api/bootstrap', { ticket })).csrf; }
    catch (error) {
      if (sessionExpired(error)) return;
    }
  }
  await poll();
})();
