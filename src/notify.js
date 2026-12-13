'use strict';
// Change feed + notifications.
//
// Every user (and the "staff" channel used by the dashboard) has a version
// number. Anything that changes what they see bumps it. Apps call
// GET /api/sync?since=<version>&wait=25, which returns immediately if the version
// moved, or holds the request open until it does. This keeps the rider app,
// driver app and dashboard in step without hammering the server, and works
// over slow mobile connections (a dropped request is simply retried).
//
// Push notifications go through APNs when APNS_KEY_FILE, APNS_KEY_ID,
// APNS_TEAM_ID are set (see DEPLOY.md). Without them, notifications are
// delivered in-app through the sync feed only.

const fs = require('fs');
const http2 = require('http2');
const crypto = require('crypto');
const db = require('./db');

const STAFF = 'staff';
const base = Date.now();
const versions = new Map();
const waiters = new Map();

function version(channel) {
  return versions.get(channel) || base;
}

function bump(...channels) {
  for (const ch of channels.flat()) {
    if (!ch) continue;
    versions.set(ch, Math.max(version(ch) + 1, Date.now()));
    const list = waiters.get(ch);
    if (list) {
      waiters.delete(ch);
      for (const resolve of list) resolve();
    }
  }
}

/** Resolves when `channel` moves past `since`, or after `ms`. */
function waitFor(channel, since, ms) {
  if (version(channel) !== since) return Promise.resolve();
  return new Promise((resolve) => {
    const list = waiters.get(channel) || [];
    let done = false;
    const finish = () => { if (!done) { done = true; clearTimeout(timer); resolve(); } };
    const timer = setTimeout(finish, ms);
    list.push(finish);
    waiters.set(channel, list);
  });
}

// ---- APNs ---------------------------------------------------------------

// The .p8 key comes from a file (APNS_KEY_FILE) or, on hosts without files, straight from
// the APNS_KEY setting (the file's text; "\n" escapes are accepted).
const apnsKeyText = process.env.APNS_KEY ? process.env.APNS_KEY.replace(/\\n/g, '\n') : null;
const apnsConfig = (process.env.APNS_KEY_FILE || apnsKeyText) && process.env.APNS_KEY_ID && process.env.APNS_TEAM_ID
  ? { keyFile: process.env.APNS_KEY_FILE, keyText: apnsKeyText, keyId: process.env.APNS_KEY_ID, teamId: process.env.APNS_TEAM_ID }
  : null;
let apnsJwt = null;

function apnsToken() {
  if (apnsJwt && Date.now() - apnsJwt.at < 40 * 60_000) return apnsJwt.token;
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid: apnsConfig.keyId })).toString('base64url');
  const claims = Buffer.from(JSON.stringify({ iss: apnsConfig.teamId, iat: Math.floor(Date.now() / 1000) })).toString('base64url');
  const key = apnsConfig.keyText || fs.readFileSync(apnsConfig.keyFile, 'utf8');
  const sig = crypto.sign('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  apnsJwt = { token: `${header}.${claims}.${sig}`, at: Date.now() };
  return apnsJwt.token;
}

function sendPush(device, { title, body, rideId, kind }) {
  if (!apnsConfig) return;
  const host = device.sandbox ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
  try {
    const client = http2.connect(host);
    client.on('error', () => client.close());
    const req = client.request({
      ':method': 'POST',
      ':path': `/3/device/${device.token}`,
      authorization: `bearer ${apnsToken()}`,
      'apns-topic': device.bundleId,
      'apns-push-type': 'alert',
    });
    req.setEncoding('utf8');
    let status = 0;
    let reply = '';
    req.on('response', (headers) => {
      status = headers[':status'];
      // 410 = the app was uninstalled; forget the token.
      if (status === 410) db.remove('devices', (d) => d.token === device.token);
    });
    // Apple explains rejections in the body (e.g. BadDeviceToken, InvalidProviderToken).
    req.on('data', (chunk) => { reply += chunk; });
    req.on('end', () => {
      if (status === 200) console.log('APNs delivered', kind, device.bundleId, device.sandbox ? 'sandbox' : 'production');
      else console.error('APNs', status, device.bundleId, reply);
    });
    req.on('end', () => client.close());
    req.on('error', () => client.close());
    // Same tones as the apps: a ring for ride requests, a chime for everything else.
    const sound = kind === 'offer' ? 'ride_request.wav' : 'notify.wav';
    req.end(JSON.stringify({ aps: { alert: { title, body }, sound, 'interruption-level': kind === 'offer' || kind === 'safety' ? 'time-sensitive' : 'active' }, rideId, kind }));
  } catch (err) {
    console.error('APNs error', err.message);
  }
}

/** Stores an in-app notification, wakes the user's sync request, and pushes. */
function notify(userId, { title, body, rideId = null, kind = 'info' }) {
  if (!userId) return;
  db.insert('notifications', { id: db.id('ntf'), userId, title, body, rideId, kind, read: false, at: db.now() });
  // Keep the newest 200 per user.
  const mine = db.data.notifications.filter((n) => n.userId === userId);
  if (mine.length > 200) {
    const drop = new Set(mine.slice(0, mine.length - 200).map((n) => n.id));
    db.data.notifications = db.data.notifications.filter((n) => !drop.has(n.id));
  }
  bump(userId);
  for (const device of db.data.devices.filter((d) => d.userId === userId)) sendPush(device, { title, body, rideId, kind });
}

/** Notifies staff on the dashboard (shown in the alerts list). */
function notifyStaff({ title, body, rideId = null, kind = 'alert' }) {
  db.insert('notifications', { id: db.id('ntf'), userId: STAFF, title, body, rideId, kind, read: false, at: db.now() });
  bump(STAFF);
}

module.exports = { STAFF, version, bump, waitFor, notify, notifyStaff, pushEnabled: !!apnsConfig };
