'use strict';
// Passwords (scrypt), session tokens, and TOTP (RFC 6238) for staff MFA.

const crypto = require('crypto');
const db = require('./db');

const SESSION_DAYS = 30;
const ADMIN_SESSION_HOURS = 12;

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function checkPassword(password, stored) {
  if (!stored || typeof password !== 'string') return false;
  const [, saltHex, hashHex] = stored.split('$');
  const hash = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64);
  return crypto.timingSafeEqual(hash, Buffer.from(hashHex, 'hex'));
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** Creates a session and returns the raw token. Only the hash is stored. */
function createSession(user, { kind = 'session', minutes } = {}) {
  const token = crypto.randomBytes(32).toString('base64url');
  const lifetimeMs = minutes
    ? minutes * 60_000
    : user.role === 'admin' ? ADMIN_SESSION_HOURS * 3_600_000 : SESSION_DAYS * 86_400_000;
  db.insert('sessions', {
    id: sha256(token),
    userId: user.id,
    kind,
    createdAt: db.now(),
    expiresAt: new Date(Date.now() + lifetimeMs).toISOString(),
  });
  return token;
}

function sessionFor(token, kind = 'session') {
  if (!token) return null;
  const s = db.byId('sessions', sha256(token));
  if (!s || s.kind !== kind || Date.parse(s.expiresAt) < Date.now()) return null;
  return s;
}

function endSession(token) {
  const key = sha256(token || '');
  db.remove('sessions', (s) => s.id === key);
}

function endAllSessions(userId) {
  db.remove('sessions', (s) => s.userId === userId);
}

// ---- TOTP ---------------------------------------------------------------

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  const clean = str.replace(/=+$/, '').replace(/\s/g, '').toUpperCase();
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function newTotpSecret() {
  return base32Encode(crypto.randomBytes(20));
}

function totpAt(secret, counter) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', base32Decode(secret)).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(code).padStart(6, '0');
}

function totpNow(secret, time = Date.now()) {
  return totpAt(secret, Math.floor(time / 30_000));
}

/** Accepts the current code and one step either side (clock drift). */
function verifyTotp(secret, code, time = Date.now()) {
  if (!secret || !/^\d{6}$/.test(String(code || ''))) return false;
  const counter = Math.floor(time / 30_000);
  return [-1, 0, 1].some((d) => totpAt(secret, counter + d) === String(code));
}

function otpauthUrl(secret, email) {
  return `otpauth://totp/Vela%20Admin:${encodeURIComponent(email)}?secret=${secret}&issuer=Vela%20Admin`;
}

module.exports = {
  hashPassword, checkPassword, createSession, sessionFor, endSession, endAllSessions,
  newTotpSecret, totpNow, verifyTotp, otpauthUrl, sha256,
};
