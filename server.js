import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const AUTH_FILE = path.join(DATA_DIR, 'auth.json');
const PORT = Number(process.env.PORT || 8090);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_URL = (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');

const BASIC_USER = process.env.BASIC_AUTH_USER || '';
const BASIC_PASS = process.env.BASIC_AUTH_PASS || '';
const SESSION_COOKIE = 'finance_tracker_session';
const SESSION_TTL_SEC = 60 * 60 * 24 * 30; // 30 days

/* ------------------------------------------------------------------ */
/* logging                                                             */
/* ------------------------------------------------------------------ */

const LOG_LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const LOG_LEVEL_NAME = (process.env.LOG_LEVEL || 'info').toLowerCase();
const LOG_LEVEL = LOG_LEVELS[LOG_LEVEL_NAME] ?? LOG_LEVELS.info;
const LOG_HEALTH = process.env.LOG_HEALTH === 'true';

function formatMeta(meta) {
  if (!meta) return '';
  const parts = [];
  for (const [k, v] of Object.entries(meta)) {
    if (v === undefined || v === null || v === '') continue;
    const text = String(v);
    parts.push(/\s/.test(text) ? `${k}="${text.replace(/"/g, '\\"')}"` : `${k}=${text}`);
  }
  return parts.length ? ` ${parts.join(' ')}` : '';
}

function writeLog(level, message, meta) {
  if (LOG_LEVELS[level] < LOG_LEVEL) return;
  const line = `[${level.toUpperCase()}] ${message}${formatMeta(meta)}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

const log = {
  debug: (msg, meta) => writeLog('debug', msg, meta),
  info: (msg, meta) => writeLog('info', msg, meta),
  warn: (msg, meta) => writeLog('warn', msg, meta),
  error: (msg, meta) => writeLog('error', msg, meta),
};

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
  const addr = req.socket?.remoteAddress || '';
  return addr.replace(/^::ffff:/, '');
}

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
  quickLinks: [],
};

let AUTH = {
  secret: '',
  users: [],
};

/* ------------------------------------------------------------------ */
/* storage                                                             */
/* ------------------------------------------------------------------ */

let writeChain = Promise.resolve();
let authWriteChain = Promise.resolve();

async function loadAuth() {
  try {
    const parsed = JSON.parse(await fsp.readFile(AUTH_FILE, 'utf8'));
    AUTH = {
      secret: typeof parsed?.secret === 'string' && parsed.secret.length >= 32
        ? parsed.secret
        : crypto.randomBytes(32).toString('hex'),
      users: Array.isArray(parsed?.users) ? parsed.users : [],
    };
  } catch (err) {
    if (err.code !== 'ENOENT') log.error('Failed to read auth file', { error: err.message });
    else log.info('Auth file not found, initializing new auth store', { file: AUTH_FILE });
    AUTH = { secret: crypto.randomBytes(32).toString('hex'), users: [] };
    await saveAuth();
  }
}

function saveAuth() {
  const json = JSON.stringify(AUTH, null, 2);
  authWriteChain = authWriteChain
    .then(async () => {
      const tmp = `${AUTH_FILE}.tmp`;
      await fsp.writeFile(tmp, json, 'utf8');
      await fsp.rename(tmp, AUTH_FILE);
    })
    .catch((err) => log.error('Failed to write auth file', { error: err.message }));
  return authWriteChain;
}

async function load() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  await loadAuth();
  try {
    const parsed = JSON.parse(await fsp.readFile(DATA_FILE, 'utf8'));
    S = {
      version: 1,
      settings: { currency: /^[A-Z]{3}$/.test(parsed?.settings?.currency || '') ? parsed.settings.currency : 'USD' },
      cards: Array.isArray(parsed?.cards) ? parsed.cards : [],
      subscriptions: Array.isArray(parsed?.subscriptions) ? parsed.subscriptions : [],
      quickLinks: Array.isArray(parsed?.quickLinks) ? parsed.quickLinks : [],
    };
  } catch (err) {
    if (err.code !== 'ENOENT') log.error('Failed to read data file', { error: err.message });
    else log.info('Data file not found, initializing new data store', { file: DATA_FILE });
    S = { version: 1, settings: { currency: 'USD' }, cards: [], subscriptions: [], quickLinks: [] };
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
    .catch((err) => log.error('Failed to write data file', { error: err.message }));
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

function normalizeQuickLink(input, existing = null, keepId = false) {
  const name = str(input?.name, 60);
  if (!name) throw new HttpError(400, 'Link name is required');

  let rawUrl = str(input?.url, 500);
  if (!rawUrl) throw new HttpError(400, 'Link URL is required');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(rawUrl)) {
    rawUrl = `https://${rawUrl}`;
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new HttpError(400, 'Enter a valid URL (e.g. chase.com)');
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new HttpError(400, 'Only http and https URLs are allowed');
  }

  const id = existing?.id || (keepId ? str(input?.id, 64) : '') || uid();

  return {
    id,
    name,
    url: parsedUrl.href,
    createdAt: existing?.createdAt || new Date().toISOString(),
  };
}

/* ------------------------------------------------------------------ */
/* http helpers                                                        */
/* ------------------------------------------------------------------ */

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

/* ------------------------------------------------------------------ */
/* auth helpers                                                        */
/* ------------------------------------------------------------------ */

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function verifyPassword(password, user) {
  const actual = Buffer.from(hashPassword(password, user.salt), 'hex');
  const expected = Buffer.from(user.hash, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function signSession(user) {
  const payload = Buffer.from(
    JSON.stringify({
      uid: user.id,
      username: user.username,
      exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SEC,
    }),
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', AUTH.secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function getSessionUser(req) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token || typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot === -1) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expectedSig = crypto.createHmac('sha256', AUTH.secret).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data?.uid || !data?.exp || data.exp < Math.floor(Date.now() / 1000)) return null;
    const user = AUTH.users.find((u) => u.id === data.uid);
    return user ? { id: user.id, username: user.username } : null;
  } catch {
    return null;
  }
}

function buildSessionCookie(req, value, maxAge = SESSION_TTL_SEC) {
  const isSecure = req.headers['x-forwarded-proto'] === 'https' || Boolean(req.socket?.encrypted);
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (isSecure) parts.push('Secure');
  return parts.join('; ');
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
  let rel = pathname === '/' || pathname === '/login' ? 'index.html' : pathname.replace(/^\/+/, '');
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) throw new HttpError(403, 'Forbidden');

  let data;
  try {
    data = await fsp.readFile(file);
  } catch {
    if (resource === 'quick-links') {
    if (method === 'POST') {
      const link = normalizeQuickLink(await readJson(req));
      S.quickLinks.push(link);
      await save();
      return sendJson(res, 201, S);
    }
    if (id) {
      const index = S.quickLinks.findIndex((link) => link.id === id);
      if (index === -1) throw new HttpError(404, 'Quick link not found');
      if (method === 'PUT') {
        S.quickLinks[index] = normalizeQuickLink(await readJson(req), S.quickLinks[index]);
        await save();
        return sendJson(res, 200, S);
      }
      if (method === 'DELETE') {
        S.quickLinks.splice(index, 1);
        await save();
        return sendJson(res, 200, S);
      }
    }
  }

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

async function handleAuthApi(req, res, action, method) {
  if (action === 'me' && method === 'GET') {
    const user = getSessionUser(req);
    return sendJson(res, 200, {
      authenticated: Boolean(user),
      hasUsers: AUTH.users.length > 0,
      user,
    });
  }

  if (action === 'register' && method === 'POST') {
    const body = await readJson(req);
    const username = str(body?.username, 80);
    const password = typeof body?.password === 'string' ? body.password : '';
    if (username.length < 2) throw new HttpError(400, 'Enter an email or username (at least 2 characters)');
    if (password.length < 6) throw new HttpError(400, 'Password must be at least 6 characters');
    if (password.length > 128) throw new HttpError(400, 'Password is too long');

    const exists = AUTH.users.some((u) => u.username.toLowerCase() === username.toLowerCase());
    if (exists) throw new HttpError(409, 'An account with that email or username already exists');

    const salt = crypto.randomBytes(16).toString('hex');
    const user = {
      id: uid(),
      username,
      salt,
      hash: hashPassword(password, salt),
      createdAt: new Date().toISOString(),
    };
    AUTH.users.push(user);
    await saveAuth();
    log.info('User registered', { user: user.username, ip: getClientIp(req) });

    const token = signSession(user);
    return sendJson(
      res,
      201,
      { authenticated: true, hasUsers: true, user: { id: user.id, username: user.username } },
      { 'set-cookie': buildSessionCookie(req, token) },
    );
  }

  if (action === 'login' && method === 'POST') {
    const body = await readJson(req);
    const username = str(body?.username, 80);
    const password = typeof body?.password === 'string' ? body.password : '';
    const user = AUTH.users.find((u) => u.username.toLowerCase() === username.toLowerCase());
    if (!user || !verifyPassword(password, user)) {
      log.warn('Login failed', { user: username || '(empty)', ip: getClientIp(req) });
      throw new HttpError(401, 'Invalid email/username or password');
    }

    log.info('User logged in', { user: user.username, ip: getClientIp(req) });
    const token = signSession(user);
    return sendJson(
      res,
      200,
      { authenticated: true, hasUsers: true, user: { id: user.id, username: user.username } },
      { 'set-cookie': buildSessionCookie(req, token) },
    );
  }

  if (action === 'logout' && method === 'POST') {
    const user = getSessionUser(req);
    log.info('User logged out', { user: user?.username || 'anonymous', ip: getClientIp(req) });
    return sendJson(
      res,
      200,
      { ok: true },
      { 'set-cookie': buildSessionCookie(req, '', 0) },
    );
  }

  if (resource === 'quick-links') {
    if (method === 'POST') {
      const link = normalizeQuickLink(await readJson(req));
      S.quickLinks.push(link);
      await save();
      return sendJson(res, 201, S);
    }
    if (id) {
      const index = S.quickLinks.findIndex((link) => link.id === id);
      if (index === -1) throw new HttpError(404, 'Quick link not found');
      if (method === 'PUT') {
        S.quickLinks[index] = normalizeQuickLink(await readJson(req), S.quickLinks[index]);
        await save();
        return sendJson(res, 200, S);
      }
      if (method === 'DELETE') {
        S.quickLinks.splice(index, 1);
        await save();
        return sendJson(res, 200, S);
      }
    }
  }

  throw new HttpError(404, 'Not found');
}

async function handleApi(req, res, url, pathname) {
  const parts = pathname.split('/').filter(Boolean);
  const resource = parts[1] || '';
  const id = parts[2] || '';
  const method = req.method || 'GET';

  if (resource === 'auth') return handleAuthApi(req, res, id, method);

  const sessionUser = getSessionUser(req);
  if (!sessionUser) {
    throw new HttpError(401, 'Authentication required');
  }
  const actor = sessionUser.username;

  if (resource === 'state' && method === 'GET') return sendJson(res, 200, S);

  if (resource === 'export' && method === 'GET') {
    log.info('Backup exported', { user: actor, cards: S.cards.length, subscriptions: S.subscriptions.length, quickLinks: S.quickLinks.length });
    const body = JSON.stringify(S, null, 2);
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': 'attachment; filename="finance-tracker-backup.json"',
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

    const quickLinks = [];
    const linkIds = new Set();
    if (Array.isArray(incoming.quickLinks)) {
      for (const raw of incoming.quickLinks) {
        try {
          const link = normalizeQuickLink(raw, null, true);
          if (linkIds.has(link.id)) link.id = uid();
          linkIds.add(link.id);
          quickLinks.push(link);
        } catch {
          /* skip invalid row */
        }
      }
    }

    const currency =
      incoming.settings && /^[A-Z]{3}$/.test(incoming.settings.currency || '')
        ? incoming.settings.currency
        : S.settings.currency || 'USD';

    S = { version: 1, settings: { currency }, cards, subscriptions, quickLinks };
    await save();
    log.info('Backup imported', { user: actor, currency, cards: cards.length, subscriptions: subscriptions.length, quickLinks: quickLinks.length });
    return sendJson(res, 200, S);
  }

  if (resource === 'settings' && method === 'PUT') {
    const body = await readJson(req);
    if (/^[A-Z]{3}$/.test(body?.currency || '')) S.settings.currency = body.currency;
    await save();
    log.info('Settings updated', { user: actor, currency: S.settings.currency });
    return sendJson(res, 200, S);
  }

  if (resource === 'subscriptions') {
    if (method === 'POST') {
      const sub = normalizeSub(await readJson(req));
      S.subscriptions.push(sub);
      await save();
      log.info('Subscription created', { user: actor, id: sub.id, name: sub.name });
      return sendJson(res, 201, S);
    }
    if (id) {
      const index = S.subscriptions.findIndex((sub) => sub.id === id);
      if (index === -1) throw new HttpError(404, 'Subscription not found');
      if (method === 'PUT') {
        S.subscriptions[index] = normalizeSub(await readJson(req), S.subscriptions[index]);
        await save();
        log.info('Subscription updated', { user: actor, id, name: S.subscriptions[index].name });
        return sendJson(res, 200, S);
      }
      if (method === 'DELETE') {
        const [removed] = S.subscriptions.splice(index, 1);
        await save();
        log.info('Subscription deleted', { user: actor, id, name: removed.name });
        return sendJson(res, 200, S);
      }
    }
  }

  if (resource === 'cards') {
    if (method === 'POST') {
      const card = normalizeCard(await readJson(req));
      S.cards.push(card);
      await save();
      log.info('Card created', { user: actor, id: card.id, name: card.name });
      return sendJson(res, 201, S);
    }
    if (id) {
      const index = S.cards.findIndex((card) => card.id === id);
      if (index === -1) throw new HttpError(404, 'Card not found');
      if (method === 'PUT') {
        S.cards[index] = normalizeCard(await readJson(req), S.cards[index]);
        await save();
        log.info('Card updated', { user: actor, id, name: S.cards[index].name });
        return sendJson(res, 200, S);
      }
      if (method === 'DELETE') {
        const [removed] = S.cards.splice(index, 1);
        for (const sub of S.subscriptions) {
          if (sub.cardId === id) sub.cardId = null;
        }
        await save();
        log.info('Card deleted', { user: actor, id, name: removed.name });
        return sendJson(res, 200, S);
      }
    }
  }

  if (resource === 'quick-links') {
    if (method === 'POST') {
      const link = normalizeQuickLink(await readJson(req));
      S.quickLinks.push(link);
      await save();
      log.info('Quick link created', { user: actor, id: link.id, name: link.name });
      return sendJson(res, 201, S);
    }
    if (id) {
      const index = S.quickLinks.findIndex((link) => link.id === id);
      if (index === -1) throw new HttpError(404, 'Quick link not found');
      if (method === 'PUT') {
        S.quickLinks[index] = normalizeQuickLink(await readJson(req), S.quickLinks[index]);
        await save();
        log.info('Quick link updated', { user: actor, id, name: S.quickLinks[index].name });
        return sendJson(res, 200, S);
      }
      if (method === 'DELETE') {
        const [removed] = S.quickLinks.splice(index, 1);
        await save();
        log.info('Quick link deleted', { user: actor, id, name: removed.name });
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
      'www-authenticate': 'Basic realm="Finance Tracker", charset="UTF-8"',
      'content-type': 'text/plain; charset=utf-8',
    });
    return res.end('Authentication required.\n');
  }

  if (pathname.startsWith('/api/')) return handleApi(req, res, url, pathname);
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
  return serveStatic(res, pathname);
}

const STATIC_ASSET_RE = /\.(css|js|svg|png|ico|webmanifest)$/i;

const server = http.createServer((req, res) => {
  const start = process.hrtime.bigint();
  const method = req.method || 'GET';
  const rawUrl = req.url || '/';
  const pathname = rawUrl.split('?')[0];

  res.on('finish', () => {
    const status = res.statusCode;
    const ms = (Number(process.hrtime.bigint() - start) / 1e6).toFixed(1);
    const isHealth = pathname === '/api/health';
    if (isHealth && status < 400 && !LOG_HEALTH) return;

    const meta = {
      status,
      ms: `${ms}ms`,
      ip: getClientIp(req),
      user: getSessionUser(req)?.username,
    };

    if (status >= 500) log.error(`${method} ${pathname}`, meta);
    else if (status >= 400) log.warn(`${method} ${pathname}`, meta);
    else if (STATIC_ASSET_RE.test(pathname)) log.debug(`${method} ${pathname}`, meta);
    else log.info(`${method} ${pathname}`, meta);
  });

  handle(req, res).catch((err) => {
    if (err instanceof HttpError) {
      if (!res.headersSent) sendJson(res, err.status, { error: err.message });
      else res.end();
      return;
    }
    log.error('Unhandled request error', { method, path: pathname, error: err?.stack || err?.message || String(err) });
    if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
    else res.end();
  });
});

log.info('Starting Finance Tracker', {
  node: process.version,
  env: process.env.NODE_ENV || 'development',
  dataDir: DATA_DIR,
});
await load();
log.info('Loaded data store', {
  cards: S.cards.length,
  subscriptions: S.subscriptions.length,
  quickLinks: S.quickLinks.length,
  users: AUTH.users.length,
  currency: S.settings.currency,
});
function getLocalIp() {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const addr of addrs || []) {
      if (addr.family === 'IPv4' && !addr.internal) return addr.address;
    }
  }
  return '127.0.0.1';
}

server.listen(PORT, HOST, () => {
  const localUrl = `http://${HOST === '0.0.0.0' ? getLocalIp() : HOST}:${PORT}`;
  log.info('Server listening', {
    url: PUBLIC_URL || localUrl,
    ...(PUBLIC_URL ? { container: localUrl } : {}),
    basicAuth: BASIC_USER ? 'enabled' : 'disabled',
    logLevel: LOG_LEVEL_NAME,
  });
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('Shutting down', { signal });

  const forceExit = setTimeout(() => {
    log.warn('Graceful shutdown timed out, forcing exit');
    process.exit(1);
  }, 2500);
  forceExit.unref();

  const closed = new Promise((resolve) => server.close(() => resolve()));
  server.closeIdleConnections?.();

  await Promise.allSettled([writeChain, authWriteChain]);
  server.closeAllConnections?.();
  await closed;

  log.info('Shutdown complete');
  process.exit(0);
}

process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('SIGINT', () => { void shutdown('SIGINT'); });
