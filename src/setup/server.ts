import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { record, stripBom } from '../core/text.js';
import { EDITABLE_FILES, type EditableFile, ProfileConflict, ProfileLimit } from '../state/profileStore.js';
import { CompanionService, SetupError } from './service.js';

const LOOPBACK = '127.0.0.1';
const TICKET_MS = 5 * 60_000;
const SESSION_MS = 8 * 60 * 60_000;
const BODY_LIMIT = 3_200_000; // A 512 KiB profile can expand sixfold in JSON.
const COOKIE = 'companion_session';
const STATIC = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/app.js', { file: 'app.js', type: 'text/javascript; charset=utf-8' }],
  ['/style.css', { file: 'style.css', type: 'text/css; charset=utf-8' }],
]);

const randomToken = () => randomBytes(32).toString('base64url');

function equal(given: unknown, expected: string): boolean {
  return typeof given === 'string' && /^[A-Za-z0-9_-]{43}$/.test(given)
    && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

function respond(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

function fileName(value: unknown): EditableFile {
  if (typeof value !== 'string' || !EDITABLE_FILES.includes(value as EditableFile)) throw new SetupError('Choose a profile file.');
  return value as EditableFile;
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) {
    throw new SetupError('Send a JSON request.', 415);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  if (Number(req.headers['content-length']) > BODY_LIMIT) throw new SetupError('The request is too large.', 413);
  // Preserve the response socket when rejecting a request body.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > BODY_LIMIT) {
      req.resume();
      throw new SetupError('The request is too large.', 413);
    }
    chunks.push(chunk);
  }
  let value: unknown;
  try {
    value = JSON.parse(stripBom(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks))));
  } catch { throw new SetupError('Enter valid JSON.'); }
  if (!record(value)) throw new SetupError('Enter a JSON object.');
  return value;
}

export async function startSetupServer(service: CompanionService, port = 3847, now = Date.now) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new SetupError('Choose a valid local port.');
  // Serve the same wizard files for this process even if an update is installed on disk.
  const files = new Map([...STATIC].map(([path, asset]) => [path, {
    type: asset.type, bytes: readFileSync(new URL(`../../public/${asset.file}`, import.meta.url)),
  }]));
  const initialTicket = randomToken();
  let ticket: string | undefined = initialTicket;
  let ticketExpiry = 0;
  let session: { id: string; csrf: string; expires: number } | undefined;
  let host = '';
  let origin = '';
  const denied = () => new SetupError('Local request verification failed.', 403);
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    void handle(req, res).catch((error) => {
      if (res.destroyed || res.headersSent) return;
      if (error instanceof SetupError) respond(res, error.status, { error: error.message });
      else if (error instanceof ProfileConflict) respond(res, 409, { error: 'The file changed. Copy your edits, then reload the file.' });
      else if (error instanceof ProfileLimit) respond(res, 422, { error: 'The file exceeds its size limit.' });
      else respond(res, 500, { error: 'The local operation failed. Check the companion and try again.' });
    });
  });

  function authenticated(req: IncomingMessage) {
    if (!session || now() >= session.expires) return;
    const cookies = (req.headers.cookie ?? '').split(';').map((cookie) => cookie.trim());
    const values = cookies.filter((cookie) => cookie.startsWith(COOKIE + '='));
    if (values.length === 1 && equal(values[0].slice(COOKIE.length + 1), session.id)) return session;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.socket.remoteAddress !== LOOPBACK || req.headers.host !== host
      || req.headersDistinct.host?.length !== 1) throw denied();
    const target = req.url ?? '';
    if (!target.startsWith('/') || target.startsWith('//')) throw denied();
    const path = target.split('?')[0];
    const asset = files.get(path);
    if (req.method === 'GET' && asset) {
      res.writeHead(200, { 'Content-Type': asset.type });
      res.end(asset.bytes);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'POST') throw new SetupError('Method not allowed.', 405);
    if (req.method === 'POST' && (req.headers.origin !== origin || req.headersDistinct.origin?.length !== 1
      || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin'))) throw denied();
    if (path === '/api/bootstrap' && req.method === 'POST') {
      // The one-use fragment ticket itself authorizes the initial exchange.
      const data = await body(req);
      if (!ticket || now() >= ticketExpiry || !equal(data.ticket, ticket)) throw denied();
      ticket = undefined;
      session = { id: randomToken(), csrf: randomToken(), expires: now() + SESSION_MS };
      res.setHeader('Set-Cookie', `${COOKIE}=${session.id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}`);
      respond(res, 200, { csrf: session.csrf });
      return;
    }
    if (!path.startsWith('/api/')) throw new SetupError('Page not found.', 404);
    const active = authenticated(req);
    if (!active) throw new SetupError('Open the setup link printed by the companion.', 401);
    if ((req.headers.origin !== undefined && req.headers.origin !== origin)
      || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) throw denied();
    if (req.method === 'GET') {
      if (path === '/api/status') respond(res, 200, { ...service.status(), csrf: active.csrf });
      else throw new SetupError('Page not found.', 404);
      return;
    }
    if (!equal(req.headers['x-csrf-token'], active.csrf)
      || req.headersDistinct['x-csrf-token']?.length !== 1) throw denied();
    const data = await body(req);
    switch (path) {
      case '/api/engine': await service.setEngine(data.backend, data.model, data.key); break;
      case '/api/preferences': await service.setPreferences(data.webHeadlines); break;
      case '/api/updates/check': service.checkUpdates(); break;
      case '/api/updates/install': service.installUpdate(); break;
      case '/api/updates/dismiss': service.dismissUpdate(data.version); break;
      case '/api/updates/preferences': service.setUpdatePreferences(data.automaticChecks, data.automaticInstall); break;
      case '/api/platform': await service.setBot(data.platform, data.token); break;
      case '/api/reconnect': await service.reconnect(); break;
      case '/api/stickers/sync': service.syncStickers(); break;
      case '/api/pin': await service.regenerate(); break;
      case '/api/manual': await service.manual(data.senderId); break;
      case '/api/unbind':
        if (data.confirm !== true) throw new SetupError('Confirm unbinding first.');
        await service.unbind();
        break;
      case '/api/profile/open':
        respond(res, 200, await service.readProfile(fileName(data.file)));
        return;
      case '/api/profile': {
        const file = fileName(data.file);
        if (typeof data.text !== 'string' || (data.version !== null
          && (typeof data.version !== 'string' || !/^[a-f\d]{64}$/.test(data.version)))) throw new SetupError('Reload the profile before saving.');
        await service.saveProfile(file, data.version, data.text);
        break;
      }
      default: throw new SetupError('Page not found.', 404);
    }
    respond(res, 200, { ok: true });
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, LOOPBACK, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new SetupError('Could not open the local setup page.');
  const local = new URL(`http://${LOOPBACK}:${address.port}`);
  host = local.host;
  origin = local.origin;
  ticketExpiry = now() + TICKET_MS;
  return {
    origin,
    url: `${origin}/#ticket=${initialTicket}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}
