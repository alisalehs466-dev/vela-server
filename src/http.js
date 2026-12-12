'use strict';
// Tiny router + helpers on top of node:http (no dependencies to install).

const db = require('./db');
const auth = require('./auth');

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const routes = [];

/** Registers a route. Path params look like /api/rides/:id. */
function route(method, pattern, handler, opts = {}) {
  const keys = [];
  const regex = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, regex, keys, handler, opts });
}

function match(method, pathname) {
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = r.regex.exec(pathname);
    if (m) {
      const params = {};
      r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
      return { route: r, params };
    }
  }
  return null;
}

function send(res, status, body, headers = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(payload);
}

const MAX_BODY = 12 * 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new HttpError(413, 'Upload too large (max 8 MB).')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new HttpError(400, 'Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

/** Caller's IP. Behind a hosting proxy (TRUST_PROXY=1) the real address is the first X-Forwarded-For entry. */
function clientIp(req) {
  if (process.env.TRUST_PROXY === '1') {
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (fwd) return fwd;
  }
  return req.socket.remoteAddress;
}

function bearer(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7) : null;
}

/** Resolves the signed-in user, or null. */
function currentUser(req) {
  const s = auth.sessionFor(bearer(req));
  if (!s) return null;
  const user = db.byId('users', s.userId);
  if (!user || !['active', 'suspended'].includes(user.status)) return null;
  return user;
}

// ---- Login throttling ---------------------------------------------------

const failures = new Map();

function throttle(key) {
  const f = failures.get(key);
  if (f && f.count >= 8 && Date.now() - f.first < 15 * 60_000) {
    throw new HttpError(429, 'Too many attempts. Try again in 15 minutes.');
  }
}

function recordFailure(key) {
  const f = failures.get(key);
  if (!f || Date.now() - f.first > 15 * 60_000) failures.set(key, { count: 1, first: Date.now() });
  else f.count += 1;
}

const clearFailures = (key) => failures.delete(key);

// ---- Idempotency --------------------------------------------------------
// Mutating requests may carry an Idempotency-Key header. The first response
// is stored for 24 h and replayed for any retry with the same key, so a
// request that timed out on a slow network can be safely sent again.

const inFlight = new Set();

function idempotencyKey(req, user, pathname) {
  const k = req.headers['idempotency-key'];
  if (!k || !user || req.method === 'GET') return null;
  return `${user.id}:${req.method}:${pathname}:${String(k).slice(0, 100)}`;
}

function replay(key) {
  return db.find('idempotency', (r) => r.id === key);
}

function remember(key, status, body) {
  if (status >= 500) return;
  db.insert('idempotency', { id: key, status, body, at: db.now() });
  if (db.data.idempotency.length > 5000) {
    const cutoff = Date.now() - 86_400_000;
    db.data.idempotency = db.data.idempotency.filter((r) => Date.parse(r.at) > cutoff);
  }
}

module.exports = {
  HttpError, route, match, send, readBody, clientIp, bearer, currentUser,
  throttle, recordFailure, clearFailures, idempotencyKey, replay, remember, inFlight,
};
