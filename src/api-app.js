'use strict';
// API used by the two mobile apps: accounts, quotes, rides, chat, support,
// driver onboarding, going online, offers and trip steps.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./db');
const auth = require('./auth');
const geo = require('./geo');
const places = require('./places');
const pricing = require('./pricing');
const payments = require('./payments');
const rides = require('./rides');
const views = require('./views');
const { notify, notifyStaff, bump, version, waitFor, STAFF } = require('./notify');
const { route, HttpError, throttle, recordFailure, clearFailures, clientIp } = require('./http');

const PUBLIC_URL = () => process.env.PUBLIC_URL || '';

// ---- helpers ------------------------------------------------------------

function need(user, role) {
  if (!user) throw new HttpError(401, 'Please sign in.');
  if (role && user.role !== role) throw new HttpError(403, 'This account can’t use this app.');
  if (user.status === 'suspended') throw new HttpError(403, 'Your account is suspended. Contact support@vela.example.');
  return user;
}

const emailOk = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e || '');
const clean = (s, max = 120) => String(s || '').trim().slice(0, max);

function point(p, label) {
  const lat = Number(p && p.lat), lng = Number(p && p.lng);
  if (!geo.validPoint({ lat, lng })) throw new HttpError(422, `Choose a ${label} location.`);
  return { lat, lng, address: clean(p.address, 200) || `${lat.toFixed(5)}, ${lng.toFixed(5)}`, name: clean(p.name, 100) || null };
}

/** Saves a base64 JPEG/PNG upload and returns its key. */
function saveImage(b64) {
  const buf = Buffer.from(String(b64 || '').replace(/^data:image\/\w+;base64,/, ''), 'base64');
  if (buf.length < 100) throw new HttpError(422, 'That photo couldn’t be read.');
  if (buf.length > 8 * 1024 * 1024) throw new HttpError(413, 'Photo is too large (max 8 MB).');
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8;
  const isPng = buf[0] === 0x89 && buf[1] === 0x50;
  if (!isJpeg && !isPng) throw new HttpError(422, 'Upload a JPEG or PNG photo.');
  const key = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(path.join(db.DATA_DIR, 'uploads', `${key}.jpg`), buf);
  return key;
}

function rideForRider(user, id) {
  const ride = db.byId('rides', id);
  if (!ride || ride.riderId !== user.id) throw new HttpError(404, 'Ride not found.');
  return ride;
}

function rideForParticipant(user, id) {
  const ride = db.byId('rides', id);
  if (!ride || (ride.riderId !== user.id && ride.driverId !== user.id)) throw new HttpError(404, 'Ride not found.');
  return ride;
}

const driverOf = (user) => db.find('drivers', (d) => d.userId === user.id);

// ---- website ------------------------------------------------------------

// Contact form on vela-sas.com. Messages appear in the dashboard's alerts.
// Limited to 8 per IP per 15 minutes; the hidden "website" field catches bots.
route('POST', '/api/public/contact', async ({ body, req }) => {
  const limitKey = `contact|${clientIp(req)}`;
  throttle(limitKey);
  recordFailure(limitKey);
  if (clean(body.website)) return { ok: true };
  const name = clean(body.name, 80);
  const email = clean(body.email, 120).toLowerCase();
  const topic = ['rider', 'driver', 'business', 'press', 'other'].includes(body.topic) ? body.topic : 'other';
  const message = clean(body.message, 1500);
  if (name.length < 2) throw new HttpError(422, 'Enter your name.');
  if (!emailOk(email)) throw new HttpError(422, 'Enter a valid email address.');
  if (message.length < 10) throw new HttpError(422, 'Write a short message (at least 10 characters).');
  notifyStaff({ title: `Website message (${topic})`, body: `${name} <${email}>: ${message}`, kind: 'support' });
  return { ok: true };
});

// ---- accounts -----------------------------------------------------------

route('POST', '/api/auth/signup', async ({ body, req }) => {
  // Every sign-up counts toward the per-IP limit (8 per 15 minutes), so bots can't mass-create accounts.
  const limitKey = `signup|${clientIp(req)}`;
  throttle(limitKey);
  recordFailure(limitKey);
  const role = body.role === 'driver' ? 'driver' : 'rider';
  const name = clean(body.name, 80);
  const email = clean(body.email, 120).toLowerCase();
  const phone = clean(body.phone, 30);
  if (name.length < 2) throw new HttpError(422, 'Enter your full name.');
  if (!emailOk(email)) throw new HttpError(422, 'Enter a valid email address.');
  if (phone.replace(/\D/g, '').length < 7) throw new HttpError(422, 'Enter a valid mobile number.');
  if (String(body.password || '').length < 8) throw new HttpError(422, 'Use a password with at least 8 characters.');
  if (db.find('users', (u) => u.email === email && u.status !== 'deleted')) throw new HttpError(409, 'An account with this email already exists. Sign in instead.');
  const user = db.insert('users', {
    id: db.id('usr'), role, name, email, phone, passwordHash: auth.hashPassword(body.password),
    status: 'active', ratingSum: 0, ratingCount: 0, createdAt: db.now(), signupIp: clientIp(req),
  });
  if (role === 'driver') {
    db.insert('drivers', {
      userId: user.id, status: 'applying', online: false, documents: [], vehicleId: null, license: null,
      insurance: null, location: null, lastSeenAt: db.now(), tripCount: 0, createdAt: db.now(),
    });
  }
  bump(STAFF);
  return { token: auth.createSession(user), user: views.me(user) };
});

route('POST', '/api/auth/login', async ({ body, req }) => {
  const email = clean(body.email || body.login, 120).toLowerCase();
  const key = `${email}|${clientIp(req)}`;
  throttle(key);
  const user = db.find('users', (u) => u.email === email && u.status !== 'deleted' && u.role !== 'admin');
  if (!user || !auth.checkPassword(body.password, user.passwordHash)) {
    recordFailure(key);
    throw new HttpError(401, 'Email or password is incorrect.');
  }
  const app = body.app === 'driver' ? 'driver' : 'rider';
  if (user.role !== app) {
    throw new HttpError(403, app === 'driver' ? 'This is a rider account. Use the Vela app, or sign up to drive.' : 'This is a driver account. Use the Vela Driver app.');
  }
  if (user.status === 'deactivated') throw new HttpError(403, 'This account has been deactivated. Contact support@vela.example.');
  clearFailures(key);
  return { token: auth.createSession(user), user: views.me(user) };
});

route('POST', '/api/auth/logout', async ({ token, user }) => {
  if (user) db.remove('devices', (d) => d.sessionHash === auth.sha256(token || ''));
  auth.endSession(token);
  return { ok: true };
});

route('GET', '/api/me', async ({ user }) => ({ user: views.me(need(user)) }));

route('PATCH', '/api/me', async ({ user, body }) => {
  need(user);
  if (body.name !== undefined) {
    if (clean(body.name).length < 2) throw new HttpError(422, 'Enter your full name.');
    user.name = clean(body.name, 80);
  }
  if (body.phone !== undefined) user.phone = clean(body.phone, 30);
  db.save();
  return { user: views.me(user) };
});

route('PUT', '/api/me/photo', async ({ user, body }) => {
  need(user);
  user.photoKey = saveImage(body.image);
  db.save();
  return { user: views.me(user) };
});

/** Self-service account deletion. Trip and payment records are kept (anonymized). */
route('DELETE', '/api/me', async ({ user, token }) => {
  need(user);
  if (user.role === 'rider' && rides.activeRideForRider(user.id)) throw new HttpError(409, 'Finish or cancel your current ride first.');
  if (user.role === 'driver' && rides.activeRideForDriver(user.id)) throw new HttpError(409, 'Finish your current trip first.');
  if (rides.outstandingBalance(user.id) > 0) throw new HttpError(409, 'Please pay your outstanding balance first.');
  anonymize(user);
  auth.endSession(token);
  return { ok: true };
});

function anonymize(user) {
  user.status = 'deleted';
  user.name = 'Deleted user';
  user.email = `deleted+${user.id}@vela.invalid`;
  user.phone = null;
  user.photoKey = null;
  user.passwordHash = null;
  user.deletedAt = db.now();
  db.remove('paymentMethods', (m) => m.userId === user.id);
  db.remove('devices', (d) => d.userId === user.id);
  auth.endAllSessions(user.id);
  const d = db.find('drivers', (x) => x.userId === user.id);
  if (d) { d.online = false; d.status = 'deactivated'; }
  db.save();
  bump(STAFF);
}

route('POST', '/api/devices', async ({ user, body, token }) => {
  need(user);
  const tokenHex = clean(body.token, 200);
  if (!/^[0-9a-f]{32,200}$/i.test(tokenHex)) throw new HttpError(422, 'Invalid device token.');
  db.remove('devices', (d) => d.token === tokenHex);
  db.insert('devices', { id: db.id('dev'), userId: user.id, token: tokenHex, bundleId: clean(body.bundleId, 100),
    sandbox: !!body.sandbox, sessionHash: auth.sha256(token), at: db.now() });
  console.log('Push device registered', user.role, clean(body.bundleId, 100), body.sandbox ? 'sandbox' : 'production');
  return { ok: true };
});

// ---- sync (long poll) ---------------------------------------------------

route('GET', '/api/sync', async ({ user, query, req }) => {
  need(user);
  const since = Number(query.since || 0);
  const wait = Math.min(Number(query.wait || 0), 25) * 1000;
  if (wait > 0) {
    let closed = false;
    req.on('close', () => { closed = true; });
    await waitFor(user.id, since, wait);
    if (closed) return undefined;
  }
  if (user.role === 'driver') {
    const d = driverOf(user);
    d.lastSeenAt = db.now();
  }
  return syncPayload(user);
});

function syncPayload(user) {
  const notes = db.data.notifications.filter((n) => n.userId === user.id && !n.read).slice(-20);
  const out = { version: version(user.id), notifications: notes, serverTime: db.now() };
  if (user.role === 'rider') {
    const active = rides.activeRideForRider(user.id);
    // Show the most recent ride that just ended so the app can show "Ride complete" / rating.
    // A ride whose "Are you okay?" check is still open stays until the rider answers it.
    const awaitingAnswer = (r) => r.safetyCheck && r.safetyCheck.status === 'pending';
    const recent = active || db.data.rides
      .filter((r) => r.riderId === user.id && ['completed', 'canceled', 'no_drivers'].includes(r.status)
        && ((Date.now() - Date.parse(r.updatedAt) < 10 * 60_000 && !r.riderDismissed) || awaitingAnswer(r)))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
    out.ride = recent ? views.riderRide(recent) : null;
    out.outstandingCents = rides.outstandingBalance(user.id);
  } else {
    const d = driverOf(user);
    const active = rides.activeRideForDriver(user.id);
    const offer = rides.pendingOfferForDriver(user.id);
    out.driver = driverState(user, d);
    out.ride = active ? views.driverRide(active, user.id) : null;
    out.offer = offer ? views.offerView(offer.ride, offer.offer) : null;
  }
  return out;
}

function driverState(user, d) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const todays = db.data.rides.filter((r) => r.driverId === user.id && r.earnings && Date.parse(r.completedAt || r.updatedAt) >= today.getTime());
  return {
    status: d.status,
    online: !!d.online,
    blockers: rides.onlineBlockers(d),
    todayEarningsCents: todays.reduce((s, r) => s + r.earnings.driverCents, 0),
    todayTrips: todays.filter((r) => r.status === 'completed').length,
  };
}

route('POST', '/api/notifications/read', async ({ user, body }) => {
  need(user);
  const ids = new Set(Array.isArray(body.ids) ? body.ids : []);
  for (const n of db.data.notifications) if (n.userId === user.id && (ids.size === 0 || ids.has(n.id))) n.read = true;
  db.save();
  return { ok: true };
});

// ---- map + quotes -------------------------------------------------------

/** Approximate positions of free cars near a point (no identities). */
// Road directions for the apps where Apple Maps has none (Djibouti, Ethiopia, Somalia).
// Signed-in users only, so the routing service can't be used by others through us.
route('GET', '/api/directions', async ({ user, query }) => {
  need(user);
  const [fLat, fLng] = String(query.from || '').split(',').map(Number);
  const [tLat, tLng] = String(query.to || '').split(',').map(Number);
  const from = { lat: fLat, lng: fLng };
  const to = { lat: tLat, lng: tLng };
  if (!geo.validPoint(from) || !geo.validPoint(to)) throw new HttpError(422, 'Invalid points.');
  if (geo.haversine(from, to) > 300_000) throw new HttpError(422, 'Too far for directions.');
  // Only where Vela operates, so nobody can use the paid Google key for other places.
  if (!geo.areaFor(from) || !geo.areaFor(to)) throw new HttpError(422, 'Vela isn’t available here yet.');
  searchLimit(user);
  const lang = /^[a-z]{2}$/.test(String(query.lang || '')) ? query.lang : 'en';
  const d = await geo.directions(from, to, lang);
  if (!d) throw new HttpError(503, 'Directions are unavailable right now.');
  return d;
});

// Place search (Google Places). Each user gets up to 120 searches a minute, which
// covers fast typing but stops runaway use of the paid Google key.
const searchCounts = new Map();
function searchLimit(user) {
  const now = Date.now();
  const c = searchCounts.get(user.id);
  if (!c || now - c.start > 60_000) { searchCounts.set(user.id, { start: now, n: 1 }); return; }
  if (++c.n > 120) throw new HttpError(429, 'Too many searches. Wait a moment and try again.');
}

route('GET', '/api/places/autocomplete', async ({ user, query }) => {
  need(user);
  if (!places.enabled()) throw new HttpError(503, 'Place search is unavailable.');
  searchLimit(user);
  const q = clean(query.q, 120);
  if (q.length < 2) return { results: [] };
  const near = { lat: Number(query.lat), lng: Number(query.lng) };
  const lang = /^[a-z]{2}$/.test(String(query.lang || '')) ? query.lang : 'en';
  const results = await places.autocomplete(q, geo.validPoint(near) ? near : null, lang, clean(query.session, 64));
  if (!results) throw new HttpError(503, 'Place search is unavailable right now.');
  return { results };
});

route('GET', '/api/places/details', async ({ user, query }) => {
  need(user);
  if (!places.enabled()) throw new HttpError(503, 'Place search is unavailable.');
  searchLimit(user);
  const lang = /^[a-z]{2}$/.test(String(query.lang || '')) ? query.lang : 'en';
  const place = await places.details(String(query.id || ''), lang, clean(query.session, 64));
  if (!place) throw new HttpError(404, 'Couldn’t find that place.');
  return { place };
});

route('GET', '/api/drivers/nearby', async ({ query }) => {
  const p = { lat: Number(query.lat), lng: Number(query.lng) };
  if (!geo.validPoint(p)) return { cars: [] };
  const cars = db.data.drivers
    .filter((d) => d.online && d.location && Date.now() - Date.parse(d.location.at) < 60_000 && !rides.activeRideForDriver(d.userId))
    .filter((d) => geo.haversine(d.location, p) < 8000)
    .slice(0, 15)
    .map((d) => ({ lat: Math.round(d.location.lat * 2000) / 2000, lng: Math.round(d.location.lng * 2000) / 2000, heading: d.location.heading }));
  return { cars };
});

route('GET', '/api/service-areas', async () => ({
  areas: db.data.serviceAreas.filter((a) => a.active).map((a) => ({ id: a.id, name: a.name, center: a.center, radiusKm: a.radiusKm, currency: a.currency })),
}));

route('POST', '/api/quotes', async ({ user, body }) => {
  const pickup = point(body.pickup, 'pickup');
  const dropoff = point(body.dropoff, 'destination');
  const result = await pricing.createQuote({ pickup, dropoff, userId: user && user.id, nearestEtaFor: rides.nearestEtaFor });
  if (result.error) throw new HttpError(result.status, result.error);
  const q = result.quote;
  return {
    quote: {
      id: q.id, expiresAt: q.expiresAt, currency: q.currency, units: pricing.unitsFor(db.byId('serviceAreas', q.areaId)), pickup: q.pickup, dropoff: q.dropoff,
      distanceM: q.distanceM, durationS: q.durationS, path: q.path, routeSource: q.routeSource, options: q.options,
    },
  };
});

// ---- payment methods ----------------------------------------------------

const methodView = (m) => ({ id: m.id, type: m.type || 'card', brand: m.brand, label: payments.label(m), last4: m.last4 || null, expMonth: m.expMonth || null, expYear: m.expYear || null, email: m.email || null, isDefault: !!m.isDefault });

route('GET', '/api/payment-methods', async ({ user }) => {
  need(user, 'rider');
  let mine = db.filter('paymentMethods', (m) => m.userId === user.id && payments.allows(m.type));
  if (payments.CASH_ONLY && !mine.length) {
    // Cash only: every rider can pay cash, so they never have to add a method before booking.
    db.insert('paymentMethods', { id: db.id('pm'), ...payments.linkWallet({ type: 'cash' }), userId: user.id, isDefault: true, createdAt: db.now() });
    mine = db.filter('paymentMethods', (m) => m.userId === user.id && payments.allows(m.type));
  }
  // A default that's no longer allowed (e.g. a sandbox card) is hidden, so the first allowed one stands in.
  const methods = mine.map(methodView);
  if (methods.length && !methods.some((m) => m.isDefault)) methods[0].isDefault = true;
  return { methods, provider: payments.PROVIDER, allowedTypes: payments.ALLOWED_TYPES };
});

route('POST', '/api/payment-methods', async ({ user, body }) => {
  need(user, 'rider');
  const type = body.type || 'card';
  if (!payments.allows(type)) throw new HttpError(422, 'Vela takes cash only for now.');
  const mine = db.filter('paymentMethods', (m) => m.userId === user.id);
  if (mine.length >= 8) throw new HttpError(422, 'You can save up to 8 payment methods.');
  let fields;
  if (type === 'card') {
    const card = payments.tokenizeCard(body);
    if (card.error) throw new HttpError(422, card.error);
    const dup = mine.find((m) => (m.type || 'card') === 'card' && m.last4 === card.last4 && m.expMonth === card.expMonth && m.expYear === card.expYear && m.brand === card.brand);
    if (dup) return { method: methodView(dup) };
    fields = { id: card.token, type: 'card', brand: card.brand, last4: card.last4, expMonth: card.expMonth, expYear: card.expYear, sandboxBehavior: card.sandboxBehavior };
  } else {
    const w = payments.linkWallet(body);
    if (w.error) throw new HttpError(422, w.error);
    const dup = mine.find((m) => m.type === w.type && (m.email || null) === (w.email || null));
    if (dup) return { method: methodView(dup) };
    fields = { id: db.id('pm'), ...w };
  }
  if (body.makeDefault || !mine.length) mine.forEach((m) => { m.isDefault = false; });
  const m = db.insert('paymentMethods', { ...fields, userId: user.id, isDefault: !!body.makeDefault || !mine.length, createdAt: db.now() });
  return { method: methodView(m) };
});

route('POST', '/api/payment-methods/:id/default', async ({ user, params }) => {
  need(user, 'rider');
  const mine = db.filter('paymentMethods', (m) => m.userId === user.id);
  if (!mine.find((m) => m.id === params.id)) throw new HttpError(404, 'Card not found.');
  mine.forEach((m) => { m.isDefault = m.id === params.id; });
  db.save();
  return { ok: true };
});

route('DELETE', '/api/payment-methods/:id', async ({ user, params }) => {
  need(user, 'rider');
  const active = rides.activeRideForRider(user.id);
  if (active && active.payment.methodId === params.id) throw new HttpError(409, 'This card is being used for your current ride.');
  db.remove('paymentMethods', (m) => m.id === params.id && m.userId === user.id);
  const mine = db.filter('paymentMethods', (m) => m.userId === user.id);
  if (mine.length && !mine.some((m) => m.isDefault)) { mine[0].isDefault = true; db.save(); }
  return { ok: true };
});

// ---- rides (rider) ------------------------------------------------------

route('POST', '/api/rides', async ({ user, body, req }) => {
  need(user, 'rider');
  const ride = rides.requestRide(user, {
    quoteId: body.quoteId, optionId: body.optionId, paymentMethodId: body.paymentMethodId, note: body.note,
    clientKey: req.headers['idempotency-key'] || body.clientKey,
  });
  return { ride: views.riderRide(ride) };
});

route('GET', '/api/rides', async ({ user, query }) => {
  need(user);
  const field = user.role === 'driver' ? 'driverId' : 'riderId';
  const list = db.data.rides
    .filter((r) => r[field] === user.id && !rides.ACTIVE.includes(r.status))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, Math.min(Number(query.limit || 50), 200));
  return { rides: list.map((r) => (user.role === 'driver' ? views.driverRide(r, user.id) : views.riderRide(r))) };
});

route('GET', '/api/rides/:id', async ({ user, params }) => {
  need(user);
  const ride = rideForParticipant(user, params.id);
  return { ride: user.role === 'driver' ? views.driverRide(ride, user.id) : views.riderRide(ride) };
});

route('POST', '/api/rides/:id/cancel', async ({ user, params, body }) => {
  need(user, 'rider');
  return { ride: views.riderRide(rides.riderCancel(user, params.id, body.reason)) };
});

route('POST', '/api/rides/:id/update', async ({ user, params, body }) => {
  need(user, 'rider');
  const ride = await rides.changeRide(user, params.id, {
    pickup: body.pickup ? point(body.pickup, 'pickup') : null,
    dropoff: body.dropoff ? point(body.dropoff, 'destination') : null,
    note: body.note,
  });
  return { ride: views.riderRide(ride) };
});

route('POST', '/api/rides/:id/dismiss', async ({ user, params }) => {
  need(user, 'rider');
  const ride = rideForRider(user, params.id);
  ride.riderDismissed = true;
  db.save();
  bump(user.id);
  return { ok: true };
});

/** Rider's answer to "Is everything OK?": { answer: "ok" | "help" }. */
route('POST', '/api/rides/:id/safety-check', async ({ user, params, body }) => {
  need(user, 'rider');
  const ride = rideForRider(user, params.id);
  const check = ride.safetyCheck;
  if (!check || check.status !== 'pending') return { ride: views.riderRide(ride) };
  const help = body.answer === 'help';
  await rides.answerSafetyCheck(ride, help ? 'help' : 'ok');
  if (help) {
    const d = db.find('drivers', (x) => x.userId === ride.driverId);
    openCase(user, {
      subject: 'Rider asked for help during a trip', category: 'safety', rideId: ride.id, priority: 'urgent',
      text: `${{ off_route: 'The car went well off its route.', paused: 'The driver paused the trip before the drop-off.', ended_early: 'The driver ended the trip before the drop-off.' }[check.reason] || 'Safety check.'} The rider answered the safety check asking for help.${clean(body.text, 1000) ? ` Rider: “${clean(body.text, 1000)}”` : ''}`,
      location: d && d.location ? { lat: d.location.lat, lng: d.location.lng } : null,
    });
  }
  return { ride: views.riderRide(ride) };
});

route('POST', '/api/rides/:id/pay', async ({ user, params, body }) => {
  need(user, 'rider');
  return { ride: views.riderRide(rides.payOutstanding(user, params.id, body.paymentMethodId)) };
});

route('POST', '/api/rides/:id/rate', async ({ user, params, body }) => {
  need(user);
  const ride = rideForParticipant(user, params.id);
  if (ride.status !== 'completed') throw new HttpError(409, 'You can rate a ride after it’s complete.');
  const stars = Math.round(Number(body.stars));
  if (!(stars >= 1 && stars <= 5)) throw new HttpError(422, 'Choose 1 to 5 stars.');
  const isRider = ride.riderId === user.id;
  const slot = isRider ? 'byRider' : 'byDriver';
  if (ride.ratings[slot]) return { ok: true };
  ride.ratings[slot] = { stars, comment: clean(body.comment, 500) || null, tags: Array.isArray(body.tags) ? body.tags.slice(0, 6).map((t) => clean(t, 40)) : [], at: db.now() };
  const target = db.byId('users', isRider ? ride.driverId : ride.riderId);
  if (target) { target.ratingSum += stars; target.ratingCount += 1; }
  if (isRider && stars <= 2) {
    notifyStaff({ title: 'Low rating', body: `${stars}★ for driver ${target ? target.name : ''} on ride ${ride.id.slice(-6)}${ride.ratings[slot].comment ? `: “${ride.ratings[slot].comment}”` : ''}`, rideId: ride.id, kind: 'quality' });
  }
  db.save();
  bump(STAFF);
  return { ok: true };
});

route('GET', '/api/rides/:id/receipt', async ({ user, params }) => {
  need(user, 'rider');
  return { receipt: views.receipt(rideForRider(user, params.id)) };
});

route('POST', '/api/rides/:id/share', async ({ user, params }) => {
  need(user, 'rider');
  const ride = rideForRider(user, params.id);
  return { url: `${PUBLIC_URL()}/t/${ride.shareToken}`, path: `/t/${ride.shareToken}` };
});

// ---- protected in-app chat ---------------------------------------------

route('GET', '/api/rides/:id/messages', async ({ user, params }) => {
  need(user);
  const ride = rideForParticipant(user, params.id);
  const list = db.data.messages.filter((m) => m.rideId === ride.id);
  let changed = false;
  for (const m of list) {
    if (m.fromUserId !== user.id && !(m.readBy || []).includes(user.id)) { m.readBy = [...(m.readBy || []), user.id]; changed = true; }
  }
  if (changed) { db.save(); bump(ride.riderId, ride.driverId); }
  return { messages: list.map((m) => views.message(m, user.id)) };
});

route('POST', '/api/rides/:id/messages', async ({ user, params, body, req }) => {
  need(user);
  const ride = rideForParticipant(user, params.id);
  const open = ['accepted', 'arrived', 'in_progress'].includes(ride.status)
    || (ride.completedAt && Date.now() - Date.parse(ride.completedAt) < 3_600_000);
  if (!open || !ride.driverId) throw new HttpError(409, 'Chat is available while your ride is active and for an hour after.');
  const text = clean(body.text, 500);
  if (!text) throw new HttpError(422, 'Type a message.');
  const clientId = clean(req.headers['idempotency-key'] || body.clientId, 100) || null;
  const prior = clientId && db.find('messages', (m) => m.clientId === clientId && m.fromUserId === user.id);
  if (prior) return { message: views.message(prior, user.id) };
  const fromRole = ride.riderId === user.id ? 'rider' : 'driver';
  const m = db.insert('messages', { id: db.id('msg'), rideId: ride.id, fromUserId: user.id, fromRole, text, at: db.now(), clientId, readBy: [] });
  ride.version = (ride.version || 0) + 1;
  const other = fromRole === 'rider' ? ride.driverId : ride.riderId;
  notify(other, { title: fromRole === 'rider' ? 'Message from your rider' : 'Message from your driver', body: text, rideId: ride.id, kind: 'chat' });
  return { message: views.message(m, user.id) };
});

// ---- support ------------------------------------------------------------

const CATEGORIES = ['trip', 'payment', 'lost_item', 'safety', 'account', 'driver_issue', 'no_show', 'other'];

function openCase(user, { subject, category, rideId, text, priority = 'normal', location = null }) {
  if (rideId) rideForParticipant(user, rideId);
  const c = db.insert('supportCases', {
    id: db.id('case'), userId: user.id, role: user.role, rideId: rideId || null,
    category: CATEGORIES.includes(category) ? category : 'other', priority, status: 'open',
    subject: clean(subject, 120) || 'Help request', location,
    messages: [{ from: user.role, text: clean(text, 2000), at: db.now() }],
    createdAt: db.now(), updatedAt: db.now(), assignedTo: null,
  });
  notifyStaff({ title: priority === 'urgent' ? '🚨 Urgent safety report' : 'New support case', body: `${user.name}: ${c.subject}`, rideId: c.rideId, kind: priority === 'urgent' ? 'safety' : 'support' });
  return c;
}

route('GET', '/api/support', async ({ user }) => {
  need(user);
  return { cases: db.filter('supportCases', (c) => c.userId === user.id).reverse().map((c) => views.supportCase(c)) };
});

route('POST', '/api/support', async ({ user, body }) => {
  need(user);
  if (!clean(body.text)) throw new HttpError(422, 'Tell us what happened.');
  const urgent = body.category === 'safety';
  return { case: views.supportCase(openCase(user, { ...body, priority: urgent ? 'urgent' : 'normal' })) };
});

route('GET', '/api/support/:id', async ({ user, params }) => {
  need(user);
  const c = db.find('supportCases', (x) => x.id === params.id && x.userId === user.id);
  if (!c) throw new HttpError(404, 'Case not found.');
  return { case: views.supportCase(c) };
});

route('POST', '/api/support/:id/messages', async ({ user, params, body }) => {
  need(user);
  const c = db.find('supportCases', (x) => x.id === params.id && x.userId === user.id);
  if (!c) throw new HttpError(404, 'Case not found.');
  const text = clean(body.text, 2000);
  if (!text) throw new HttpError(422, 'Type a message.');
  c.messages.push({ from: user.role, text, at: db.now() });
  if (c.status === 'resolved') c.status = 'open';
  c.updatedAt = db.now();
  db.save();
  bump(STAFF);
  return { case: views.supportCase(c) };
});

// ---- driver: onboarding -------------------------------------------------

const DOC_TYPES = {
  identity: { label: 'Identity photo', expires: false },
  license: { label: 'Driver’s license', expires: true },
  insurance: { label: 'Insurance certificate', expires: true },
  registration: { label: 'Vehicle registration', expires: true },
};

function driverProfile(user) {
  const d = driverOf(user);
  return {
    status: d.status,
    reviewNote: d.reviewNote || null,
    license: d.license,
    insurance: d.insurance,
    vehicle: views.vehicleView(db.byId('vehicles', d.vehicleId)),
    documents: Object.entries(DOC_TYPES).map(([type, meta]) => {
      const doc = d.documents.find((x) => x.type === type);
      return { type, label: meta.label, uploaded: !!doc, status: doc ? doc.status : 'missing', note: doc ? doc.note || null : null, expiresOn: doc ? doc.expiresOn || null : null, uploadedAt: doc ? doc.uploadedAt : null };
    }),
    blockers: rides.onlineBlockers(d),
    photoUrl: views.photoUrl(user),
  };
}

route('GET', '/api/driver/profile', async ({ user }) => {
  need(user, 'driver');
  return { profile: driverProfile(user) };
});

const dateOk = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !Number.isNaN(Date.parse(s));

route('POST', '/api/driver/application', async ({ user, body }) => {
  need(user, 'driver');
  const d = driverOf(user);
  if (['approved', 'suspended', 'deactivated'].includes(d.status) && body.vehicle) {
    throw new HttpError(409, 'Contact support to change your approved vehicle.');
  }
  const today = new Date().toISOString().slice(0, 10);
  if (body.license) {
    const l = body.license;
    if (!clean(l.number)) throw new HttpError(422, 'Enter your license number.');
    if (!dateOk(l.expiresOn) || l.expiresOn <= today) throw new HttpError(422, 'Your license must not be expired.');
    d.license = { number: clean(l.number, 40), region: clean(l.region, 40), expiresOn: l.expiresOn };
  }
  if (body.insurance) {
    const i = body.insurance;
    if (!clean(i.provider) || !clean(i.policyNumber)) throw new HttpError(422, 'Enter your insurer and policy number.');
    if (!dateOk(i.expiresOn) || i.expiresOn <= today) throw new HttpError(422, 'Your insurance must not be expired.');
    d.insurance = { provider: clean(i.provider, 80), policyNumber: clean(i.policyNumber, 60), expiresOn: i.expiresOn };
  }
  if (body.vehicle) {
    const v = body.vehicle;
    const year = Number(v.year);
    const seats = Number(v.seats || 4);
    if (!clean(v.make) || !clean(v.model)) throw new HttpError(422, 'Enter the vehicle make and model.');
    if (!(year >= 2005 && year <= new Date().getFullYear() + 1)) throw new HttpError(422, 'Vehicles must be 2005 or newer.');
    if (!/^[A-Z0-9 -]{2,10}$/i.test(clean(v.plate))) throw new HttpError(422, 'Enter the license plate.');
    if (!(seats >= 4 && seats <= 8)) throw new HttpError(422, 'Seats must be between 4 and 8.');
    const plate = clean(v.plate, 10).toUpperCase();
    const taken = db.find('vehicles', (x) => x.plate === plate && x.driverId !== user.id && x.status !== 'deactivated');
    if (taken) throw new HttpError(409, 'That plate is registered to another driver.');
    let vehicle = db.byId('vehicles', d.vehicleId);
    const fields = { make: clean(v.make, 40), model: clean(v.model, 40), year, color: clean(v.color, 20) || 'Black', plate, seats };
    if (vehicle) Object.assign(vehicle, fields, { status: 'pending' });
    else {
      vehicle = db.insert('vehicles', { id: db.id('veh'), driverId: user.id, ...fields, status: 'pending', rideOptionIds: [], createdAt: db.now() });
      d.vehicleId = vehicle.id;
    }
  }
  // Keep document expiry dates in step with what the driver typed.
  for (const doc of d.documents) {
    if (doc.type === 'license' && d.license) doc.expiresOn = d.license.expiresOn;
    if (doc.type === 'insurance' && d.insurance) doc.expiresOn = d.insurance.expiresOn;
  }
  db.save();
  bump(STAFF);
  return { profile: driverProfile(user) };
});

route('POST', '/api/driver/documents/:type', async ({ user, params, body }) => {
  need(user, 'driver');
  const meta = DOC_TYPES[params.type];
  if (!meta) throw new HttpError(404, 'Unknown document type.');
  const d = driverOf(user);
  const key = saveImage(body.image);
  let expiresOn = null;
  if (params.type === 'license') expiresOn = d.license && d.license.expiresOn;
  if (params.type === 'insurance') expiresOn = d.insurance && d.insurance.expiresOn;
  if (params.type === 'registration') expiresOn = dateOk(body.expiresOn) ? body.expiresOn : null;
  d.documents = d.documents.filter((x) => x.type !== params.type);
  d.documents.push({ id: db.id('doc'), type: params.type, label: meta.label, fileKey: key, status: 'pending', note: null, expiresOn, uploadedAt: db.now() });
  if (params.type === 'identity') user.photoKey = key;
  // A new document on an approved driver goes back to review but doesn't stop them driving unless it's expired.
  if (d.status === 'rejected') d.status = 'applying';
  db.save();
  bump(STAFF);
  return { profile: driverProfile(user) };
});

route('POST', '/api/driver/application/submit', async ({ user }) => {
  need(user, 'driver');
  const d = driverOf(user);
  if (d.status === 'approved') return { profile: driverProfile(user) };
  const missing = [];
  if (!d.license) missing.push('license details');
  if (!d.insurance) missing.push('insurance details');
  if (!d.vehicleId) missing.push('vehicle');
  for (const t of ['identity', 'license', 'insurance']) if (!d.documents.find((x) => x.type === t)) missing.push(DOC_TYPES[t].label.toLowerCase());
  if (missing.length) throw new HttpError(422, `Still needed: ${missing.join(', ')}.`);
  d.status = 'pending_review';
  d.submittedAt = db.now();
  db.save();
  notifyStaff({ title: 'New driver application', body: `${user.name} submitted documents for review.`, kind: 'compliance' });
  return { profile: driverProfile(user) };
});

// ---- driver: online / location / offers --------------------------------

route('POST', '/api/driver/online', async ({ user, body }) => {
  need(user, 'driver');
  const d = driverOf(user);
  const online = !!body.online;
  if (online) {
    const blockers = rides.onlineBlockers(d);
    if (blockers.length) throw new HttpError(403, blockers[0]);
    if (body.location) rides.recordLocation(user.id, [body.location]);
  } else if (rides.activeRideForDriver(user.id)) {
    throw new HttpError(409, 'Finish your current trip before going offline.');
  } else {
    const offer = rides.pendingOfferForDriver(user.id);
    if (offer) rides.driverDecline(user.id, offer.ride.id);
  }
  d.online = online;
  d.lastSeenAt = db.now();
  d[online ? 'onlineSince' : 'offlineSince'] = db.now();
  db.save();
  bump(user.id, STAFF);
  return { driver: driverState(user, d) };
});

route('POST', '/api/driver/location', async ({ user, body }) => {
  need(user, 'driver');
  const points = Array.isArray(body.points) ? body.points.slice(-200) : [body];
  rides.recordLocation(user.id, points.map((p) => ({ lat: Number(p.lat), lng: Number(p.lng), heading: p.heading == null ? null : Number(p.heading), speed: p.speed == null ? null : Number(p.speed), accuracy: p.accuracy == null ? null : Number(p.accuracy), etaS: p.etaS == null ? null : Number(p.etaS), at: p.at })));
  return { ok: true };
});

route('POST', '/api/driver/offers/:id/accept', async ({ user, params }) => {
  need(user, 'driver');
  return { ride: views.driverRide(rides.driverAccept(user.id, params.id), user.id) };
});

route('POST', '/api/driver/offers/:id/decline', async ({ user, params }) => {
  need(user, 'driver');
  rides.driverDecline(user.id, params.id);
  return { ok: true };
});

const step = (fn) => async ({ user, params, body }) => {
  need(user, 'driver');
  return { ride: views.driverRide(fn(user.id, params.id, body), user.id) };
};

route('POST', '/api/driver/rides/:id/arrived', step((u, id) => rides.markArrived(u, id)));
route('POST', '/api/driver/rides/:id/verify-pin', step((u, id, b) => rides.verifyPin(u, id, b.pin)));
route('POST', '/api/driver/rides/:id/start', step((u, id) => rides.startTrip(u, id)));
route('POST', '/api/driver/rides/:id/complete', step((u, id) => rides.completeTrip(id, 'driver', u)));
route('POST', '/api/driver/rides/:id/cancel', step((u, id, b) => rides.driverCancel(u, id, b.reason)));
route('POST', '/api/driver/rides/:id/no-show', step((u, id) => rides.reportNoShow(u, id)));
route('POST', '/api/driver/rides/:id/pause', step((u, id) => rides.pauseTrip(u, id)));
route('POST', '/api/driver/rides/:id/resume', step((u, id) => rides.resumeTrip(u, id)));

/** The route Google navigation is following now (start and re-routes): { path: [[lat, lng], ...] }. */
route('POST', '/api/driver/rides/:id/route', async ({ user, params, body }) => {
  need(user, 'driver');
  rides.setNavRoute(user.id, params.id, body.path);
  return { ok: true };
});

/** Driver's answer to "Are you okay? What happened?": a reason, resume (if paused), or help. */
route('POST', '/api/driver/rides/:id/stop-check', async ({ user, params, body }) => {
  need(user, 'driver');
  const text = clean(body.text, 1000) || null;
  const { ride, help } = rides.answerStopCheck(user.id, params.id, { answer: body.answer, reason: body.reason, text });
  if (help) {
    const d = db.find('drivers', (x) => x.userId === user.id);
    openCase(user, {
      subject: 'Driver asked for help after stopping a trip', category: 'safety', rideId: ride.id, priority: 'urgent',
      text: `The trip ${ride.stopCheck.trigger === 'paused' ? 'was paused' : 'was ended'} before the drop-off and the driver asked for help.${text ? ` Driver: “${text}”` : ''}`,
      location: d && d.location ? { lat: d.location.lat, lng: d.location.lng } : null,
    });
  }
  return { ride: views.driverRide(ride, user.id) };
});

/** Safety report from the driver app: urgent case straight to the dashboard. */
route('POST', '/api/safety', async ({ user, body }) => {
  need(user);
  const loc = body.location && geo.validPoint({ lat: Number(body.location.lat), lng: Number(body.location.lng) })
    ? { lat: Number(body.location.lat), lng: Number(body.location.lng) } : null;
  const c = openCase(user, {
    subject: `Safety report from ${user.role}`, category: 'safety', rideId: body.rideId || null,
    text: clean(body.text, 2000) || 'Safety issue reported (no details given).', priority: 'urgent', location: loc,
  });
  return { case: views.supportCase(c) };
});

// ---- driver: history and money -----------------------------------------

route('GET', '/api/driver/earnings', async ({ user }) => {
  need(user, 'driver');
  const mine = db.data.rides.filter((r) => r.driverId === user.id && r.earnings);
  const startOfWeek = new Date(); startOfWeek.setHours(0, 0, 0, 0); startOfWeek.setDate(startOfWeek.getDate() - ((startOfWeek.getDay() + 6) % 7));
  const week = mine.filter((r) => Date.parse(r.completedAt || r.updatedAt) >= startOfWeek.getTime());
  const unpaid = mine.filter((r) => !r.earnings.payoutId);
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const day = new Date(); day.setHours(0, 0, 0, 0); day.setDate(day.getDate() - i);
    const next = day.getTime() + 86_400_000;
    const list = mine.filter((r) => { const t = Date.parse(r.completedAt || r.updatedAt); return t >= day.getTime() && t < next; });
    days.push({ date: day.toISOString().slice(0, 10), cents: list.reduce((s, r) => s + r.earnings.driverCents, 0), trips: list.length });
  }
  return {
    // Earnings are shown in the currency of the driver's latest trip.
    currency: (mine[mine.length - 1] || {}).currency || 'USD',
    weekCents: week.reduce((s, r) => s + r.earnings.driverCents, 0),
    weekTrips: week.filter((r) => r.status === 'completed').length,
    // Negative when cash collected exceeds earnings (the driver owes Vela its share).
    balanceCents: unpaid.reduce((s, r) => s + r.earnings.driverCents - (r.earnings.cashCollectedCents || 0), 0),
    cashCollectedCents: unpaid.reduce((s, r) => s + (r.earnings.cashCollectedCents || 0), 0),
    lifetimeCents: mine.reduce((s, r) => s + r.earnings.driverCents, 0),
    days,
    payouts: db.filter('payouts', (p) => p.driverId === user.id).reverse().map((p) => ({
      id: p.id, amountCents: p.amountCents, status: p.status, createdAt: p.createdAt, paidAt: p.paidAt || null, trips: p.rideIds.length, failureReason: p.failureReason || null,
    })),
  };
});

// ---- public trip sharing ------------------------------------------------

route('GET', '/api/public/trips/:token', async ({ params }) => {
  const ride = db.find('rides', (r) => r.shareToken === params.token);
  const fresh = ride && (rides.ACTIVE.includes(ride.status) || Date.now() - Date.parse(ride.updatedAt) < 30 * 60_000);
  if (!fresh) throw new HttpError(404, 'This trip link has expired.');
  const v = views.riderRide(ride);
  const rider = db.byId('users', ride.riderId);
  return {
    trip: {
      status: v.status, statusLabel: v.statusLabel, riderFirstName: rider ? rider.name.split(' ')[0] : 'A rider',
      pickup: { lat: ride.pickup.lat, lng: ride.pickup.lng, address: ride.pickup.name || ride.pickup.address },
      dropoff: { lat: ride.dropoff.lat, lng: ride.dropoff.lng, address: ride.dropoff.name || ride.dropoff.address },
      path: ride.route.path,
      driver: v.driver ? { name: v.driver.name, photoUrl: v.driver.photoUrl, rating: v.driver.rating } : null,
      vehicle: v.vehicle ? { description: `${v.vehicle.color} ${v.vehicle.make} ${v.vehicle.model}`, plate: v.vehicle.plate } : null,
      driverLocation: v.driverLocation, etaS: v.etaS, updatedAt: ride.updatedAt,
    },
  };
});

module.exports = { anonymize, DOC_TYPES, openCase };
