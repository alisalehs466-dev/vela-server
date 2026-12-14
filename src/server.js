'use strict';
// Vela backend: one Node process serves the rider app, driver app, the
// Super Admin dashboard (/), and public trip-sharing pages (/t/<token>).

const fs = require('fs');
const path = require('path');
const http = require('http');
const db = require('./db');

db.load();
// A production server must start with a known super admin login, or the dashboard is locked forever.
if (process.env.NODE_ENV === 'production' && !db.data.meta.seeded) {
  const missing = !process.env.VELA_ADMIN_EMAIL || String(process.env.VELA_ADMIN_PASSWORD || '').length < 12;
  if (missing) {
    console.error('First production start: set VELA_ADMIN_EMAIL and VELA_ADMIN_PASSWORD (12+ characters).');
    process.exit(1);
  }
}
const { seed, addCountryAreas, addReviewAccounts } = require('./seed');
const created = seed();
addCountryAreas();
addReviewAccounts();
// The host's settings are the source of truth for the super admin's MFA key, so it can be
// recovered or rotated there without shell access to the server's disk.
if (process.env.VELA_ADMIN_TOTP_SECRET) {
  const admin = db.byId('users', 'usr_admin');
  if (admin && admin.mfaSecret !== process.env.VELA_ADMIN_TOTP_SECRET) {
    admin.mfaSecret = process.env.VELA_ADMIN_TOTP_SECRET;
    admin.mfaEnabled = true;
    db.saveNow();
  }
}

const H = require('./http');
const rides = require('./rides');
const backup = require('./backup');
require('./api-app');
require('./api-admin');
const { pushEnabled } = require('./notify');

const PORT = Number(process.env.PORT || 4200);
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

if (created && process.env.NODE_ENV !== 'test') {
  // On a host, keep it on the private persistent disk (next to the database), never in the code folder.
  const file = path.join(process.env.VELA_DATA_DIR ? db.DATA_DIR : path.join(__dirname, '..'), 'STAFF-LOGINS.txt');
  fs.writeFileSync(file, [
    'Vela Super Admin dashboard — keep this file private.',
    '',
    `URL:       ${process.env.PUBLIC_URL || `http://localhost:${PORT}`}/admin`,
    `Email:     ${created.adminEmail}`,
    // In production you chose the password yourself, so it is never written to disk.
    `Password:  ${process.env.NODE_ENV === 'production' ? '(the VELA_ADMIN_PASSWORD you set)' : created.adminPassword}`,
    `MFA key:   ${created.adminSecret}`,
    '           Add this key to an authenticator app (Google Authenticator, 1Password,',
    '           Microsoft Authenticator…) as a time-based code, or run `npm run mfa-code`.',
    '',
    created.demoPassword ? `Demo apps: rider@vela.test and driver@vela.test, password ${created.demoPassword}` : '',
  ].join('\n'), { mode: 0o600 });
  console.log(`First run: staff login written to ${file}`);
}

H.route('GET', '/api/health', async () => ({ ok: true, time: db.now(), push: pushEnabled }));

// Map tiles for the dashboard and the trip-share page. CARTO's free basemaps are fine for
// testing; for production traffic set MAP_TILE_URL to a provider you have a plan with
// (MapTiler, Stadia, Mapbox…), key included. See DEPLOY.md, "Maps".
const TILES = {
  url: process.env.MAP_TILE_URL || 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png',
  options: {
    subdomains: process.env.MAP_TILE_SUBDOMAINS || 'abcd',
    maxZoom: 19,
    attribution: process.env.MAP_TILE_ATTRIBUTION || '&copy; OpenStreetMap contributors &copy; CARTO',
  },
};
// The tile host, for the Content-Security-Policy ("{s}.example.com" becomes "*.example.com").
const TILE_HOST = (/^https:\/\/([^/]+)/.exec(TILES.url) || [, ''])[1].replace(/\{s\}/g, '*');
const MAP_CONFIG_JS = `window.VELA_TILES = ${JSON.stringify(TILES)};\n`;

const TYPES = { '.txt': 'text/plain; charset=utf-8', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy': `default-src 'self'; img-src 'self' data: blob:${TILE_HOST ? ` https://${TILE_HOST}` : ''}; style-src 'self' 'unsafe-inline'; connect-src 'self'`,
  // Production is always served over HTTPS: tell browsers never to use plain HTTP for it.
  ...(process.env.NODE_ENV === 'production' ? { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' } : {}),
};

function serveFile(res, file, cache = 'no-cache') {
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': cache, ...SECURITY_HEADERS });
    res.end(buf);
  });
}

async function handleApi(req, res, url) {
  const found = H.match(req.method, url.pathname);
  if (!found) return H.send(res, 404, { error: 'Not found' });
  const token = H.bearer(req);
  const user = H.currentUser(req);
  if (user && user.role === 'driver') {
    const d = db.find('drivers', (x) => x.userId === user.id);
    if (d) d.lastSeenAt = db.now();
  }
  const idemKey = H.idempotencyKey(req, user, url.pathname);
  if (idemKey) {
    const prior = H.replay(idemKey);
    if (prior) return H.send(res, prior.status, prior.body, { 'Idempotent-Replay': 'true' });
    if (H.inFlight.has(idemKey)) return H.send(res, 409, { error: 'This request is already being processed. Please wait.' });
    H.inFlight.add(idemKey);
  }
  let status = 200;
  let body;
  try {
    const reqBody = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) ? await H.readBody(req) : {};
    const query = Object.fromEntries(url.searchParams);
    body = await found.route.handler({ req, res, params: found.params, query, body: reqBody, user, token });
    if (body === undefined) return; // handler wrote the response itself (files, CSV, closed long-poll)
  } catch (err) {
    status = err.status || 500;
    body = { error: status === 500 ? 'Something went wrong on our side. Please try again.' : err.message };
    if (status === 500) console.error(req.method, url.pathname, err);
  } finally {
    if (idemKey) H.inFlight.delete(idemKey);
  }
  if (idemKey) H.remember(idemKey, status, body);
  if (!res.writableEnded) H.send(res, status, body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, url).catch((err) => { console.error(err); if (!res.writableEnded) H.send(res, 500, { error: 'Server error' }); });
    return;
  }
  const photo = /^\/photos\/([0-9a-f]{32})\.jpg$/.exec(url.pathname);
  if (photo) {
    // Only profile photos are public. Driver documents (licence, insurance…) go through the staff-only /api/admin/files.
    if (!db.find('users', (u) => u.photoKey === photo[1])) { res.writeHead(404); res.end('Not found'); return; }
    return serveFile(res, path.join(db.DATA_DIR, 'uploads', `${photo[1]}.jpg`), 'public, max-age=86400');
  }
  if (url.pathname === '/map-config.js') {
    res.writeHead(200, { 'Content-Type': TYPES['.js'], 'Cache-Control': 'no-cache', ...SECURITY_HEADERS });
    res.end(MAP_CONFIG_JS);
    return;
  }
  if (/^\/t\/[\w-]+$/.test(url.pathname)) return serveFile(res, path.join(PUBLIC_DIR, 'track.html'));
  // Public company website, and the staff dashboard at /admin.
  const PAGES = { '/': 'site/index.html', '/privacy': 'site/privacy.html', '/terms': 'site/terms.html', '/admin': 'index.html' };
  if (url.pathname === '/admin/' || url.pathname === '/index.html') { res.writeHead(301, { Location: '/admin' }); res.end(); return; }
  if (PAGES[url.pathname]) return serveFile(res, path.join(PUBLIC_DIR, PAGES[url.pathname]));
  const rel = path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, '');
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end(); return; }
  serveFile(res, file, rel.startsWith('/vendor/') ? 'public, max-age=604800' : 'no-cache');
});

// Long-poll requests stay open up to 25 s.
server.requestTimeout = 60_000;
server.keepAliveTimeout = 30_000;

const timer = setInterval(() => {
  try { rides.tick(); } catch (err) { console.error('tick', err); }
}, 1000);

// Daily database snapshot (see backup.js); checked hourly so a restart never skips a day.
const runBackup = () => { try { backup.daily(); } catch (err) { console.error('backup', err); } };
runBackup();
const backupTimer = setInterval(runBackup, 60 * 60_000);

server.listen(PORT, () => console.log(`Vela backend on http://localhost:${PORT}`));

function shutdown() {
  clearInterval(timer);
  clearInterval(backupTimer);
  db.saveNow();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

module.exports = server;
