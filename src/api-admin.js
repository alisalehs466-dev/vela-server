'use strict';
// Super Admin dashboard API. Every route checks a permission; every change is
// written to the audit log. Staff sign in with password + authenticator code.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./db');
const backup = require('./backup');
const auth = require('./auth');
const geo = require('./geo');
const payments = require('./payments');
const rides = require('./rides');
const views = require('./views');
const { notify, bump, version, waitFor, STAFF } = require('./notify');
const { route, HttpError, throttle, recordFailure, clearFailures, clientIp } = require('./http');
const { anonymize } = require('./api-app');

// ---- roles --------------------------------------------------------------

const ROLES = {
  superadmin: { label: 'Super admin', perms: ['*'] },
  operations: { label: 'Operations / dispatch', perms: ['dispatch.view', 'dispatch.intervene', 'riders.view', 'riders.manage', 'drivers.view', 'vehicles.view', 'areas.view', 'areas.manage', 'pricing.view', 'support.view', 'support.manage', 'reports.view'] },
  compliance: { label: 'Driver compliance', perms: ['dispatch.view', 'drivers.view', 'drivers.review', 'drivers.manage', 'vehicles.view', 'vehicles.manage', 'riders.view'] },
  finance: { label: 'Finance', perms: ['dispatch.view', 'payments.view', 'payments.refund', 'payouts.view', 'payouts.manage', 'reports.view', 'pricing.view', 'pricing.manage', 'riders.view', 'drivers.view'] },
  support: { label: 'Customer support', perms: ['dispatch.view', 'support.view', 'support.manage', 'riders.view', 'drivers.view', 'payments.view', 'payments.refund_small'] },
};
const SMALL_REFUND_LIMIT = 2500;

const can = (user, perm) => {
  const perms = (ROLES[user.adminRole] || { perms: [] }).perms;
  return perms.includes('*') || perms.includes(perm);
};

function staff(ctx, perm) {
  const { user } = ctx;
  if (!user || user.role !== 'admin') throw new HttpError(401, 'Please sign in.');
  if (user.status !== 'active') throw new HttpError(403, 'Your staff account is not active.');
  if (perm && !can(user, perm)) throw new HttpError(403, 'Your role doesn’t allow this.');
  return user;
}

function audit(ctx, action, targetType, targetId, details = {}) {
  db.insert('auditLog', {
    id: db.id('aud'), at: db.now(), adminId: ctx.user.id, adminEmail: ctx.user.email, adminRole: ctx.user.adminRole,
    action, targetType, targetId, details, ip: clientIp(ctx.req),
  });
}

const clean = (s, max = 120) => String(s == null ? '' : s).trim().slice(0, max);
const cents = (v) => { const n = Math.round(Number(v)); if (!Number.isFinite(n) || n < 0) throw new HttpError(422, 'Amounts must be 0 or more.'); return n; };
const tempPassword = () => crypto.randomBytes(9).toString('base64url');
const byNewest = (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt);
const matches = (q, ...fields) => !q || fields.some((f) => String(f || '').toLowerCase().includes(q.toLowerCase()));

// ---- sign in with MFA ---------------------------------------------------

route('POST', '/api/admin/login', async ({ body, req }) => {
  const email = clean(body.email).toLowerCase();
  const key = `admin|${email}|${clientIp(req)}`;
  throttle(key);
  // Staff sign in with their email or, if they set one, their username.
  const user = db.find('users', (u) => u.role === 'admin' && (u.email === email || (u.username && u.username === email)));
  if (!user || user.status !== 'active' || !auth.checkPassword(body.password, user.passwordHash)) {
    recordFailure(key);
    throw new HttpError(401, 'Email or password is incorrect.');
  }
  clearFailures(key);
  if (!settings().requireMfa) {
    // Two-step verification switched off by a super admin (Staff & roles → Security).
    user.lastLoginAt = db.now();
    const token = auth.createSession(user);
    audit({ user, req }, 'staff.login', 'staff', user.id, { mfa: false });
    return { token, staff: staffView(user), mustChangePassword: !!user.mustChangePassword };
  }
  const mfaToken = auth.createSession(user, { kind: 'mfa', minutes: 5 });
  if (!user.mfaEnabled) {
    user.mfaPendingSecret = user.mfaPendingSecret || auth.newTotpSecret();
    db.save();
    return { mfaToken, setup: { secret: user.mfaPendingSecret, otpauthUrl: auth.otpauthUrl(user.mfaPendingSecret, user.email) } };
  }
  return { mfaToken };
});

route('POST', '/api/admin/mfa', async ({ body, req }) => {
  const s = auth.sessionFor(body.mfaToken, 'mfa');
  if (!s) throw new HttpError(401, 'Your sign-in expired. Start again.');
  const user = db.byId('users', s.userId);
  const key = `mfa|${user.id}`;
  throttle(key);
  const secret = user.mfaEnabled ? user.mfaSecret : user.mfaPendingSecret;
  if (!auth.verifyTotp(secret, clean(body.code, 10).replace(/\s/g, ''))) {
    recordFailure(key);
    throw new HttpError(401, 'That code isn’t right. Use the current 6-digit code from your authenticator app.');
  }
  clearFailures(key);
  if (!user.mfaEnabled) {
    user.mfaSecret = user.mfaPendingSecret;
    user.mfaEnabled = true;
    delete user.mfaPendingSecret;
  }
  auth.endSession(body.mfaToken);
  user.lastLoginAt = db.now();
  const token = auth.createSession(user);
  const ctx = { user, req };
  audit(ctx, 'staff.login', 'staff', user.id);
  return { token, staff: staffView(user), mustChangePassword: !!user.mustChangePassword };
});

/** Staff choose a username to sign in with instead of their email. Needs the current password. */
route('POST', '/api/admin/username', async (ctx) => {
  const user = staff(ctx);
  const { body } = ctx;
  if (!auth.checkPassword(body.current, user.passwordHash)) throw new HttpError(401, 'Current password is incorrect.');
  const username = clean(body.username, 30).toLowerCase();
  if (!/^[a-z0-9._-]{3,30}$/.test(username)) throw new HttpError(422, 'Use 3–30 letters, numbers, dots, dashes or underscores.');
  if (db.find('users', (u) => u.id !== user.id && (u.email === username || u.username === username))) throw new HttpError(409, 'That username is already in use.');
  user.username = username;
  db.save();
  audit(ctx, 'staff.username_changed', 'staff', user.id, { username });
  return { ok: true, username };
});

route('POST', '/api/admin/password', async (ctx) => {
  const user = staff(ctx);
  const { body } = ctx;
  if (!auth.checkPassword(body.current, user.passwordHash)) throw new HttpError(401, 'Current password is incorrect.');
  // With the 6-digit code required at sign-in, a shorter password is acceptable; without it, require 10+.
  const min = settings().requireMfa ? 6 : 10;
  if (String(body.next || '').length < min) throw new HttpError(422, `Use at least ${min} characters.`);
  user.passwordHash = auth.hashPassword(body.next);
  user.mustChangePassword = false;
  db.save();
  audit(ctx, 'staff.password_changed', 'staff', user.id);
  return { ok: true };
});

route('POST', '/api/admin/logout', async (ctx) => {
  if (ctx.user) audit(ctx, 'staff.logout', 'staff', ctx.user.id);
  auth.endSession(ctx.token);
  return { ok: true };
});

/** Platform security settings, stored with the data. Two-step sign-in is on unless turned off. */
function settings() {
  db.data.meta.settings = { requireMfa: true, ...(db.data.meta.settings || {}) };
  return db.data.meta.settings;
}

route('GET', '/api/admin/settings', async (ctx) => {
  staff(ctx, 'staff.manage');
  return { settings: settings() };
});

route('PATCH', '/api/admin/settings', async (ctx) => {
  staff(ctx, 'staff.manage');
  const s = settings();
  if (ctx.body.requireMfa !== undefined) {
    const before = s.requireMfa;
    s.requireMfa = !!ctx.body.requireMfa;
    db.save();
    audit(ctx, 'settings.require_mfa', 'settings', null, { before, after: s.requireMfa });
  }
  return { settings: s };
});

function staffView(u) {
  const perms = (ROLES[u.adminRole] || { perms: [] }).perms;
  const all = [...new Set(Object.values(ROLES).flatMap((r) => r.perms).filter((p) => p !== '*'))];
  return {
    id: u.id, name: u.name, email: u.email, adminRole: u.adminRole, roleLabel: (ROLES[u.adminRole] || {}).label,
    status: u.status, mfaEnabled: !!u.mfaEnabled, lastLoginAt: u.lastLoginAt || null, createdAt: u.createdAt,
    permissions: perms.includes('*') ? [...all, 'staff.manage', 'audit.view', 'records.delete', 'backups.manage'] : perms,
  };
}

route('GET', '/api/admin/me', async (ctx) => ({ staff: staffView(staff(ctx)), roles: Object.entries(ROLES).map(([id, r]) => ({ id, label: r.label })) }));

/** Long-poll: resolves when anything staff care about changes. */
route('GET', '/api/admin/sync', async (ctx) => {
  staff(ctx);
  const since = Number(ctx.query.since || 0);
  await waitFor(STAFF, since, Math.min(Number(ctx.query.wait || 0), 25) * 1000);
  return { version: version(STAFF) };
});

// ---- views --------------------------------------------------------------

function personView(u) {
  if (!u) return null;
  return { id: u.id, name: u.name, email: u.status === 'deleted' ? null : u.email, phone: u.phone, status: u.status, photoUrl: views.photoUrl(u), rating: views.rating(u), ratingCount: u.ratingCount || 0, createdAt: u.createdAt };
}

function rideRow(r) {
  const rider = db.byId('users', r.riderId);
  const driver = r.driverId ? db.byId('users', r.driverId) : null;
  const d = r.driverId && db.find('drivers', (x) => x.userId === r.driverId);
  const loc = d && d.location && ['accepted', 'arrived', 'in_progress'].includes(r.status) ? d.location : null;
  const pending = r.offers.find((o) => o.status === 'pending');
  return {
    id: r.id, status: r.status, statusLabel: rides.STATUS_LABEL[r.status], createdAt: r.createdAt, updatedAt: r.updatedAt,
    riderName: rider ? rider.name : '—', riderId: r.riderId, driverName: driver ? driver.name : null, driverId: r.driverId,
    pickup: r.pickup, dropoff: r.dropoff, option: (db.byId('rideOptions', r.optionId) || {}).name,
    fareCents: r.finalFare ? r.finalFare.totalCents : r.fare.totalCents, currency: r.currency, flags: r.flags,
    paymentStatus: r.payment.status, refundedCents: r.refundedCents || 0,
    driverLocation: loc ? { lat: loc.lat, lng: loc.lng, heading: loc.heading, ageS: Math.round((Date.now() - Date.parse(loc.at)) / 1000) } : null,
    offeredTo: pending ? (db.byId('users', pending.driverId) || {}).name : null,
    searchingForS: r.status === 'searching' ? Math.round((Date.now() - Date.parse(r.searchStartedAt)) / 1000) : null,
    path: r.route.path,
  };
}

function rideDetail(r) {
  const vehicle = db.byId('vehicles', r.vehicleId);
  return {
    ...rideRow(r),
    timeline: views.base(r).timeline,
    rider: personView(db.byId('users', r.riderId)),
    driver: personView(r.driverId && db.byId('users', r.driverId)),
    vehicle: views.vehicleView(vehicle),
    route: { distanceM: r.route.distanceM, durationS: r.route.durationS, source: r.route.source },
    trackedDistanceM: r.tracking ? Math.round(r.tracking.distanceM) : 0,
    quotedFareCents: r.fare.totalCents, fareLines: r.fare.lines, finalFare: r.finalFare,
    earnings: r.earnings, pinAttempts: r.pinAttempts, pinVerifiedAt: r.pinVerifiedAt, cancel: r.cancel,
    ratings: r.ratings, note: r.note,
    payment: r.payment,
    offers: r.offers.map((o) => ({ ...o, driverName: (db.byId('users', o.driverId) || {}).name })),
    transactions: db.filter('transactions', (t) => t.rideId === r.id).map(txView),
    messages: db.filter('messages', (m) => m.rideId === r.id).map((m) => ({ from: m.fromRole, text: m.text, at: m.at })),
    receipt: ['completed', 'canceled'].includes(r.status) ? views.receipt(r) : null,
    supportCases: db.filter('supportCases', (c) => c.rideId === r.id).map((c) => ({ id: c.id, subject: c.subject, status: c.status, priority: c.priority })),
    shareUrl: `/t/${r.shareToken}`,
  };
}

function txView(t) {
  const user = db.byId('users', t.userId);
  return { id: t.id, type: t.type, status: t.status, amountCents: t.amountCents, currency: t.currency, rideId: t.rideId,
    userName: user ? user.name : '—', method: t.methodLabel, failureReason: t.failureReason, reason: t.reason || null,
    gatewayRef: t.gatewayRef, provider: t.provider, createdAt: t.createdAt };
}

function driverView(d, full = false) {
  const u = db.byId('users', d.userId);
  const v = db.byId('vehicles', d.vehicleId);
  const active = rides.activeRideForDriver(d.userId);
  const today = new Date().toISOString().slice(0, 10);
  const soon = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
  const base = {
    id: d.userId, ...personView(u), driverStatus: d.status, online: !!d.online,
    state: !d.online ? 'offline' : active ? 'on_trip' : rides.pendingOfferForDriver(d.userId) ? 'offered' : 'available',
    vehicle: views.vehicleView(v), tripCount: d.tripCount || 0, submittedAt: d.submittedAt || null,
    location: d.location, lastSeenAt: d.lastSeenAt,
    expired: d.documents.some((x) => x.expiresOn && x.expiresOn < today),
    expiringSoon: d.documents.some((x) => x.expiresOn && x.expiresOn >= today && x.expiresOn <= soon),
    pendingDocs: d.documents.filter((x) => x.status === 'pending').length,
  };
  if (!full) return base;
  const unpaid = db.data.rides.filter((r) => r.driverId === d.userId && r.earnings && !r.earnings.payoutId);
  return {
    ...base, license: d.license, insurance: d.insurance, reviewNote: d.reviewNote || null, cancelCount: d.cancelCount || 0,
    documents: d.documents.map((x) => ({ id: x.id, type: x.type, label: x.label, status: x.status, note: x.note, expiresOn: x.expiresOn, uploadedAt: x.uploadedAt, fileKey: x.fileKey, reviewedBy: x.reviewedBy || null })),
    blockers: rides.onlineBlockers(d),
    unpaidCents: unpaid.reduce((s, r) => s + r.earnings.driverCents - (r.earnings.cashCollectedCents || 0), 0),
    recentRides: db.data.rides.filter((r) => r.driverId === d.userId).sort(byNewest).slice(0, 20).map(rideRow),
    payouts: db.filter('payouts', (p) => p.driverId === d.userId).reverse(),
  };
}

// ---- overview + live map -----------------------------------------------

function attention() {
  const items = [];
  for (const r of db.data.rides) {
    if (r.flags.includes('unassigned') && r.status === 'no_drivers') items.push({ kind: 'unassigned', rideId: r.id, text: `No driver found for ${r.pickup.name || r.pickup.address}`, at: r.updatedAt });
    if (r.status === 'searching' && Date.now() - Date.parse(r.searchStartedAt) > 60_000) items.push({ kind: 'slow_match', rideId: r.id, text: `Still searching after ${Math.round((Date.now() - Date.parse(r.searchStartedAt)) / 60000)} min`, at: r.searchStartedAt });
    if (r.flags.includes('gps_lost') && rides.ACTIVE.includes(r.status)) items.push({ kind: 'gps_lost', rideId: r.id, text: 'Driver GPS signal lost', at: r.updatedAt });
    if (r.flags.includes('safety_check') && r.safetyCheck && r.safetyCheck.status === 'pending') items.push({ kind: 'safety', rideId: r.id, text: r.safetyCheck && r.safetyCheck.escalated ? 'Safety check not answered by rider' : 'Safety check sent to rider', at: (r.safetyCheck && r.safetyCheck.at) || r.updatedAt });
    if (r.flags.includes('driver_unreachable') && rides.ACTIVE.includes(r.status)) items.push({ kind: 'driver_unreachable', rideId: r.id, text: 'Driver app not connecting', at: r.updatedAt });
    if (r.flags.includes('payment_failed')) items.push({ kind: 'payment_failed', rideId: r.id, text: `Payment failed: ${rides.fmt(r.payment.dueCents, r.currency)}`, at: r.updatedAt });
    if (r.pinAttempts >= 5 && r.status === 'arrived') items.push({ kind: 'pin_locked', rideId: r.id, text: 'Pickup PIN locked', at: r.updatedAt });
  }
  for (const c of db.data.supportCases) {
    if (c.priority === 'urgent' && c.status !== 'resolved') items.push({ kind: 'safety', caseId: c.id, rideId: c.rideId, text: c.subject, at: c.createdAt });
  }
  return items.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

function documentAlerts() {
  const today = new Date().toISOString().slice(0, 10);
  const soon = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
  const out = [];
  for (const d of db.data.drivers) {
    const u = db.byId('users', d.userId);
    if (!u || u.status === 'deleted') continue;
    for (const doc of d.documents) {
      if (!doc.expiresOn) continue;
      if (doc.expiresOn < today) out.push({ driverId: d.userId, driverName: u.name, document: doc.label, expiresOn: doc.expiresOn, level: 'expired' });
      else if (doc.expiresOn <= soon) out.push({ driverId: d.userId, driverName: u.name, document: doc.label, expiresOn: doc.expiresOn, level: 'soon' });
    }
  }
  return out.sort((a, b) => a.expiresOn.localeCompare(b.expiresOn));
}

route('GET', '/api/admin/overview', async (ctx) => {
  staff(ctx, 'dispatch.view');
  const start = new Date(); start.setHours(0, 0, 0, 0);
  const today = db.data.rides.filter((r) => Date.parse(r.createdAt) >= start.getTime());
  const done = today.filter((r) => r.status === 'completed');
  return {
    kpis: {
      activeRides: db.data.rides.filter((r) => rides.ACTIVE.includes(r.status)).length,
      onlineDrivers: db.data.drivers.filter((d) => d.online).length,
      ridesToday: today.length,
      completedToday: done.length,
      canceledToday: today.filter((r) => ['canceled', 'no_drivers'].includes(r.status)).length,
      grossTodayCents: done.reduce((s, r) => s + r.finalFare.totalCents, 0),
      platformTodayCents: done.reduce((s, r) => s + (r.earnings ? r.earnings.platformCents : 0), 0),
      pendingApplications: db.data.drivers.filter((d) => d.status === 'pending_review').length,
      openCases: db.data.supportCases.filter((c) => c.status !== 'resolved').length,
      documentAlerts: documentAlerts().length,
    },
    attention: attention(),
    alerts: db.data.notifications.filter((n) => n.userId === STAFF).slice(-30).reverse(),
    documentAlerts: documentAlerts(),
  };
});

route('GET', '/api/admin/live', async (ctx) => {
  staff(ctx, 'dispatch.view');
  return {
    rides: db.data.rides.filter((r) => rides.ACTIVE.includes(r.status) || (r.status === 'no_drivers' && r.flags.includes('unassigned'))).map(rideRow),
    drivers: db.data.drivers.filter((d) => d.online && d.location).map((d) => {
      const v = driverView(d);
      return { id: v.id, name: v.name, state: v.state, location: d.location, vehicle: v.vehicle ? `${v.vehicle.color} ${v.vehicle.make} ${v.vehicle.model} · ${v.vehicle.plate}` : '', rating: v.rating };
    }),
    areas: db.data.serviceAreas,
    attention: attention(),
  };
});

// ---- rides --------------------------------------------------------------

route('GET', '/api/admin/rides', async (ctx) => {
  staff(ctx, 'dispatch.view');
  const { status, q, flag } = ctx.query;
  const list = db.data.rides
    .filter((r) => !status || (status === 'active' ? rides.ACTIVE.includes(r.status) : r.status === status))
    .filter((r) => !flag || r.flags.includes(flag))
    .map(rideRow)
    .filter((r) => matches(q, r.id, r.riderName, r.driverName, r.pickup.address, r.dropoff.address))
    .sort(byNewest)
    .slice(0, 300);
  return { rides: list };
});

route('GET', '/api/admin/rides/:id', async (ctx) => {
  staff(ctx, 'dispatch.view');
  const r = db.byId('rides', ctx.params.id);
  if (!r) throw new HttpError(404, 'Ride not found.');
  return { ride: rideDetail(r), eligibleDrivers: rides.eligibleDrivers(r, new Set(r.excludedDrivers)).slice(0, 10).map((x) => ({ id: x.driver.userId, name: db.byId('users', x.driver.userId).name, distanceM: Math.round(x.dist) })) };
});

route('POST', '/api/admin/rides/:id/intervene', async (ctx) => {
  staff(ctx, 'dispatch.intervene');
  const { action, driverId, reason, waiveFee } = ctx.body;
  if (['cancel', 'complete'].includes(action) && !clean(reason)) throw new HttpError(422, 'Give a reason — it’s recorded in the audit log.');
  const ride = rides.intervene(ctx.params.id, action, { driverId, reason: clean(reason, 300), waiveFee: !!waiveFee });
  audit(ctx, `ride.${action}`, 'ride', ride.id, { driverId: driverId || null, reason: clean(reason, 300) || null, waiveFee: !!waiveFee });
  return { ride: rideDetail(ride) };
});

route('POST', '/api/admin/rides/:id/refund', async (ctx) => {
  const user = staff(ctx);
  const full = can(user, 'payments.refund');
  if (!full && !can(user, 'payments.refund_small')) throw new HttpError(403, 'Your role doesn’t allow refunds.');
  const r = db.byId('rides', ctx.params.id);
  if (!r) throw new HttpError(404, 'Ride not found.');
  const amount = cents(ctx.body.amountCents);
  const reason = clean(ctx.body.reason, 300);
  if (!reason) throw new HttpError(422, 'Give a reason for the refund.');
  if (!full && amount > SMALL_REFUND_LIMIT) throw new HttpError(403, `Support can refund up to ${rides.fmt(SMALL_REFUND_LIMIT)}. Ask finance for more.`);
  const captured = db.find('transactions', (t) => t.id === r.payment.captureId && t.status === 'succeeded');
  if (!captured) throw new HttpError(409, 'Nothing has been charged for this ride.');
  const refundable = captured.amountCents - (r.refundedCents || 0);
  if (amount <= 0 || amount > refundable) throw new HttpError(422, `You can refund up to ${rides.fmt(refundable, r.currency)}.`);
  const n = db.filter('transactions', (t) => t.rideId === r.id && t.type === 'refund').length;
  const tx = payments.refund({ captureTx: captured, amountCents: amount, reason, adminId: user.id, key: ctx.req.headers['idempotency-key'] ? `refund:${r.id}:${ctx.req.headers['idempotency-key']}` : `refund:${r.id}:${n + 1}` });
  if (tx.status === 'succeeded') r.refundedCents = (r.refundedCents || 0) + amount;
  db.save();
  bump(r.riderId, STAFF);
  notify(r.riderId, { title: 'Refund issued', body: `${rides.fmt(amount, r.currency)} is on its way back to ${captured.methodLabel}. It can take 5–10 business days to appear.`, rideId: r.id, kind: 'payment' });
  audit(ctx, 'payment.refund', 'ride', r.id, { amountCents: amount, reason, transactionId: tx.id });
  return { ride: rideDetail(r) };
});

// ---- riders -------------------------------------------------------------

function riderDetail(u) {
  const list = db.data.rides.filter((r) => r.riderId === u.id).sort(byNewest);
  return {
    ...personView(u),
    paymentMethods: db.filter('paymentMethods', (m) => m.userId === u.id).map((m) => ({ id: m.id, label: payments.label(m), expMonth: m.expMonth, expYear: m.expYear, isDefault: m.isDefault })),
    outstandingCents: rides.outstandingBalance(u.id),
    rides: list.slice(0, 30).map(rideRow),
    rideCount: list.length,
    supportCases: db.filter('supportCases', (c) => c.userId === u.id).map((c) => ({ id: c.id, subject: c.subject, status: c.status })),
  };
}

route('GET', '/api/admin/riders', async (ctx) => {
  staff(ctx, 'riders.view');
  const { q, status } = ctx.query;
  const list = db.data.users.filter((u) => u.role === 'rider')
    .filter((u) => (status ? u.status === status : u.status !== 'deleted'))
    .filter((u) => matches(q, u.name, u.email, u.phone, u.id))
    .sort(byNewest).slice(0, 300)
    .map((u) => ({ ...personView(u), rideCount: db.data.rides.filter((r) => r.riderId === u.id).length }));
  return { riders: list };
});

route('GET', '/api/admin/riders/:id', async (ctx) => {
  staff(ctx, 'riders.view');
  const u = db.find('users', (x) => x.id === ctx.params.id && x.role === 'rider');
  if (!u) throw new HttpError(404, 'Rider not found.');
  return { rider: riderDetail(u) };
});

function createAccount(ctx, role) {
  const name = clean(ctx.body.name, 80);
  const email = clean(ctx.body.email).toLowerCase();
  if (name.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(422, 'Enter a name and a valid email.');
  if (db.find('users', (u) => u.email === email && u.status !== 'deleted')) throw new HttpError(409, 'That email is already in use.');
  const password = tempPassword();
  const user = db.insert('users', { id: db.id('usr'), role, name, email, phone: clean(ctx.body.phone, 30), passwordHash: auth.hashPassword(password), status: 'active', ratingSum: 0, ratingCount: 0, createdAt: db.now(), createdBy: ctx.user.id });
  return { user, password };
}

route('POST', '/api/admin/riders', async (ctx) => {
  staff(ctx, 'riders.manage');
  const { user, password } = createAccount(ctx, 'rider');
  audit(ctx, 'rider.create', 'rider', user.id, { email: user.email });
  return { rider: riderDetail(user), temporaryPassword: password };
});

route('PATCH', '/api/admin/riders/:id', async (ctx) => {
  staff(ctx, 'riders.manage');
  const u = db.find('users', (x) => x.id === ctx.params.id && x.role === 'rider' && x.status !== 'deleted');
  if (!u) throw new HttpError(404, 'Rider not found.');
  const before = { name: u.name, email: u.email, phone: u.phone };
  if (ctx.body.name) u.name = clean(ctx.body.name, 80);
  if (ctx.body.phone !== undefined) u.phone = clean(ctx.body.phone, 30);
  if (ctx.body.email) {
    const email = clean(ctx.body.email).toLowerCase();
    if (db.find('users', (x) => x.email === email && x.id !== u.id && x.status !== 'deleted')) throw new HttpError(409, 'That email is already in use.');
    u.email = email;
  }
  db.save();
  audit(ctx, 'rider.edit', 'rider', u.id, { before, after: { name: u.name, email: u.email, phone: u.phone } });
  return { rider: riderDetail(u) };
});

function setUserStatus(ctx, u, status) {
  if (!['active', 'suspended', 'deactivated'].includes(status)) throw new HttpError(422, 'Unknown status.');
  const reason = clean(ctx.body.reason, 300);
  if (status !== 'active' && !reason) throw new HttpError(422, 'Give a reason — it’s recorded in the audit log.');
  const busy = u.role === 'rider' ? rides.activeRideForRider(u.id) : rides.activeRideForDriver(u.id);
  if (status !== 'active' && busy) throw new HttpError(409, 'This person is on an active ride. Resolve the ride first.');
  const before = u.status;
  u.status = status;
  if (status !== 'active') {
    // Suspended people stay signed in so the app can explain why; deactivated ones are signed out.
    if (status === 'deactivated') auth.endAllSessions(u.id);
    const d = db.find('drivers', (x) => x.userId === u.id);
    if (d) d.online = false;
  }
  db.save();
  bump(u.id, STAFF);
  audit(ctx, `${u.role}.${status === 'active' ? 'reactivate' : status === 'suspended' ? 'suspend' : 'deactivate'}`, u.role, u.id, { before, reason });
}

route('POST', '/api/admin/riders/:id/status', async (ctx) => {
  staff(ctx, 'riders.manage');
  const u = db.find('users', (x) => x.id === ctx.params.id && x.role === 'rider' && x.status !== 'deleted');
  if (!u) throw new HttpError(404, 'Rider not found.');
  setUserStatus(ctx, u, ctx.body.status);
  return { rider: riderDetail(u) };
});

/**
 * Deletes an account. People with trips or payments are anonymized instead
 * (trip and payment records must be kept); others are removed completely.
 */
function deleteAccount(ctx, u) {
  const reason = clean(ctx.body.reason, 300);
  if (!reason) throw new HttpError(422, 'Give a reason — it’s recorded in the audit log.');
  if (rides.activeRideForRider(u.id) || rides.activeRideForDriver(u.id)) throw new HttpError(409, 'This person has an active ride.');
  if (rides.outstandingBalance(u.id) > 0) throw new HttpError(409, 'This rider has an unpaid balance. Collect or write it off first.');
  const unpaid = db.data.rides.some((r) => r.driverId === u.id && r.earnings && !r.earnings.payoutId && r.earnings.driverCents - (r.earnings.cashCollectedCents || 0) > 0);
  if (unpaid) throw new HttpError(409, 'This driver has unpaid earnings. Run a payout first.');
  const hasRecords = db.data.rides.some((r) => r.riderId === u.id || r.driverId === u.id) || db.data.transactions.some((t) => t.userId === u.id);
  if (hasRecords) {
    anonymize(u);
    audit(ctx, `${u.role}.delete`, u.role, u.id, { mode: 'anonymized (trip and payment records retained)', reason });
    return 'anonymized';
  }
  db.remove('users', (x) => x.id === u.id);
  db.remove('paymentMethods', (m) => m.userId === u.id);
  db.remove('sessions', (s) => s.userId === u.id);
  const d = db.find('drivers', (x) => x.userId === u.id);
  if (d) {
    for (const doc of d.documents) fs.rmSync(path.join(db.DATA_DIR, 'uploads', `${doc.fileKey}.jpg`), { force: true });
    db.remove('vehicles', (v) => v.driverId === u.id);
    db.remove('drivers', (x) => x.userId === u.id);
  }
  audit(ctx, `${u.role}.delete`, u.role, u.id, { mode: 'deleted (no trip records)', reason, email: u.email });
  bump(STAFF);
  return 'deleted';
}

route('DELETE', '/api/admin/riders/:id', async (ctx) => {
  staff(ctx, 'records.delete');
  const u = db.find('users', (x) => x.id === ctx.params.id && x.role === 'rider' && x.status !== 'deleted');
  if (!u) throw new HttpError(404, 'Rider not found.');
  return { result: deleteAccount(ctx, u) };
});

// ---- drivers ------------------------------------------------------------

route('GET', '/api/admin/drivers', async (ctx) => {
  staff(ctx, 'drivers.view');
  const { q, status } = ctx.query;
  const list = db.data.drivers
    .map((d) => driverView(d))
    .filter((d) => d.status !== 'deleted')
    .filter((d) => !status || d.driverStatus === status || (status === 'online' && d.online) || (status === 'alerts' && (d.expired || d.expiringSoon)))
    .filter((d) => matches(q, d.name, d.email, d.phone, d.vehicle && d.vehicle.plate))
    .sort(byNewest).slice(0, 300);
  return { drivers: list, documentAlerts: documentAlerts() };
});

route('GET', '/api/admin/drivers/:id', async (ctx) => {
  staff(ctx, 'drivers.view');
  const d = db.find('drivers', (x) => x.userId === ctx.params.id);
  if (!d) throw new HttpError(404, 'Driver not found.');
  return { driver: driverView(d, true) };
});

route('POST', '/api/admin/drivers', async (ctx) => {
  staff(ctx, 'drivers.manage');
  const { user, password } = createAccount(ctx, 'driver');
  db.insert('drivers', { userId: user.id, status: 'applying', online: false, documents: [], vehicleId: null, license: null, insurance: null, location: null, lastSeenAt: null, tripCount: 0, createdAt: db.now() });
  audit(ctx, 'driver.create', 'driver', user.id, { email: user.email });
  return { driver: driverView(db.find('drivers', (x) => x.userId === user.id), true), temporaryPassword: password };
});

route('PATCH', '/api/admin/drivers/:id', async (ctx) => {
  staff(ctx, 'drivers.manage');
  const d = db.find('drivers', (x) => x.userId === ctx.params.id);
  const u = d && db.byId('users', d.userId);
  if (!u || u.status === 'deleted') throw new HttpError(404, 'Driver not found.');
  const b = ctx.body;
  if (b.name) u.name = clean(b.name, 80);
  if (b.phone !== undefined) u.phone = clean(b.phone, 30);
  if (b.license) d.license = { ...d.license, ...b.license };
  if (b.insurance) d.insurance = { ...d.insurance, ...b.insurance };
  for (const doc of d.documents) {
    if (doc.type === 'license' && d.license) doc.expiresOn = d.license.expiresOn;
    if (doc.type === 'insurance' && d.insurance) doc.expiresOn = d.insurance.expiresOn;
  }
  db.save();
  audit(ctx, 'driver.edit', 'driver', u.id, { fields: Object.keys(b) });
  return { driver: driverView(d, true) };
});

route('POST', '/api/admin/drivers/:id/documents/:docId', async (ctx) => {
  const reviewer = staff(ctx, 'drivers.review');
  const d = db.find('drivers', (x) => x.userId === ctx.params.id);
  const doc = d && d.documents.find((x) => x.id === ctx.params.docId);
  if (!doc) throw new HttpError(404, 'Document not found.');
  const decision = ctx.body.decision;
  if (!['approved', 'rejected'].includes(decision)) throw new HttpError(422, 'Approve or reject.');
  const note = clean(ctx.body.note, 300);
  if (decision === 'rejected' && !note) throw new HttpError(422, 'Tell the driver why the document was rejected.');
  if (ctx.body.expiresOn) doc.expiresOn = ctx.body.expiresOn;
  doc.status = decision;
  doc.note = note || null;
  doc.reviewedBy = reviewer.email;
  doc.reviewedAt = db.now();
  doc.alerted = null;
  db.save();
  bump(d.userId, STAFF);
  if (decision === 'rejected') notify(d.userId, { title: `${doc.label} needs attention`, body: note, kind: 'account' });
  audit(ctx, `document.${decision}`, 'driver', d.userId, { document: doc.label, note: note || null });
  return { driver: driverView(d, true) };
});

/** Vehicles qualify for options by year and seats unless staff choose otherwise. */
function autoOptions(v) {
  return db.data.rideOptions.filter((o) => o.active && v.year >= (o.minVehicleYear || 0) && v.seats >= (o.minSeats || 0)).map((o) => o.id);
}

route('POST', '/api/admin/drivers/:id/status', async (ctx) => {
  staff(ctx, 'drivers.review');
  const d = db.find('drivers', (x) => x.userId === ctx.params.id);
  const u = d && db.byId('users', d.userId);
  if (!u || u.status === 'deleted') throw new HttpError(404, 'Driver not found.');
  const { action } = ctx.body;
  const note = clean(ctx.body.note || ctx.body.reason, 300);
  const before = d.status;
  if (action === 'approve') {
    const need = ['identity', 'license', 'insurance'];
    const notOk = need.filter((t) => !d.documents.find((x) => x.type === t && x.status === 'approved'));
    if (notOk.length) throw new HttpError(409, `Approve these documents first: ${notOk.join(', ')}.`);
    if (rides.documentsExpired(d)) throw new HttpError(409, 'A document has expired.');
    const v = db.byId('vehicles', d.vehicleId);
    if (!v) throw new HttpError(409, 'The driver hasn’t added a vehicle.');
    v.status = 'approved';
    if (!v.rideOptionIds || !v.rideOptionIds.length) v.rideOptionIds = autoOptions(v);
    d.status = 'approved';
    d.approvedAt = db.now();
    d.reviewNote = null;
    if (u.status !== 'active') u.status = 'active';
    notify(u.id, { title: 'You’re approved to drive', body: 'Welcome to Vela! Tap Go Online to start receiving requests.', kind: 'account' });
  } else if (action === 'reject') {
    if (!note) throw new HttpError(422, 'Tell the applicant why.');
    d.status = 'rejected';
    d.reviewNote = note;
    notify(u.id, { title: 'Application update', body: note, kind: 'account' });
  } else if (action === 'suspend' || action === 'deactivate') {
    if (!note) throw new HttpError(422, 'Give a reason — it’s recorded in the audit log.');
    if (rides.activeRideForDriver(u.id)) throw new HttpError(409, 'The driver is on a trip. Resolve the ride first.');
    d.status = action === 'suspend' ? 'suspended' : 'deactivated';
    d.online = false;
    d.reviewNote = note;
    notify(u.id, { title: action === 'suspend' ? 'Account suspended' : 'Account deactivated', body: note, kind: 'account' });
  } else if (action === 'reinstate') {
    d.status = 'approved';
    d.reviewNote = null;
    u.status = 'active';
    notify(u.id, { title: 'Account reinstated', body: 'You can go online again.', kind: 'account' });
  } else {
    throw new HttpError(422, 'Unknown action.');
  }
  db.save();
  bump(u.id, STAFF);
  audit(ctx, `driver.${action}`, 'driver', u.id, { before, after: d.status, note: note || null });
  return { driver: driverView(d, true) };
});

route('DELETE', '/api/admin/drivers/:id', async (ctx) => {
  staff(ctx, 'records.delete');
  const u = db.find('users', (x) => x.id === ctx.params.id && x.role === 'driver' && x.status !== 'deleted');
  if (!u) throw new HttpError(404, 'Driver not found.');
  return { result: deleteAccount(ctx, u) };
});

/** Driver documents and photos (staff only). */
route('GET', '/api/admin/files/:key', async (ctx) => {
  staff(ctx, 'drivers.view');
  if (!/^[0-9a-f]{32}$/.test(ctx.params.key)) throw new HttpError(404, 'Not found');
  const file = path.join(db.DATA_DIR, 'uploads', `${ctx.params.key}.jpg`);
  if (!fs.existsSync(file)) throw new HttpError(404, 'Not found');
  ctx.res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=3600' });
  ctx.res.end(fs.readFileSync(file));
  return undefined;
});

// ---- vehicles -----------------------------------------------------------

function vehicleRow(v) {
  const owner = db.byId('users', v.driverId);
  return { ...views.vehicleView(v), driverId: v.driverId, driverName: owner ? owner.name : '—', createdAt: v.createdAt, tripCount: db.data.rides.filter((r) => r.vehicleId === v.id && r.status === 'completed').length };
}

route('GET', '/api/admin/vehicles', async (ctx) => {
  staff(ctx, 'vehicles.view');
  const { q, status } = ctx.query;
  return { vehicles: db.data.vehicles.filter((v) => !status || v.status === status).map(vehicleRow).filter((v) => matches(q, v.plate, v.make, v.model, v.driverName)).sort(byNewest) };
});

function vehicleFields(b, partial) {
  const out = {};
  for (const k of ['make', 'model', 'color']) if (b[k] !== undefined) out[k] = clean(b[k], 40);
  if (b.plate !== undefined) out.plate = clean(b.plate, 10).toUpperCase();
  if (b.year !== undefined) out.year = Number(b.year);
  if (b.seats !== undefined) out.seats = Number(b.seats);
  if (Array.isArray(b.rideOptionIds)) out.rideOptionIds = b.rideOptionIds.filter((id) => db.byId('rideOptions', id));
  if (!partial && (!out.make || !out.model || !out.plate || !out.year)) throw new HttpError(422, 'Make, model, year and plate are required.');
  if (out.plate && db.find('vehicles', (v) => v.plate === out.plate && v.status !== 'deactivated' && v.id !== b.id)) throw new HttpError(409, 'That plate is already registered.');
  return out;
}

route('POST', '/api/admin/vehicles', async (ctx) => {
  staff(ctx, 'vehicles.manage');
  const d = db.find('drivers', (x) => x.userId === ctx.body.driverId);
  if (!d) throw new HttpError(422, 'Choose a driver.');
  const f = vehicleFields(ctx.body, false);
  const v = db.insert('vehicles', { id: db.id('veh'), driverId: d.userId, color: 'Black', seats: 4, ...f, status: 'pending', rideOptionIds: f.rideOptionIds || [], createdAt: db.now() });
  if (!d.vehicleId) d.vehicleId = v.id;
  db.save();
  audit(ctx, 'vehicle.create', 'vehicle', v.id, f);
  return { vehicle: vehicleRow(v) };
});

route('PATCH', '/api/admin/vehicles/:id', async (ctx) => {
  staff(ctx, 'vehicles.manage');
  const v = db.byId('vehicles', ctx.params.id);
  if (!v) throw new HttpError(404, 'Vehicle not found.');
  const f = vehicleFields({ ...ctx.body, id: v.id }, true);
  Object.assign(v, f);
  db.save();
  bump(v.driverId, STAFF);
  audit(ctx, 'vehicle.edit', 'vehicle', v.id, f);
  return { vehicle: vehicleRow(v) };
});

route('POST', '/api/admin/vehicles/:id/status', async (ctx) => {
  staff(ctx, 'vehicles.manage');
  const v = db.byId('vehicles', ctx.params.id);
  if (!v) throw new HttpError(404, 'Vehicle not found.');
  const status = ctx.body.status;
  if (!['approved', 'suspended', 'deactivated'].includes(status)) throw new HttpError(422, 'Unknown status.');
  if (status !== 'approved' && rides.activeRideForDriver(v.driverId) && rides.activeRideForDriver(v.driverId).vehicleId === v.id) throw new HttpError(409, 'This vehicle is on an active trip.');
  const before = v.status;
  v.status = status;
  if (status === 'approved' && !v.rideOptionIds.length) v.rideOptionIds = autoOptions(v);
  if (status !== 'approved') { const d = db.find('drivers', (x) => x.userId === v.driverId); if (d && d.vehicleId === v.id) d.online = false; }
  db.save();
  bump(v.driverId, STAFF);
  audit(ctx, `vehicle.${status}`, 'vehicle', v.id, { before, reason: clean(ctx.body.reason, 300) || null });
  return { vehicle: vehicleRow(v) };
});

route('DELETE', '/api/admin/vehicles/:id', async (ctx) => {
  staff(ctx, 'records.delete');
  const v = db.byId('vehicles', ctx.params.id);
  if (!v) throw new HttpError(404, 'Vehicle not found.');
  if (db.data.rides.some((r) => r.vehicleId === v.id)) throw new HttpError(409, 'This vehicle has trip records, so it can only be deactivated.');
  db.remove('vehicles', (x) => x.id === v.id);
  for (const d of db.data.drivers) if (d.vehicleId === v.id) { d.vehicleId = null; d.online = false; }
  db.save();
  audit(ctx, 'vehicle.delete', 'vehicle', v.id, { plate: v.plate });
  return { ok: true };
});

// ---- service areas ------------------------------------------------------

function areaFields(b, partial) {
  const out = {};
  if (b.name !== undefined) out.name = clean(b.name, 60);
  if (b.center) {
    const c = { lat: Number(b.center.lat), lng: Number(b.center.lng) };
    if (!geo.validPoint(c)) throw new HttpError(422, 'Enter a valid center point.');
    out.center = c;
  }
  if (b.radiusKm !== undefined) { out.radiusKm = Number(b.radiusKm); if (!(out.radiusKm > 0 && out.radiusKm <= 20040)) throw new HttpError(422, 'Radius must be 1–20,040 km (20,040 km covers the whole world).'); }
  if (b.surgeMultiplier !== undefined) { out.surgeMultiplier = Number(b.surgeMultiplier); if (!(out.surgeMultiplier >= 1 && out.surgeMultiplier <= 3)) throw new HttpError(422, 'Busy-time multiplier must be between 1 and 3.'); }
  if (b.currency !== undefined) out.currency = clean(b.currency, 3).toUpperCase();
  if (b.taxPct !== undefined) { out.taxPct = Number(b.taxPct); if (!(out.taxPct >= 0 && out.taxPct <= 30)) throw new HttpError(422, 'Tax rate must be 0–30%.'); }
  if (b.taxName !== undefined) out.taxName = clean(b.taxName, 20) || 'Tax';
  if (b.active !== undefined) out.active = !!b.active;
  if (Array.isArray(b.rideOptionIds)) out.rideOptionIds = b.rideOptionIds;
  if (!partial && (!out.name || !out.center || !out.radiusKm)) throw new HttpError(422, 'Name, center and radius are required.');
  return out;
}

route('GET', '/api/admin/areas', async (ctx) => { staff(ctx, 'areas.view'); return { areas: db.data.serviceAreas }; });

route('POST', '/api/admin/areas', async (ctx) => {
  staff(ctx, 'areas.manage');
  const a = db.insert('serviceAreas', { id: db.id('area'), currency: 'USD', surgeMultiplier: 1, taxPct: 0, taxName: 'Tax', active: true, rideOptionIds: null, ...areaFields(ctx.body, false), createdAt: db.now() });
  audit(ctx, 'area.create', 'area', a.id, { name: a.name });
  return { area: a };
});

route('PATCH', '/api/admin/areas/:id', async (ctx) => {
  staff(ctx, 'areas.manage');
  const a = db.byId('serviceAreas', ctx.params.id);
  if (!a) throw new HttpError(404, 'Area not found.');
  const f = areaFields(ctx.body, true);
  const before = { ...a };
  Object.assign(a, f);
  db.save();
  audit(ctx, 'area.edit', 'area', a.id, { before: Object.fromEntries(Object.keys(f).map((k) => [k, before[k]])), after: f });
  return { area: a };
});

route('DELETE', '/api/admin/areas/:id', async (ctx) => {
  staff(ctx, 'records.delete');
  const a = db.byId('serviceAreas', ctx.params.id);
  if (!a) throw new HttpError(404, 'Area not found.');
  if (db.data.rides.some((r) => r.areaId === a.id)) throw new HttpError(409, 'This area has trip records, so it can only be deactivated.');
  db.remove('serviceAreas', (x) => x.id === a.id);
  audit(ctx, 'area.delete', 'area', a.id, { name: a.name });
  return { ok: true };
});

// ---- ride options & pricing --------------------------------------------

const OPTION_MONEY = ['baseFareCents', 'perKmCents', 'perMinCents', 'minimumFareCents', 'bookingFeeCents', 'cancelFeeCents'];

function optionFields(b, partial) {
  const out = {};
  for (const k of ['name', 'description', 'icon']) if (b[k] !== undefined) out[k] = clean(b[k], k === 'description' ? 120 : 40);
  for (const k of OPTION_MONEY) if (b[k] !== undefined) out[k] = cents(b[k]);
  for (const k of ['seats', 'minSeats', 'minVehicleYear', 'sort']) if (b[k] !== undefined) out[k] = Number(b[k]) || 0;
  if (b.commissionPct !== undefined) { out.commissionPct = Number(b.commissionPct); if (!(out.commissionPct >= 0 && out.commissionPct <= 60)) throw new HttpError(422, 'Commission must be 0–60%.'); }
  if (b.active !== undefined) out.active = !!b.active;
  if (!partial && (!out.name || OPTION_MONEY.some((k) => out[k] === undefined))) throw new HttpError(422, 'Name and all prices are required.');
  return out;
}

route('GET', '/api/admin/ride-options', async (ctx) => { staff(ctx, 'pricing.view'); return { options: [...db.data.rideOptions].sort((a, b) => a.sort - b.sort) }; });

route('POST', '/api/admin/ride-options', async (ctx) => {
  staff(ctx, 'pricing.manage');
  const o = db.insert('rideOptions', { id: db.id('opt'), seats: 4, icon: 'car.fill', minSeats: 4, minVehicleYear: 2012, commissionPct: 25, active: true, sort: db.data.rideOptions.length + 1, ...optionFields(ctx.body, false), createdAt: db.now() });
  audit(ctx, 'ride_option.create', 'ride_option', o.id, { name: o.name });
  return { option: o };
});

route('PATCH', '/api/admin/ride-options/:id', async (ctx) => {
  staff(ctx, 'pricing.manage');
  const o = db.byId('rideOptions', ctx.params.id);
  if (!o) throw new HttpError(404, 'Option not found.');
  const f = optionFields(ctx.body, true);
  const before = Object.fromEntries(Object.keys(f).map((k) => [k, o[k]]));
  Object.assign(o, f);
  db.save();
  audit(ctx, 'pricing.edit', 'ride_option', o.id, { before, after: f });
  return { option: o };
});

route('DELETE', '/api/admin/ride-options/:id', async (ctx) => {
  staff(ctx, 'records.delete');
  const o = db.byId('rideOptions', ctx.params.id);
  if (!o) throw new HttpError(404, 'Option not found.');
  if (db.data.rides.some((r) => r.optionId === o.id)) throw new HttpError(409, 'This option has trip records, so it can only be deactivated.');
  db.remove('rideOptions', (x) => x.id === o.id);
  for (const v of db.data.vehicles) v.rideOptionIds = (v.rideOptionIds || []).filter((id) => id !== o.id);
  db.save();
  audit(ctx, 'ride_option.delete', 'ride_option', o.id, { name: o.name });
  return { ok: true };
});

// ---- backups --------------------------------------------------------------

route('GET', '/api/admin/backups', async (ctx) => {
  staff(ctx, 'backups.manage');
  return { daily: backup.list() };
});

route('GET', '/api/admin/backups/download', async (ctx) => {
  staff(ctx, 'backups.manage');
  audit(ctx, 'backup.download', 'backup', null, {});
  const day = new Date().toISOString().slice(0, 10);
  ctx.res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Disposition': `attachment; filename="vela-backup-${day}.tar.gz"`, 'Cache-Control': 'no-store' });
  await backup.streamFull(ctx.res);
  return undefined;
});

// ---- payments & payouts -------------------------------------------------

route('GET', '/api/admin/payments', async (ctx) => {
  staff(ctx, 'payments.view');
  const { type, status, q } = ctx.query;
  const list = db.data.transactions.filter((t) => (!type || t.type === type) && (!status || t.status === status))
    .map(txView).filter((t) => matches(q, t.id, t.rideId, t.userName, t.method)).sort(byNewest).slice(0, 500);
  return { transactions: list, provider: payments.PROVIDER };
});

function unpaidByDriver() {
  const map = new Map();
  for (const r of db.data.rides) {
    if (!r.driverId || !r.earnings || r.earnings.payoutId) continue;
    // Cash the driver already collected counts against what Vela owes them.
    const net = r.earnings.driverCents - (r.earnings.cashCollectedCents || 0);
    if (net === 0 && !r.earnings.cashCollectedCents) continue;
    const e = map.get(r.driverId) || { driverId: r.driverId, amountCents: 0, rideIds: [] };
    e.amountCents += net;
    e.rideIds.push(r.id);
    map.set(r.driverId, e);
  }
  return [...map.values()];
}

route('GET', '/api/admin/payouts', async (ctx) => {
  staff(ctx, 'payouts.view');
  const name = (id) => (db.byId('users', id) || {}).name || '—';
  return {
    payouts: [...db.data.payouts].sort(byNewest).map((p) => ({ ...p, driverName: name(p.driverId), trips: p.rideIds.length })),
    unpaid: unpaidByDriver().map((e) => ({ ...e, driverName: name(e.driverId), trips: e.rideIds.length })),
  };
});

route('POST', '/api/admin/payouts/run', async (ctx) => {
  staff(ctx, 'payouts.manage');
  const created = [];
  for (const e of unpaidByDriver().filter((x) => x.amountCents > 0)) {
    const p = db.insert('payouts', { id: db.id('pay'), driverId: e.driverId, amountCents: e.amountCents, rideIds: e.rideIds, status: 'processing', createdAt: db.now(), createdBy: ctx.user.email });
    for (const id of e.rideIds) db.byId('rides', id).earnings.payoutId = p.id;
    notify(e.driverId, { title: 'Payout on its way', body: `${rides.fmt(e.amountCents)} is being sent to your bank account.`, kind: 'payout' });
    created.push(p);
  }
  db.save();
  audit(ctx, 'payout.run', 'payout', null, { count: created.length, totalCents: created.reduce((s, p) => s + p.amountCents, 0) });
  return { created: created.length };
});

route('POST', '/api/admin/payouts/:id/status', async (ctx) => {
  staff(ctx, 'payouts.manage');
  const p = db.byId('payouts', ctx.params.id);
  if (!p) throw new HttpError(404, 'Payout not found.');
  const { status } = ctx.body;
  if (p.status !== 'processing') throw new HttpError(409, 'Only processing payouts can be updated.');
  if (status === 'paid') {
    p.status = 'paid'; p.paidAt = db.now();
    notify(p.driverId, { title: 'Payout sent', body: `${rides.fmt(p.amountCents)} has been paid to your bank account.`, kind: 'payout' });
  } else if (status === 'failed') {
    const reason = clean(ctx.body.reason, 200);
    if (!reason) throw new HttpError(422, 'Give a reason.');
    p.status = 'failed'; p.failureReason = reason;
    for (const id of p.rideIds) db.byId('rides', id).earnings.payoutId = null; // goes into the next run
    notify(p.driverId, { title: 'Payout failed', body: `${reason}. Update your bank details in Vela Driver.`, kind: 'payout' });
  } else throw new HttpError(422, 'Mark as paid or failed.');
  db.save();
  bump(p.driverId);
  audit(ctx, `payout.${status}`, 'payout', p.id, { amountCents: p.amountCents, reason: p.failureReason || null });
  return { payout: p };
});

// ---- support ------------------------------------------------------------

route('GET', '/api/admin/support', async (ctx) => {
  staff(ctx, 'support.view');
  const { status, priority, q } = ctx.query;
  const list = db.data.supportCases
    .filter((c) => (!status || (status === 'open' ? c.status !== 'resolved' : c.status === status)) && (!priority || c.priority === priority))
    .map((c) => views.supportCase(c, { forStaff: true }))
    .filter((c) => matches(q, c.subject, c.userName, c.rideId))
    .sort((a, b) => (a.priority === 'urgent') - (b.priority === 'urgent') || Date.parse(a.updatedAt) - Date.parse(b.updatedAt)).reverse();
  return { cases: list };
});

route('GET', '/api/admin/support/:id', async (ctx) => {
  staff(ctx, 'support.view');
  const c = db.byId('supportCases', ctx.params.id);
  if (!c) throw new HttpError(404, 'Case not found.');
  const u = db.byId('users', c.userId);
  return { case: { ...views.supportCase(c, { forStaff: true }), user: personView(u) } };
});

route('POST', '/api/admin/support/:id', async (ctx) => {
  const user = staff(ctx, 'support.manage');
  const c = db.byId('supportCases', ctx.params.id);
  if (!c) throw new HttpError(404, 'Case not found.');
  const { text, internal, status, assignToMe } = ctx.body;
  if (clean(text)) {
    c.messages.push({ from: 'support', staffName: user.name.split(' ')[0], text: clean(text, 2000), at: db.now(), internal: !!internal });
    if (!internal) notify(c.userId, { title: 'Vela Support replied', body: clean(text, 140), kind: 'support' });
  }
  if (assignToMe) c.assignedTo = user.email;
  if (status && ['open', 'in_progress', 'resolved'].includes(status) && status !== c.status) {
    audit(ctx, 'support.status', 'support_case', c.id, { from: c.status, to: status });
    c.status = status;
  }
  c.updatedAt = db.now();
  db.save();
  bump(STAFF, c.userId);
  return { case: views.supportCase(c, { forStaff: true }) };
});

// ---- reports ------------------------------------------------------------

route('GET', '/api/admin/reports', async (ctx) => {
  staff(ctx, 'reports.view');
  const days = Math.min(Math.max(Number(ctx.query.days || 14), 1), 365);
  const rows = [];
  for (let i = days - 1; i >= 0; i--) {
    const day = new Date(); day.setHours(0, 0, 0, 0); day.setDate(day.getDate() - i);
    const from = day.getTime(), to = from + 86_400_000;
    const inDay = db.data.rides.filter((r) => { const t = Date.parse(r.createdAt); return t >= from && t < to; });
    const done = inDay.filter((r) => r.status === 'completed');
    const refunds = db.data.transactions.filter((t) => t.type === 'refund' && t.status === 'succeeded' && Date.parse(t.createdAt) >= from && Date.parse(t.createdAt) < to);
    const charged = inDay.filter((r) => r.earnings);
    rows.push({
      date: day.toISOString().slice(0, 10), requested: inDay.length, completed: done.length,
      canceled: inDay.filter((r) => r.status === 'canceled').length, noDrivers: inDay.filter((r) => r.status === 'no_drivers').length,
      grossCents: charged.reduce((s, r) => s + r.finalFare.totalCents, 0),
      driverCents: charged.reduce((s, r) => s + r.earnings.driverCents, 0),
      platformCents: charged.reduce((s, r) => s + r.earnings.platformCents, 0),
      taxCents: charged.reduce((s, r) => s + (r.earnings.taxCents || 0), 0),
      refundsCents: refunds.reduce((s, t) => s + t.amountCents, 0),
      failedPaymentsCents: inDay.filter((r) => r.payment.status === 'failed').reduce((s, r) => s + r.payment.dueCents, 0),
    });
  }
  if (ctx.query.format === 'csv') {
    const header = Object.keys(rows[0]);
    const csv = [header.join(','), ...rows.map((r) => header.map((h) => r[h]).join(','))].join('\n');
    ctx.res.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': `attachment; filename="vela-report-${days}d.csv"` });
    ctx.res.end(csv);
    audit(ctx, 'report.export', 'report', null, { days });
    return undefined;
  }
  const completed = db.data.rides.filter((r) => r.status === 'completed');
  return {
    rows,
    ratings: { driverAvg: avg(completed.map((r) => r.ratings.byRider && r.ratings.byRider.stars)), riderAvg: avg(completed.map((r) => r.ratings.byDriver && r.ratings.byDriver.stars)) },
  };
});

const avg = (xs) => { const v = xs.filter(Boolean); return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 100) / 100 : null; };

// ---- audit + staff ------------------------------------------------------

route('GET', '/api/admin/audit', async (ctx) => {
  staff(ctx, 'audit.view');
  const { q } = ctx.query;
  return { entries: [...db.data.auditLog].reverse().filter((e) => matches(q, e.action, e.adminEmail, e.targetId, JSON.stringify(e.details))).slice(0, 500) };
});

route('GET', '/api/admin/staff', async (ctx) => {
  staff(ctx, 'staff.manage');
  return { staff: db.data.users.filter((u) => u.role === 'admin').map(staffView), roles: Object.entries(ROLES).map(([id, r]) => ({ id, label: r.label, permissions: r.perms })) };
});

route('POST', '/api/admin/staff', async (ctx) => {
  staff(ctx, 'staff.manage');
  if (!ROLES[ctx.body.adminRole]) throw new HttpError(422, 'Choose a role.');
  const { user, password } = createAccount(ctx, 'admin');
  user.adminRole = ctx.body.adminRole;
  user.mfaEnabled = false;
  user.mustChangePassword = true;
  db.save();
  audit(ctx, 'staff.create', 'staff', user.id, { email: user.email, role: user.adminRole });
  return { staff: staffView(user), temporaryPassword: password };
});

route('PATCH', '/api/admin/staff/:id', async (ctx) => {
  const me = staff(ctx, 'staff.manage');
  const u = db.find('users', (x) => x.id === ctx.params.id && x.role === 'admin');
  if (!u) throw new HttpError(404, 'Staff member not found.');
  if (u.id === me.id && (ctx.body.status || ctx.body.adminRole)) throw new HttpError(409, 'You can’t change your own role or status.');
  const before = { adminRole: u.adminRole, status: u.status };
  if (ctx.body.adminRole) { if (!ROLES[ctx.body.adminRole]) throw new HttpError(422, 'Unknown role.'); u.adminRole = ctx.body.adminRole; }
  if (ctx.body.status) {
    if (!['active', 'suspended', 'deactivated'].includes(ctx.body.status)) throw new HttpError(422, 'Unknown status.');
    u.status = ctx.body.status;
    if (u.status !== 'active') auth.endAllSessions(u.id);
  }
  if (ctx.body.resetMfa) { u.mfaEnabled = false; u.mfaSecret = null; auth.endAllSessions(u.id); }
  let password;
  if (ctx.body.resetPassword) { password = tempPassword(); u.passwordHash = auth.hashPassword(password); u.mustChangePassword = true; auth.endAllSessions(u.id); }
  db.save();
  audit(ctx, 'staff.edit', 'staff', u.id, { before, after: { adminRole: u.adminRole, status: u.status }, resetMfa: !!ctx.body.resetMfa, resetPassword: !!ctx.body.resetPassword });
  return { staff: staffView(u), temporaryPassword: password };
});

module.exports = { ROLES, can };
