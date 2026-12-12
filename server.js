import http from 'node:http';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const PORT = Number(process.env.PORT || 8090);
const HOST = process.env.HOST || '0.0.0.0';

const BASIC_USER = process.env.BASIC_AUTH_USER || '';
const BASIC_PASS = process.env.BASIC_AUTH_PASS || '';

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const uid = () => crypto.randomBytes(8).toString('hex');
const DEFAULT_COLOR = '#8b5cf6';

let S = {
  version: 1,
  settings: { currency: 'USD' },
  cards: [],
  subscriptions: [],
};

/* ------------------------------------------------------------------ */
/* storage                                                             */
/* ------------------------------------------------------------------ */

let writeChain = Promise.resolve();

async function load() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  try {
    const parsed = JSON.parse(await fsp.readFile(DATA_FILE, 'utf8'));
    S = {
      version: 1,
      settings: { currency: /^[A-Z]{3}$/.test(parsed?.settings?.currency || '') ? parsed.settings.currency : 'USD' },
      cards: Array.isArray(parsed?.cards) ? parsed.cards : [],
      subscriptions: Array.isArray(parsed?.subscriptions) ? parsed.subscriptions : [],
    };
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('Could not read data file:', err.message);
    S = { version: 1, settings: { currency: 'USD' }, cards: [], subscriptions: [] };
    await save();
  }
}

function save() {
  const json = JSON.stringify(S, null, 2);
  writeChain = writeChain
    .then(async () => {
      const tmp = `${DATA_FILE}.tmp`;
      await fsp.writeFile(tmp, json, 'utf8');
      await fsp.rename(tmp, DATA_FILE);
    })
    .catch((err) => console.error('Could not write data file:', err.message));
  return writeChain;
}

/* ------------------------------------------------------------------ */
/* validation                                                          */
/* ------------------------------------------------------------------ */

const str = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const isHexColor = (value) => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);

function isIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d;
}

function normalizeCard(input, existing = null, keepId = false) {
  const name = str(input?.name, 40);
  if (!name) throw new HttpError(400, 'Card name is required');
  const last4 = str(input?.last4, 12).replace(/\D/g, '').slice(-4);
  const color = isHexColor(input?.color) ? input.color : '#64748b';
  const issuer = str(input?.issuer, 40);
  const id = existing?.id || (keepId ? str(input?.id, 64) : '') || uid();
  return { id, name, last4, color, issuer };
}

function normalizeSub(input, existing = null, keepId = false) {
  const name = str(input?.name, 80);
  if (!name) throw new HttpError(400, 'Subscription name is required');

  const priceNumber = Number(input?.priceCents);
  const priceCents = Number.isFinite(priceNumber)
    ? Math.min(1_000_000_000, Math.max(0, Math.round(priceNumber)))
    : 0;

  const cycle = input?.cycle === 'yearly' ? 'yearly' : 'monthly';
  const nextRenewal = isIsoDate(input?.nextRenewal) ? input.nextRenewal : null;
  const cardId =
    typeof input?.cardId === 'string' && S.cards.some((card) => card.id === input.cardId)
      ? input.cardId
      : null;

  const id = existing?.id || (keepId ? str(input?.id, 64) : '') || uid();
  const active = input?.active !== false;

  return {
    id,
    name,
    priceCents,
    cycle,
    nextRenewal,
    cardId,
    category: str(input?.category, 40),
    notes: str(input?.notes, 1000),
    color: isHexColor(input?.color) ? input.color : DEFAULT_COLOR,
    active,
    createdAt: existing?.createdAt || new Date().toISOString(),
  };
}

/* ------------------------------------------------------------------ */
/* http helpers                                                        */
/* ------------------------------------------------------------------ */

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJson(req, limit = 1024 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'Request body too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

async function serveStatic(res, pathname) {
  let rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) throw new HttpError(403, 'Forbidden');

  let data;
  try {
    data = await fsp.readFile(file);
  } catch {
    throw new HttpError(404, 'Not found');
  }

  const ext = path.extname(file).toLowerCase();
  const noStore = ext === '.html' || ext === '.js' || ext === '.css' || ext === '.webmanifest';
  const headers = {
    'content-type': MIME[ext] || 'application/octet-stream',
    'cache-control': noStore ? 'no-store, no-cache, must-revalidate, max-age=0' : 'public, max-age=86400',
  };
  if (noStore) {
    headers.pragma = 'no-cache';
    headers.expires = '0';
  }
  res.writeHead(200, headers);
  res.end(data);
}

function isAuthorized(req) {
  if (!BASIC_USER) return true;
  const header = req.headers.authorization || '';
  if (!header.toLowerCase().startsWith('basic ')) return false;
  const given = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const expected = Buffer.from(`${BASIC_USER}:${BASIC_PASS}`);
  const actual = Buffer.from(given);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

/* ------------------------------------------------------------------ */
/* api                                                                 */
/* ------------------------------------------------------------------ */

async function handleApi(req, res, url, pathname) {
  const parts = pathname.split('/').filter(Boolean);
  const resource = parts[1] || '';
  const id = parts[2] || '';
  const method = req.method || 'GET';

  if (resource === 'state' && method === 'GET') return sendJson(res, 200, S);

  if (resource === 'export' && method === 'GET') {
    const body = JSON.stringify(S, null, 2);
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': 'attachment; filename="subscriptions-backup.json"',
      'cache-control': 'no-store',
    });
    return res.end(body);
  }

  if (resource === 'import' && method === 'POST') {
    const body = await readJson(req, 5 * 1024 * 1024);
    const incoming = body && body.state ? body.state : body;
    if (!incoming || !Array.isArray(incoming.cards) || !Array.isArray(incoming.subscriptions)) {
      throw new HttpError(400, 'Invalid backup file');
    }

    const cards = [];
    const cardIds = new Set();
    for (const raw of incoming.cards) {
      try {
        const card = normalizeCard(raw, null, true);
        if (cardIds.has(card.id)) card.id = uid();
        cardIds.add(card.id);
        cards.push(card);
      } catch {
        /* skip invalid row */
      }
    }

    const previousCards = S.cards;
    S.cards = cards;

    const subscriptions = [];
    const subIds = new Set();
    for (const raw of incoming.subscriptions) {
      try {
        const sub = normalizeSub(raw, null, true);
        if (subIds.has(sub.id)) sub.id = uid();
        subIds.add(sub.id);
        subscriptions.push(sub);
      } catch {
        /* skip invalid row */
      }
    }

    S.cards = previousCards;

    const currency =
      incoming.settings && /^[A-Z]{3}$/.test(incoming.settings.currency || '')
        ? incoming.settings.currency
        : S.settings.currency || 'USD';

    S = { version: 1, settings: { currency }, cards, subscriptions };
    await save();
    return sendJson(res, 200, S);
  }

  if (resource === 'settings' && method === 'PUT') {
    const body = await readJson(req);
    if (/^[A-Z]{3}$/.test(body?.currency || '')) S.settings.currency = body.currency;
    await save();
    return sendJson(res, 200, S);
  }

  if (resource === 'subscriptions') {
    if (method === 'POST') {
      const sub = normalizeSub(await readJson(req));
      S.subscriptions.push(sub);
      await save();
      return sendJson(res, 201, S);
    }
    if (id) {
      const index = S.subscriptions.findIndex((sub) => sub.id === id);
      if (index === -1) throw new HttpError(404, 'Subscription not found');
      if (method === 'PUT') {
        S.subscriptions[index] = normalizeSub(await readJson(req), S.subscriptions[index]);
        await save();
        return sendJson(res, 200, S);
      }
      if (method === 'DELETE') {
        S.subscriptions.splice(index, 1);
        await save();
        return sendJson(res, 200, S);
      }
    }
  }

  if (resource === 'cards') {
    if (method === 'POST') {
      const card = normalizeCard(await readJson(req));
      S.cards.push(card);
      await save();
      return sendJson(res, 201, S);
    }
    if (id) {
      const index = S.cards.findIndex((card) => card.id === id);
      if (index === -1) throw new HttpError(404, 'Card not found');
      if (method === 'PUT') {
        S.cards[index] = normalizeCard(await readJson(req), S.cards[index]);
        await save();
        return sendJson(res, 200, S);
      }
      if (method === 'DELETE') {
        S.cards.splice(index, 1);
        for (const sub of S.subscriptions) {
          if (sub.cardId === id) sub.cardId = null;
        }
        await save();
        return sendJson(res, 200, S);
      }
    }
  }

  throw new HttpError(404, 'Not found');
}

/* ------------------------------------------------------------------ */
/* server                                                              */
/* ------------------------------------------------------------------ */

async function handle(req, res) {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    throw new HttpError(400, 'Bad path');
  }

  if (pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, uptime: Math.round(process.uptime()) });
  }

  if (!isAuthorized(req)) {
    res.writeHead(401, {
      'www-authenticate': 'Basic realm="Subscriptions", charset="UTF-8"',
      'content-type': 'text/plain; charset=utf-8',
    });
    return res.end('Authentication required.\n');
  }

  if (pathname.startsWith('/api/')) return handleApi(req, res, url, pathname);
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
  return serveStatic(res, pathname);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    if (err instanceof HttpError) {
      if (!res.headersSent) sendJson(res, err.status, { error: err.message });
      else res.end();
      return;
    }
    console.error(err);
    if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
    else res.end();
  });
});

await load();
server.listen(PORT, HOST, () => {
  console.log(`Subscription tracker listening on http://${HOST}:${PORT}`);
  console.log(`Data directory: ${DATA_DIR}`);
});
