'use strict';
// Ride lifecycle, driver matching, live tracking and payments for a ride.
//
//   searching → accepted → arrived → in_progress → completed
//        ↘ no_drivers        ↘ canceled (rider, driver no-show, or staff)
//
// Every function here is safe to call twice: state checks make repeated
// actions no-ops, and every payment uses an idempotency key derived from the
// ride, so a retry after a dropped connection can't duplicate a ride or charge.

const crypto = require('crypto');
const db = require('./db');
const geo = require('./geo');
const pricing = require('./pricing');
const payments = require('./payments');
const { notify, notifyStaff, bump, STAFF } = require('./notify');

const env = (k, d) => Number(process.env[k] || d);
const OFFER_TIMEOUT_S = env('OFFER_TIMEOUT_S', 20);
const SEARCH_TIMEOUT_S = env('SEARCH_TIMEOUT_S', 120);
const LOCATION_FRESH_S = env('LOCATION_FRESH_S', 60);
const GPS_STALE_S = env('GPS_STALE_S', 30);
const DRIVER_UNREACHABLE_S = env('DRIVER_UNREACHABLE_S', 90);
const NO_SHOW_WAIT_S = env('NO_SHOW_WAIT_S', 300);
const FREE_CANCEL_S = env('FREE_CANCEL_S', 120);
const MATCH_RADIUS_KM = env('MATCH_RADIUS_KM', 15);
const PIN_MAX_ATTEMPTS = 5;

const ACTIVE = ['searching', 'accepted', 'arrived', 'in_progress'];
const STATUS_LABEL = {
  searching: 'Finding a driver',
  accepted: 'Driver on the way',
  arrived: 'Driver has arrived',
  in_progress: 'On trip',
  completed: 'Ride complete',
  canceled: 'Ride canceled',
  no_drivers: 'No drivers available',
};

class RideError extends Error {
  constructor(message, status = 409) { super(message); this.status = status; }
}

const ms = (iso) => (iso ? Date.parse(iso) : 0);
const ago = (iso) => (Date.now() - ms(iso)) / 1000;
const driverRec = (userId) => db.find('drivers', (d) => d.userId === userId);
const optionOf = (ride) => db.byId('rideOptions', ride.optionId);
const areaOf = (ride) => db.byId('serviceAreas', ride.areaId);

function touch(ride, status, by, note) {
  if (status) {
    ride.status = status;
    ride.timeline.push({ status, at: db.now(), by, note: note || null });
  }
  ride.updatedAt = db.now();
  ride.version = (ride.version || 0) + 1;
  db.save();
  bump(ride.riderId, ride.driverId, STAFF);
}

function activeRideForRider(userId) {
  return db.find('rides', (r) => r.riderId === userId && ACTIVE.includes(r.status));
}

function activeRideForDriver(userId) {
  return db.find('rides', (r) => r.driverId === userId && ['accepted', 'arrived', 'in_progress'].includes(r.status));
}

function pendingOfferForDriver(userId) {
  for (const r of db.data.rides) {
    if (r.status !== 'searching') continue;
    const o = r.offers.find((x) => x.driverId === userId && x.status === 'pending');
    if (o && ms(o.expiresAt) > Date.now()) return { ride: r, offer: o };
  }
  return null;
}

function outstandingBalance(userId) {
  return db.filter('rides', (r) => r.riderId === userId && r.payment && r.payment.status === 'failed')
    .reduce((sum, r) => sum + r.payment.dueCents, 0);
}

// ---- Driver eligibility -------------------------------------------------

function documentsExpired(driver) {
  const today = new Date().toISOString().slice(0, 10);
  return (driver.documents || []).some((d) => d.expiresOn && d.expiresOn < today);
}

/** Reasons a driver can't go online right now (empty = OK). */
function onlineBlockers(driver) {
  const user = db.byId('users', driver.userId);
  const reasons = [];
  if (!user || user.status !== 'active') reasons.push('Your account is not active.');
  if (driver.status !== 'approved') reasons.push('Your application hasn’t been approved yet.');
  if (documentsExpired(driver)) reasons.push('A document has expired. Upload a new one in Account → Documents.');
  const vehicle = db.byId('vehicles', driver.vehicleId);
  if (!vehicle || vehicle.status !== 'approved') reasons.push('Your vehicle isn’t approved.');
  return reasons;
}

function eligibleDrivers(ride, exclude = new Set()) {
  const out = [];
  for (const d of db.data.drivers) {
    if (!d.online || exclude.has(d.userId) || onlineBlockers(d).length) continue;
    if (!d.location || ago(d.location.at) > LOCATION_FRESH_S) continue;
    const vehicle = db.byId('vehicles', d.vehicleId);
    if (!vehicle || !(vehicle.rideOptionIds || []).includes(ride.optionId)) continue;
    if (activeRideForDriver(d.userId) || pendingOfferForDriver(d.userId)) continue;
    const dist = geo.haversine(d.location, ride.pickup);
    if (dist > MATCH_RADIUS_KM * 1000) continue;
    out.push({ driver: d, dist });
  }
  return out.sort((a, b) => a.dist - b.dist);
}

/** Pickup ETA from the nearest free driver for an option, or null if none. */
function nearestEtaFor(optionId, point) {
  const best = eligibleDrivers({ optionId, pickup: point })[0];
  return best ? geo.estimateDriveSeconds(best.driver.location, point) : null;
}

// ---- Requesting ---------------------------------------------------------

function newPin() {
  return String(crypto.randomInt(0, 10000)).padStart(4, '0');
}

function requestRide(user, { quoteId, optionId, paymentMethodId, note, clientKey }) {
  if (clientKey) {
    const same = db.find('rides', (r) => r.riderId === user.id && r.clientKey === clientKey);
    if (same) return same;
  }
  if (activeRideForRider(user.id)) throw new RideError('You already have a ride in progress.');
  const due = outstandingBalance(user.id);
  if (due > 0) {
    const owed = db.find('rides', (r) => r.riderId === user.id && r.payment && r.payment.status === 'failed');
    throw new RideError(`Please pay your outstanding balance of ${fmt(due, owed && owed.currency)} first.`, 402);
  }

  const quote = db.byId('quotes', quoteId);
  if (!quote || (quote.userId && quote.userId !== user.id)) throw new RideError('That price is no longer available. Please try again.', 404);
  if (ms(quote.expiresAt) < Date.now()) throw new RideError('Prices have changed. Please review the new fare.', 410);
  const quoted = quote.options.find((o) => o.optionId === optionId);
  const option = db.byId('rideOptions', optionId);
  if (!quoted || !option || !option.active) throw new RideError('That ride option isn’t available.', 422);
  const method = db.find('paymentMethods', (m) => m.id === paymentMethodId && m.userId === user.id);
  if (!method) throw new RideError('Add a payment method first.', 402);

  const rideId = db.id('ride');
  const isCash = method.type === 'cash';
  // Cash rides place no hold: the driver collects the fare at drop-off.
  const auth = isCash ? { id: null, status: 'succeeded', methodLabel: 'Cash' } : payments.authorize({
    method, amountCents: quoted.fareCents, currency: quote.currency, rideId, userId: user.id,
    key: `ride-auth:${user.id}:${clientKey || rideId}`,
  });
  if (auth.status !== 'succeeded') {
    throw new RideError(`${auth.failureReason} Try another payment method.`, 402);
  }

  const ride = db.insert('rides', {
    id: rideId,
    clientKey: clientKey || null,
    riderId: user.id,
    driverId: null,
    vehicleId: null,
    optionId,
    areaId: quote.areaId,
    quoteId,
    currency: quote.currency,
    pickup: quote.pickup,
    dropoff: quote.dropoff,
    note: (note || '').slice(0, 200) || null,
    route: { distanceM: quote.distanceM, durationS: quote.durationS, path: quote.path, source: quote.routeSource },
    fare: { totalCents: quoted.fareCents, lines: quoted.lines, bookingFeeCents: quoted.bookingFeeCents },
    finalFare: null,
    earnings: null,
    pin: newPin(),
    pinAttempts: 0,
    pinVerifiedAt: null,
    status: 'searching',
    timeline: [{ status: 'searching', at: db.now(), by: 'rider' }],
    offers: [],
    excludedDrivers: [],
    searchStartedAt: db.now(),
    flags: [],
    payment: { status: isCash ? 'cash_due' : 'authorized', type: isCash ? 'cash' : 'card', authId: auth.id, methodId: method.id, methodLabel: auth.methodLabel, dueCents: 0 },
    refundedCents: 0,
    cancel: null,
    ratings: { byRider: null, byDriver: null },
    tracking: { distanceM: 0, last: null },
    shareToken: crypto.randomBytes(12).toString('base64url'),
    createdAt: db.now(),
    updatedAt: db.now(),
    version: 1,
  });
  bump(user.id, STAFF);
  dispatch(ride);
  return ride;
}

// ---- Matching -----------------------------------------------------------

/** Sends the ride to the next best driver, or gives up after SEARCH_TIMEOUT_S. */
function dispatch(ride) {
  if (ride.status !== 'searching') return;
  const pending = ride.offers.find((o) => o.status === 'pending');
  if (pending) {
    if (ms(pending.expiresAt) > Date.now()) return;
    pending.status = 'expired';
    pending.respondedAt = db.now();
    bump(pending.driverId);
  }
  if (ago(ride.searchStartedAt) > SEARCH_TIMEOUT_S) {
    endSearch(ride);
    return;
  }
  // Skip drivers who declined, and anyone offered in the last 60 s.
  const exclude = new Set(ride.excludedDrivers);
  for (const o of ride.offers) {
    if (o.status === 'declined' || ago(o.sentAt) < 60) exclude.add(o.driverId);
  }
  const next = eligibleDrivers(ride, exclude)[0];
  if (!next) {
    if (pending) touch(ride);
    return;
  }
  const d = next.driver;
  const pickupEtaS = geo.estimateDriveSeconds(d.location, ride.pickup);
  const option = optionOf(ride);
  const est = pricing.splitEarnings(option, ride.fare.totalCents, ride.fare.bookingFeeCents, pricing.stepFor(areaOf(ride)));
  ride.offers.push({
    driverId: d.userId, status: 'pending', sentAt: db.now(),
    expiresAt: new Date(Date.now() + OFFER_TIMEOUT_S * 1000).toISOString(),
    pickupDistanceM: Math.round(next.dist * geo.ROAD_FACTOR), pickupEtaS, estEarningsCents: est.driverCents,
  });
  touch(ride);
  notify(d.userId, { title: 'New ride request', body: `${Math.max(1, Math.round(pickupEtaS / 60))} min away · ${fmt(est.driverCents, ride.currency)} estimated`, rideId: ride.id, kind: 'offer' });
}

function endSearch(ride) {
  releaseHold(ride);
  ride.flags = [...new Set([...ride.flags, 'unassigned'])];
  touch(ride, 'no_drivers', 'system');
  notify(ride.riderId, { title: 'No drivers available', body: 'All nearby drivers are busy. You have not been charged. Please try again in a few minutes.', rideId: ride.id, kind: 'ride' });
  notifyStaff({ title: 'Ride unassigned', body: `No driver accepted ride ${ride.id.slice(-6)} from ${ride.pickup.address}.`, rideId: ride.id });
}

function driverAccept(driverUserId, rideId) {
  const ride = db.byId('rides', rideId);
  if (!ride) throw new RideError('Ride not found.', 404);
  if (ride.driverId === driverUserId && ride.status !== 'searching') return ride; // repeated tap / retry
  const offer = ride.offers.find((o) => o.driverId === driverUserId && o.status === 'pending');
  if (ride.status !== 'searching' || !offer) throw new RideError('This request is no longer available.', 410);
  if (ms(offer.expiresAt) < Date.now() - 3000) { // 3 s grace for slow networks
    offer.status = 'expired';
    db.save();
    throw new RideError('This request expired.', 410);
  }
  const driver = driverRec(driverUserId);
  if (onlineBlockers(driver).length) throw new RideError(onlineBlockers(driver)[0], 403);
  offer.status = 'accepted';
  offer.respondedAt = db.now();
  ride.driverId = driverUserId;
  ride.vehicleId = driver.vehicleId;
  ride.acceptedAt = db.now();
  ride.flags = ride.flags.filter((f) => f !== 'unassigned');
  touch(ride, 'accepted', 'driver');
  const name = db.byId('users', driverUserId).name.split(' ')[0];
  notify(ride.riderId, { title: 'Your driver is on the way', body: `${name} accepted your ride.`, rideId: ride.id, kind: 'ride' });
  return ride;
}

function driverDecline(driverUserId, rideId) {
  const ride = db.byId('rides', rideId);
  const offer = ride && ride.offers.find((o) => o.driverId === driverUserId && o.status === 'pending');
  if (!offer) return;
  offer.status = 'declined';
  offer.respondedAt = db.now();
  bump(driverUserId);
  dispatch(ride);
}

// ---- Trip steps (driver) ------------------------------------------------

function ownRide(driverUserId, rideId) {
  const ride = db.byId('rides', rideId);
  if (!ride || ride.driverId !== driverUserId) throw new RideError('Ride not found.', 404);
  return ride;
}

function markArrived(driverUserId, rideId) {
  const ride = ownRide(driverUserId, rideId);
  if (ride.status === 'arrived') return ride;
  if (ride.status !== 'accepted') throw new RideError('You can only mark arrival while heading to the pickup.');
  const d = driverRec(driverUserId);
  if (d.location && ago(d.location.at) < GPS_STALE_S && geo.haversine(d.location, ride.pickup) > 1000) {
    throw new RideError('You’re more than 1 km from the pickup. Drive closer before marking arrived.', 422);
  }
  ride.arrivedAt = db.now();
  touch(ride, 'arrived', 'driver');
  notify(ride.riderId, { title: 'Your driver has arrived', body: 'Meet your driver and share your pickup PIN from the app.', rideId: ride.id, kind: 'ride' });
  return ride;
}

function verifyPin(driverUserId, rideId, pin) {
  const ride = ownRide(driverUserId, rideId);
  if (ride.pinVerifiedAt) return ride;
  if (ride.status !== 'arrived') throw new RideError('Mark that you’ve arrived first.');
  if (ride.pinAttempts >= PIN_MAX_ATTEMPTS) throw new RideError('Too many wrong PINs. Contact support from the trip screen.', 423);
  if (String(pin) !== ride.pin) {
    ride.pinAttempts += 1;
    touch(ride);
    if (ride.pinAttempts >= PIN_MAX_ATTEMPTS) {
      notifyStaff({ title: 'PIN locked', body: `Driver entered the wrong PIN ${PIN_MAX_ATTEMPTS} times on ride ${ride.id.slice(-6)}.`, rideId: ride.id });
    }
    throw new RideError(`That PIN doesn’t match. ${PIN_MAX_ATTEMPTS - ride.pinAttempts} attempts left.`, 422);
  }
  ride.pinVerifiedAt = db.now();
  touch(ride, null);
  return ride;
}

function startTrip(driverUserId, rideId) {
  const ride = ownRide(driverUserId, rideId);
  if (ride.status === 'in_progress') return ride;
  if (ride.status !== 'arrived' || !ride.pinVerifiedAt) throw new RideError('Verify the rider’s PIN before starting the trip.');
  ride.startedAt = db.now();
  const d = driverRec(driverUserId);
  ride.tracking = { distanceM: 0, last: d.location ? { lat: d.location.lat, lng: d.location.lng } : null };
  touch(ride, 'in_progress', 'driver');
  notify(ride.riderId, { title: 'Trip started', body: `Heading to ${ride.dropoff.name || ride.dropoff.address}.`, rideId: ride.id, kind: 'ride' });
  return ride;
}

function completeTrip(rideId, by = 'driver', driverUserId = null) {
  const ride = driverUserId ? ownRide(driverUserId, rideId) : db.byId('rides', rideId);
  if (ride.status === 'completed') return ride;
  if (ride.status !== 'in_progress') throw new RideError('The trip hasn’t started.');
  const option = optionOf(ride);
  const fare = pricing.finalFare(ride, option, areaOf(ride));
  ride.finalFare = fare;
  ride.completedAt = db.now();
  ride.durationS = Math.round((ms(ride.completedAt) - ms(ride.startedAt)) / 1000);
  ride.earnings = pricing.splitEarnings(option, fare.totalCents, ride.fare.bookingFeeCents, pricing.stepFor(areaOf(ride)));
  ride.earnings.payoutId = null;
  const d = driverRec(ride.driverId);
  if (d) d.tripCount = (d.tripCount || 0) + 1;
  captureFare(ride, fare.totalCents);
  ride.flags = ride.flags.filter((f) => !['gps_lost', 'driver_unreachable'].includes(f));
  touch(ride, 'completed', by);
  notify(ride.riderId, ride.payment.status === 'failed'
    ? { title: 'Payment failed', body: `We couldn’t charge ${ride.payment.methodLabel} for your ride. Please update your payment method.`, rideId: ride.id, kind: 'payment' }
    : { title: 'Thanks for riding with Vela', body: `You paid ${fmt(fare.totalCents, ride.currency)}. Rate your driver and view the receipt.`, rideId: ride.id, kind: 'ride' });
  if (by !== 'driver' && ride.driverId) notify(ride.driverId, { title: 'Trip completed by support', body: 'Dispatch ended this trip for you.', rideId: ride.id });
  return ride;
}

// ---- Payments for a ride -----------------------------------------------

function captureFare(ride, amountCents) {
  if (ride.payment.type === 'cash') {
    // The driver collected cash; record it, and net Vela's share against their next payout.
    const tx = db.insert('transactions', { id: db.id('txn'), createdAt: db.now(), provider: 'cash', gatewayRef: `cash_${ride.id.slice(-8)}`,
      type: 'cash', status: 'succeeded', amountCents, currency: ride.currency, rideId: ride.id, userId: ride.riderId,
      methodId: ride.payment.methodId, methodLabel: 'Cash', idempotencyKey: `ride-cash:${ride.id}` });
    ride.payment = { ...ride.payment, status: 'paid', captureId: null, cashTxId: tx.id, paidCents: amountCents, dueCents: 0 };
    if (ride.earnings) ride.earnings.cashCollectedCents = amountCents;
    return;
  }
  const auth = db.byId('transactions', ride.payment.authId);
  const tx = payments.capture({ auth, amountCents, key: `ride-capture:${ride.id}` });
  if (tx.status === 'succeeded') {
    ride.payment = { ...ride.payment, status: 'paid', captureId: tx.id, paidCents: amountCents, dueCents: 0 };
  } else {
    payments.voidHold({ auth, key: `ride-void:${ride.id}` });
    ride.payment = { ...ride.payment, status: 'failed', failureReason: tx.failureReason, dueCents: amountCents, paidCents: 0 };
    ride.flags = [...new Set([...ride.flags, 'payment_failed'])];
    notifyStaff({ title: 'Payment failed', body: `${fmt(amountCents, ride.currency)} on ride ${ride.id.slice(-6)}: ${tx.failureReason}`, rideId: ride.id, kind: 'payment' });
  }
}

function releaseHold(ride) {
  if (ride.payment.status === 'cash_due') { ride.payment = { ...ride.payment, status: 'voided' }; return; }
  if (ride.payment.status !== 'authorized') return;
  const auth = db.byId('transactions', ride.payment.authId);
  payments.voidHold({ auth, key: `ride-void:${ride.id}` });
  ride.payment = { ...ride.payment, status: 'voided' };
}

/** Rider pays a failed fare with a (new) card. */
function payOutstanding(user, rideId, paymentMethodId) {
  const ride = db.find('rides', (r) => r.id === rideId && r.riderId === user.id);
  if (!ride) throw new RideError('Ride not found.', 404);
  if (ride.payment.status !== 'failed') return ride;
  const method = db.find('paymentMethods', (m) => m.id === paymentMethodId && m.userId === user.id);
  if (!method) throw new RideError('Choose a payment method.', 422);
  if (method.type === 'cash') throw new RideError('Pay a balance with a card, Apple Pay or PayPal.', 422);
  const attempt = (ride.payment.retries || 0) + 1;
  const tx = payments.charge({ method, amountCents: ride.payment.dueCents, currency: ride.currency, rideId: ride.id,
    userId: user.id, key: `ride-balance:${ride.id}:${method.id}:${attempt}`, reason: 'Outstanding fare' });
  ride.payment.retries = attempt;
  if (tx.status !== 'succeeded') { touch(ride); throw new RideError(`${tx.failureReason} Try another card.`, 402); }
  ride.payment = { ...ride.payment, status: 'paid', captureId: tx.id, paidCents: ride.payment.dueCents, dueCents: 0,
    methodId: method.id, methodLabel: tx.methodLabel };
  ride.flags = ride.flags.filter((f) => f !== 'payment_failed');
  touch(ride);
  return ride;
}

// ---- Cancellation -------------------------------------------------------

function chargeCancelFee(ride, reason) {
  const option = optionOf(ride);
  const fee = pricing.priceFor(option, areaOf(ride)).cancelFeeCents;
  if (ride.payment.type === 'cash') {
    // Nothing to charge on a cash ride: the fee becomes a balance the rider pays by card or wallet.
    ride.payment = { ...ride.payment, status: 'failed', failureReason: `${reason} on a cash ride. Please pay it with a card, Apple Pay or PayPal.`, dueCents: fee, paidCents: 0 };
    ride.flags = [...new Set([...ride.flags, 'payment_failed'])];
    ride.finalFare = { totalCents: fee, lines: [{ label: reason, cents: fee }], repriced: false };
    ride.earnings = { driverCents: Math.round(fee * (1 - option.commissionPct / 100)), payoutId: null };
    ride.earnings.platformCents = fee - ride.earnings.driverCents;
    return;
  }
  const auth = db.byId('transactions', ride.payment.authId);
  const tx = payments.capture({ auth, amountCents: fee, key: `ride-capture:${ride.id}` });
  if (tx.status === 'succeeded') {
    ride.payment = { ...ride.payment, status: 'paid', captureId: tx.id, paidCents: fee, dueCents: 0 };
  } else {
    payments.voidHold({ auth, key: `ride-void:${ride.id}` });
    ride.payment = { ...ride.payment, status: 'failed', failureReason: tx.failureReason, dueCents: fee, paidCents: 0 };
    ride.flags = [...new Set([...ride.flags, 'payment_failed'])];
  }
  ride.finalFare = { totalCents: fee, lines: [{ label: reason, cents: fee }], repriced: false };
  ride.earnings = { driverCents: Math.round(fee * (1 - option.commissionPct / 100)), payoutId: null };
  ride.earnings.platformCents = fee - ride.earnings.driverCents;
}

/** What canceling would cost the rider right now. */
function cancelFeeFor(ride) {
  if (ride.status === 'searching') return 0;
  if (ride.status === 'accepted' && ago(ride.acceptedAt) <= FREE_CANCEL_S) return 0;
  if (['accepted', 'arrived'].includes(ride.status)) return pricing.priceFor(optionOf(ride), areaOf(ride)).cancelFeeCents;
  return null; // can't cancel
}

function riderCancel(user, rideId, reason) {
  const ride = db.find('rides', (r) => r.id === rideId && r.riderId === user.id);
  if (!ride) throw new RideError('Ride not found.', 404);
  if (['canceled', 'no_drivers'].includes(ride.status)) return ride;
  const fee = cancelFeeFor(ride);
  if (fee === null) throw new RideError('This trip has already started. Ask your driver to end it, or contact support.');
  const pending = ride.offers.find((o) => o.status === 'pending');
  if (pending) { pending.status = 'withdrawn'; }
  if (fee > 0) chargeCancelFee(ride, 'Cancellation fee'); else releaseHold(ride);
  ride.cancel = { by: 'rider', reason: (reason || '').slice(0, 200) || null, feeCents: fee, at: db.now() };
  touch(ride, 'canceled', 'rider');
  if (ride.driverId) notify(ride.driverId, { title: 'Ride canceled', body: fee ? `The rider canceled. You’ll receive ${fmt(ride.earnings.driverCents, ride.currency)}.` : 'The rider canceled this ride.', rideId: ride.id });
  if (pending) bump(pending.driverId);
  return ride;
}

/** Driver backs out before pickup: the rider is re-matched at no cost. */
function driverCancel(driverUserId, rideId, reason) {
  const ride = ownRide(driverUserId, rideId);
  if (!['accepted', 'arrived'].includes(ride.status)) throw new RideError('This ride can’t be canceled now.');
  const d = driverRec(driverUserId);
  d.cancelCount = (d.cancelCount || 0) + 1;
  backToSearch(ride, 'driver', reason);
  notify(ride.riderId, { title: 'Finding you a new driver', body: 'Your driver had to cancel. We’re matching you with someone nearby — no extra charge.', rideId: ride.id, kind: 'ride' });
  return ride;
}

function backToSearch(ride, by, reason) {
  ride.excludedDrivers.push(ride.driverId);
  bump(ride.driverId);
  ride.driverId = null;
  ride.vehicleId = null;
  ride.acceptedAt = null;
  ride.arrivedAt = null;
  ride.pinVerifiedAt = null;
  ride.pinAttempts = 0;
  ride.nearNotified = false;
  ride.searchStartedAt = db.now();
  ride.flags = ride.flags.filter((f) => !['gps_lost', 'driver_unreachable'].includes(f));
  touch(ride, 'searching', by, reason ? `Reassigned: ${reason}` : 'Reassigned');
  dispatch(ride);
}

function reportNoShow(driverUserId, rideId) {
  const ride = ownRide(driverUserId, rideId);
  if (ride.status === 'canceled') return ride;
  if (ride.status !== 'arrived') throw new RideError('You can only report a no-show after arriving.');
  const waited = ago(ride.arrivedAt);
  if (waited < NO_SHOW_WAIT_S) {
    throw new RideError(`Please wait ${Math.ceil((NO_SHOW_WAIT_S - waited) / 60)} more min for the rider before reporting a no-show.`, 425);
  }
  chargeCancelFee(ride, 'No-show fee');
  ride.cancel = { by: 'driver', reason: 'Rider no-show', feeCents: ride.finalFare.totalCents, at: db.now() };
  touch(ride, 'canceled', 'driver', 'No-show');
  notify(ride.riderId, { title: 'Ride canceled — no-show', body: `Your driver waited ${Math.round(waited / 60)} min. A no-show fee of ${fmt(ride.finalFare.totalCents, ride.currency)} applies. Contact support if this is wrong.`, rideId: ride.id, kind: 'ride' });
  return ride;
}

// ---- Rider changes during a ride -----------------------------------------

/**
 * Rider changes the destination, moves the pickup (before the driver
 * arrives, up to 1 km) or updates the note for the driver. The trip is
 * re-routed and re-priced; card rides get a new hold for the new fare.
 * The driver is alerted and their navigation reroutes.
 */
async function changeRide(user, rideId, { pickup, dropoff, note }) {
  const ride = db.find('rides', (r) => r.id === rideId && r.riderId === user.id);
  if (!ride) throw new RideError('Ride not found.', 404);
  if (!ACTIVE.includes(ride.status)) throw new RideError('This ride has ended.');
  if (pickup) {
    if (!['searching', 'accepted'].includes(ride.status)) throw new RideError('The pickup can’t change once your driver has arrived.');
    if (geo.haversine(pickup, ride.pickup) > 1000) throw new RideError('You can move the pickup up to 1 km. For a farther pickup, cancel and request a new ride.', 422);
  }
  if (dropoff && !geo.areaFor(dropoff)) throw new RideError('That destination is outside our service area.', 422);
  const messages = [];
  if (pickup || dropoff) {
    const newPickup = pickup || ride.pickup;
    const newDropoff = dropoff || ride.dropoff;
    if (geo.haversine(newPickup, newDropoff) < 150) throw new RideError('Pickup and destination are too close together.', 422);
    const d = ride.driverId && driverRec(ride.driverId);
    const started = ride.status === 'in_progress';
    const from = started && d && d.location ? d.location : newPickup;
    const r = await geo.route(from, newDropoff);
    const doneM = started ? Math.round(ride.tracking.distanceM) : 0;
    const doneS = started ? Math.round(ago(ride.startedAt)) : 0;
    const option = optionOf(ride);
    const fare = pricing.fareFor(option, areaOf(ride), doneM + r.distanceM, doneS + r.durationS);
    // Card rides: hold the new fare before changing anything, so a decline leaves the ride as it was.
    if (ride.payment.type !== 'cash' && ride.payment.status === 'authorized' && fare.totalCents > ride.fare.totalCents) {
      const method = db.byId('paymentMethods', ride.payment.methodId);
      const n = (ride.changeCount || 0) + 1;
      const auth = payments.authorize({ method, amountCents: fare.totalCents, currency: ride.currency, rideId: ride.id, userId: ride.riderId, key: `ride-auth-change:${ride.id}:${n}` });
      if (auth.status !== 'succeeded') throw new RideError(`${auth.failureReason} The trip wasn’t changed.`, 402);
      payments.voidHold({ auth: db.byId('transactions', ride.payment.authId), key: `ride-void-change:${ride.id}:${n}` });
      ride.payment = { ...ride.payment, authId: auth.id };
    }
    if (pickup) { ride.pickup = pickup; messages.push(`Pickup moved to ${pickup.name || pickup.address}`); ride.nearNotified = false; }
    if (dropoff) { ride.dropoff = dropoff; messages.push(`New destination: ${dropoff.name || dropoff.address}`); }
    ride.route = { distanceM: doneM + r.distanceM, durationS: doneS + r.durationS, path: r.path, source: r.source };
    ride.fare = { totalCents: fare.totalCents, lines: fare.lines, bookingFeeCents: fare.bookingFeeCents };
  }
  if (note !== undefined) {
    ride.note = String(note || '').trim().slice(0, 200) || null;
    if (ride.note) messages.push(`Note: “${ride.note}”`);
  }
  if (!messages.length) return ride;
  ride.changeCount = (ride.changeCount || 0) + 1;
  ride.timeline.push({ status: ride.status, at: db.now(), by: 'rider', note: `Rider changed the trip — ${messages.join(' · ')}` });
  ride.lastChange = { at: db.now(), text: messages.join(' · ') };
  touch(ride, null);
  if (ride.driverId) {
    notify(ride.driverId, { title: 'Rider updated the trip', body: `${messages.join(' · ')}${pickup || dropoff ? ` · Fare now ${fmt(ride.fare.totalCents, ride.currency)}` : ''}`, rideId: ride.id, kind: 'ride' });
  }
  return ride;
}

// ---- Staff interventions ------------------------------------------------

function intervene(rideId, action, { driverId, reason, waiveFee } = {}) {
  const ride = db.byId('rides', rideId);
  if (!ride) throw new RideError('Ride not found.', 404);
  switch (action) {
    case 'reassign': {
      if (!['accepted', 'arrived'].includes(ride.status)) throw new RideError('Only rides heading to pickup can be reassigned.');
      const old = ride.driverId;
      backToSearch(ride, 'staff', reason);
      notify(old, { title: 'Ride reassigned', body: 'Dispatch moved this ride to another driver.', rideId: ride.id });
      notify(ride.riderId, { title: 'Finding you a new driver', body: 'We’re matching you with a closer driver — no extra charge.', rideId: ride.id, kind: 'ride' });
      return ride;
    }
    case 'retry': {
      if (!['no_drivers', 'searching'].includes(ride.status)) throw new RideError('Only unassigned rides can be retried.');
      if (ride.status === 'no_drivers' && ride.payment.type === 'cash') {
        ride.payment = { ...ride.payment, status: 'cash_due' };
      } else if (ride.status === 'no_drivers') {
        const method = db.byId('paymentMethods', ride.payment.methodId);
        const n = ride.timeline.filter((t) => t.status === 'searching').length;
        const auth = payments.authorize({ method, amountCents: ride.fare.totalCents, currency: ride.currency, rideId: ride.id,
          userId: ride.riderId, key: `ride-auth-retry:${ride.id}:${n}` });
        if (auth.status !== 'succeeded') throw new RideError(`Card hold failed: ${auth.failureReason}`, 402);
        ride.payment = { ...ride.payment, status: 'authorized', authId: auth.id };
        notify(ride.riderId, { title: 'We’re trying again', body: 'Dispatch is finding you a driver.', rideId: ride.id, kind: 'ride' });
      }
      ride.searchStartedAt = db.now();
      ride.offers.forEach((o) => { if (o.status === 'expired') o.sentAt = new Date(0).toISOString(); });
      touch(ride, 'searching', 'staff', reason || 'Search restarted by dispatch');
      dispatch(ride);
      return ride;
    }
    case 'assign': {
      if (ride.status !== 'searching') throw new RideError('Restart the search first, then assign a driver.');
      const d = driverRec(driverId);
      if (!d) throw new RideError('Driver not found.', 404);
      if (!d.online || onlineBlockers(d).length) throw new RideError('That driver is offline or not eligible.');
      if (activeRideForDriver(d.userId) || pendingOfferForDriver(d.userId)) throw new RideError('That driver is busy.');
      const pending = ride.offers.find((o) => o.status === 'pending');
      if (pending) { pending.status = 'withdrawn'; bump(pending.driverId); }
      const pickupEtaS = d.location ? geo.estimateDriveSeconds(d.location, ride.pickup) : null;
      const est = pricing.splitEarnings(optionOf(ride), ride.fare.totalCents, ride.fare.bookingFeeCents, pricing.stepFor(areaOf(ride)));
      ride.offers.push({ driverId: d.userId, status: 'pending', sentAt: db.now(), byStaff: true,
        expiresAt: new Date(Date.now() + OFFER_TIMEOUT_S * 2 * 1000).toISOString(),
        pickupDistanceM: d.location ? Math.round(geo.haversine(d.location, ride.pickup) * geo.ROAD_FACTOR) : null,
        pickupEtaS, estEarningsCents: est.driverCents });
      touch(ride);
      notify(d.userId, { title: 'Dispatch sent you a ride', body: 'Open Vela Driver to accept.', rideId: ride.id, kind: 'offer' });
      return ride;
    }
    case 'cancel': {
      if (['completed', 'canceled'].includes(ride.status)) throw new RideError('This ride has already ended.');
      if (ride.status === 'in_progress') throw new RideError('Use “Complete trip” for rides already under way.');
      const fee = waiveFee ? 0 : (cancelFeeFor(ride) || 0);
      if (fee > 0) chargeCancelFee(ride, 'Cancellation fee'); else releaseHold(ride);
      const pending = ride.offers.find((o) => o.status === 'pending');
      if (pending) { pending.status = 'withdrawn'; bump(pending.driverId); }
      ride.cancel = { by: 'staff', reason: reason || 'Canceled by support', feeCents: fee, at: db.now() };
      ride.flags = ride.flags.filter((f) => f !== 'unassigned');
      touch(ride, 'canceled', 'staff', reason);
      notify(ride.riderId, { title: 'Ride canceled by support', body: reason || 'Support canceled this ride. You have not been charged.', rideId: ride.id, kind: 'ride' });
      if (ride.driverId) notify(ride.driverId, { title: 'Ride canceled by support', body: reason || 'Dispatch canceled this ride.', rideId: ride.id });
      return ride;
    }
    case 'complete':
      return completeTrip(rideId, 'staff');
    case 'dismiss': {
      ride.flags = ride.flags.filter((f) => f !== 'unassigned');
      touch(ride, null);
      return ride;
    }
    default:
      throw new RideError('Unknown action.', 400);
  }
}

// ---- Live location ------------------------------------------------------

/** Accepts one or more GPS points (the app queues them while offline). */
function recordLocation(driverUserId, points) {
  const d = driverRec(driverUserId);
  if (!d) return;
  const valid = points
    .filter((p) => geo.validPoint(p))
    .map((p) => ({ ...p, at: p.at && ms(p.at) <= Date.now() + 5000 ? p.at : db.now() }))
    .sort((a, b) => ms(a.at) - ms(b.at));
  if (!valid.length) return;
  const ride = activeRideForDriver(driverUserId);
  for (const p of valid) {
    if (d.location && ms(p.at) < ms(d.location.at)) continue; // older than what we have
    if (ride && ride.status === 'in_progress' && ride.tracking && (p.accuracy == null || p.accuracy < 50)) {
      if (ride.tracking.last) {
        const step = geo.haversine(ride.tracking.last, p);
        if (step < 2000) ride.tracking.distanceM += step; // ignore GPS jumps
      }
      ride.tracking.last = { lat: p.lat, lng: p.lng };
    }
    d.location = { lat: p.lat, lng: p.lng, heading: p.heading ?? null, speed: p.speed ?? null, at: p.at };
    if (ride && Number.isFinite(p.etaS)) ride.driverEta = { s: p.etaS, at: p.at, status: ride.status };
  }
  if (ride) {
    ride.flags = ride.flags.filter((f) => f !== 'gps_lost' && f !== 'driver_unreachable');
    ride.version = (ride.version || 0) + 1;
    const eta = liveEta(ride);
    if (ride.status === 'accepted' && !ride.nearNotified && eta !== null && eta <= 90) {
      ride.nearNotified = true;
      const v = db.byId('vehicles', ride.vehicleId);
      notify(ride.riderId, { title: 'Your driver is almost there', body: `Arriving in about 1 min${v ? ` · ${v.color} ${v.make} ${v.model} · ${v.plate}` : ''}. Head to the pickup spot.`, rideId: ride.id, kind: 'ride' });
    }
  }
  db.save();
  bump(driverUserId, ride && ride.riderId, STAFF);
}

/** Seconds until the driver reaches the next stop, from their last position. */
function liveEta(ride) {
  const d = ride.driverId && driverRec(ride.driverId);
  if (!d || !d.location) return null;
  // Prefer the driver app's turn-by-turn estimate (real roads) when it's fresh.
  const e = ride.driverEta;
  if (e && e.status === ride.status && ago(e.at) < 20) return Math.max(0, Math.round(e.s - ago(e.at)));
  if (ride.status === 'accepted') return geo.liveDriveSeconds(d.location, ride.pickup);
  if (ride.status === 'in_progress') return geo.liveDriveSeconds(d.location, ride.dropoff);
  return null;
}

// ---- Background checks (runs every second) ------------------------------

let lastExpiryCheck = 0;

function tick() {
  for (const ride of db.data.rides) {
    if (ride.status === 'searching') dispatch(ride);
    if (!['accepted', 'arrived', 'in_progress'].includes(ride.status)) continue;
    const d = driverRec(ride.driverId);
    if (!d) continue;
    const flags = new Set(ride.flags);
    const before = flags.size;
    const gpsLost = !d.location || ago(d.location.at) > GPS_STALE_S;
    const unreachable = ago(d.lastSeenAt) > DRIVER_UNREACHABLE_S;
    if (gpsLost && !flags.has('gps_lost')) {
      flags.add('gps_lost');
      notifyStaff({ title: 'Driver GPS lost', body: `No location from the driver on ride ${ride.id.slice(-6)} for ${GPS_STALE_S}s.`, rideId: ride.id });
    }
    if (!gpsLost) flags.delete('gps_lost');
    if (unreachable && !flags.has('driver_unreachable')) {
      flags.add('driver_unreachable');
      notifyStaff({ title: 'Driver unreachable', body: `The driver’s app hasn’t connected for ${DRIVER_UNREACHABLE_S}s on ride ${ride.id.slice(-6)}.`, rideId: ride.id });
    }
    if (!unreachable) flags.delete('driver_unreachable');
    if (flags.size !== before || [...flags].some((f) => !ride.flags.includes(f))) {
      ride.flags = [...flags];
      touch(ride);
    }
  }
  // Drivers who closed the app without going offline.
  for (const d of db.data.drivers) {
    if (d.online && ago(d.lastSeenAt) > 300 && !activeRideForDriver(d.userId)) {
      d.online = false;
      db.save();
      bump(d.userId, STAFF);
    }
  }
  if (Date.now() - lastExpiryCheck > 3_600_000) {
    lastExpiryCheck = Date.now();
    checkDocumentExpiry();
  }
}

/** Takes drivers with expired documents offline and warns before expiry. */
function checkDocumentExpiry() {
  const today = new Date().toISOString().slice(0, 10);
  const soon = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
  for (const d of db.data.drivers) {
    for (const doc of d.documents || []) {
      if (!doc.expiresOn) continue;
      if (doc.expiresOn < today && doc.alerted !== 'expired') {
        doc.alerted = 'expired';
        if (d.online && !activeRideForDriver(d.userId)) d.online = false;
        notify(d.userId, { title: 'Document expired', body: `Your ${doc.label} expired. Upload a new one to keep driving.`, kind: 'account' });
        notifyStaff({ title: 'Driver document expired', body: `${doc.label} for driver ${db.byId('users', d.userId)?.name} expired on ${doc.expiresOn}.`, kind: 'compliance' });
      } else if (doc.expiresOn >= today && doc.expiresOn <= soon && !doc.alerted) {
        doc.alerted = 'soon';
        notify(d.userId, { title: 'Document expiring soon', body: `Your ${doc.label} expires on ${doc.expiresOn}. Upload a renewed copy.`, kind: 'account' });
      }
    }
  }
  db.save();
}

/** Money for messages, in the ride's currency: "$12.50", "DJF 1,250", "ETB 230.00". */
const fmt = (cents, currency = 'USD') => {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(cents / 100);
  } catch {
    return `${currency} ${(cents / 100).toFixed(2)}`;
  }
};

module.exports = {
  RideError, ACTIVE, STATUS_LABEL, OFFER_TIMEOUT_S, NO_SHOW_WAIT_S, FREE_CANCEL_S, GPS_STALE_S,
  activeRideForRider, activeRideForDriver, pendingOfferForDriver, outstandingBalance,
  onlineBlockers, documentsExpired, eligibleDrivers, nearestEtaFor,
  requestRide, dispatch, driverAccept, driverDecline, markArrived, verifyPin, startTrip, completeTrip,
  payOutstanding, cancelFeeFor, changeRide, riderCancel, driverCancel, reportNoShow, intervene,
  recordLocation, liveEta, tick, checkDocumentExpiry, fmt,
};
