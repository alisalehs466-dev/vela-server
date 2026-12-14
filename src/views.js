'use strict';
// Shapes data for each audience. Riders never see driver phone numbers or
// email; drivers never see rider contact details or payment info.

const db = require('./db');
const rides = require('./rides');
const pricing = require('./pricing');
const payments = require('./payments');

const photoUrl = (u) => (u && u.photoKey ? `/photos/${u.photoKey}.jpg` : null);

function rating(u) {
  return u && u.ratingCount ? Math.round((u.ratingSum / u.ratingCount) * 100) / 100 : null;
}

function shortName(u) {
  if (!u) return 'Unknown';
  if (u.status === 'deleted') return 'Deleted user';
  const [first, ...rest] = u.name.split(' ');
  return rest.length ? `${first} ${rest[rest.length - 1][0]}.` : first;
}

function me(u) {
  return {
    id: u.id, role: u.role, name: u.name, email: u.email, phone: u.phone, status: u.status,
    photoUrl: photoUrl(u), rating: rating(u), createdAt: u.createdAt,
  };
}

function vehicleView(v) {
  return v ? { id: v.id, make: v.make, model: v.model, year: v.year, color: v.color, plate: v.plate, seats: v.seats, status: v.status, rideOptionIds: v.rideOptionIds || [] } : null;
}

function timeline(ride) {
  return ride.timeline.map((t) => ({ status: t.status, label: rides.STATUS_LABEL[t.status] || t.status, at: t.at, note: t.note }));
}

function base(ride) {
  const option = db.byId('rideOptions', ride.optionId);
  return {
    id: ride.id,
    status: ride.status,
    statusLabel: rides.STATUS_LABEL[ride.status],
    createdAt: ride.createdAt,
    updatedAt: ride.updatedAt,
    version: ride.version || 0,
    pickup: ride.pickup,
    dropoff: ride.dropoff,
    note: ride.note,
    option: option ? { id: option.id, name: option.name, seats: option.seats, icon: option.icon } : null,
    currency: ride.currency,
    units: pricing.unitsFor(db.byId('serviceAreas', ride.areaId)),
    fareCents: ride.fare.totalCents,
    fareLines: ride.fare.lines,
    finalFareCents: ride.finalFare ? ride.finalFare.totalCents : null,
    route: { distanceM: ride.route.distanceM, durationS: ride.route.durationS, path: ride.route.path },
    pinVerified: !!ride.pinVerifiedAt,
    lastChange: ride.lastChange || null,
    acceptedAt: ride.acceptedAt || null,
    arrivedAt: ride.arrivedAt || null,
    startedAt: ride.startedAt || null,
    completedAt: ride.completedAt || null,
    pausedAt: ride.status === 'in_progress' && ride.pause ? ride.pause.at : null,
    endedEarly: ride.endedEarly ? { at: ride.endedEarly.at, distanceM: ride.endedEarly.distanceM } : null,
    flags: ride.flags,
    cancel: ride.cancel ? { by: ride.cancel.by, reason: ride.cancel.reason, feeCents: ride.cancel.feeCents } : null,
    timeline: timeline(ride),
  };
}

function liveDriver(ride) {
  if (!ride.driverId) return {};
  const user = db.byId('users', ride.driverId);
  const d = db.find('drivers', (x) => x.userId === ride.driverId);
  const active = ['accepted', 'arrived', 'in_progress'].includes(ride.status);
  // Trip ended before the drop-off: keep showing where the car was when it ended.
  const loc = active ? d && d.location : ride.status === 'completed' && ride.endedEarly ? ride.endedEarly.location : null;
  return {
    driver: { id: user.id, name: shortName(user), photoUrl: photoUrl(user), rating: rating(user), trips: d ? d.tripCount || 0 : 0 },
    vehicle: vehicleView(db.byId('vehicles', ride.vehicleId)),
    driverLocation: loc
      ? { lat: loc.lat, lng: loc.lng, heading: loc.heading ?? null, at: loc.at, ageS: Math.round((Date.now() - Date.parse(loc.at)) / 1000) }
      : null,
    etaS: active ? rides.liveEta(ride) : null,
    // The route the driver's navigation is following to the next stop (same line in both apps).
    navRoute: active && ride.navRoute && ride.navRoute.status === ride.status ? ride.navRoute.path : null,
  };
}

function unread(ride, userId) {
  return db.data.messages.filter((m) => m.rideId === ride.id && m.fromUserId !== userId && !(m.readBy || []).includes(userId)).length;
}

function riderRide(ride) {
  return {
    ...base(ride),
    ...liveDriver(ride),
    pin: ['searching', 'accepted', 'arrived'].includes(ride.status) ? ride.pin : null,
    // Cash only: late-cancel fees on cash rides are waived for the rider (see chargeCancelFee).
    cancelFeeCents: payments.CASH_ONLY && ride.payment.type === 'cash' && rides.cancelFeeFor(ride) !== null ? 0 : rides.cancelFeeFor(ride),
    payment: { status: ride.payment.status, methodLabel: ride.payment.methodLabel, dueCents: ride.payment.dueCents || 0, failureReason: ride.payment.failureReason || null },
    refundedCents: ride.refundedCents || 0,
    ratingGiven: ride.ratings.byRider,
    unreadMessages: unread(ride, ride.riderId),
    // Open until the rider answers (also after a trip that ended before the drop-off).
    safetyCheck: ['in_progress', 'completed'].includes(ride.status) && ride.safetyCheck && ride.safetyCheck.status === 'pending'
      ? { id: ride.safetyCheck.id, reason: ride.safetyCheck.reason, at: ride.safetyCheck.at, distanceM: ride.safetyCheck.distanceM ?? null }
      : null,
  };
}

function driverRide(ride, driverUserId) {
  const rider = db.byId('users', ride.riderId);
  const noShowAt = ride.arrivedAt ? new Date(Date.parse(ride.arrivedAt) + rides.NO_SHOW_WAIT_S * 1000).toISOString() : null;
  const est = ride.earnings ? ride.earnings.driverCents : null;
  const offer = ride.offers.find((o) => o.driverId === driverUserId && o.status === 'accepted');
  return {
    ...base(ride),
    driverLocation: null,
    etaS: rides.liveEta(ride),
    rider: { name: shortName(rider), photoUrl: photoUrl(rider), rating: rating(rider) },
    pinAttemptsLeft: Math.max(0, 5 - ride.pinAttempts),
    noShowAvailableAt: noShowAt,
    earningsCents: est,
    estEarningsCents: est ?? (offer ? offer.estEarningsCents : null),
    ratingGiven: ride.ratings.byDriver,
    unreadMessages: unread(ride, driverUserId),
    stopCheck: ride.stopCheck && ride.stopCheck.status === 'pending'
      ? { id: ride.stopCheck.id, trigger: ride.stopCheck.trigger, at: ride.stopCheck.at, distanceM: ride.stopCheck.distanceM }
      : null,
    // Drivers see the fare but not the rider's card.
    // Drivers only learn whether to collect cash, never the rider's card.
    payment: { status: ride.payment.status, methodLabel: ride.payment.type === 'cash' ? 'Cash' : null, dueCents: 0, failureReason: null },
  };
}

function offerView(ride, offer) {
  const rider = db.byId('users', ride.riderId);
  const option = db.byId('rideOptions', ride.optionId);
  return {
    rideId: ride.id,
    expiresAt: offer.expiresAt,
    secondsLeft: Math.max(0, Math.round((Date.parse(offer.expiresAt) - Date.now()) / 1000)),
    pickup: ride.pickup,
    dropoff: ride.dropoff,
    pickupDistanceM: offer.pickupDistanceM,
    pickupEtaS: offer.pickupEtaS,
    tripDistanceM: ride.route.distanceM,
    tripDurationS: ride.route.durationS,
    estEarningsCents: offer.estEarningsCents,
    optionName: option ? option.name : '',
    riderName: shortName(rider),
    riderRating: rating(rider),
    byDispatch: !!offer.byStaff,
    // The driver sees amounts and distances the way they're used where the ride is.
    currency: ride.currency,
    units: pricing.unitsFor(db.byId('serviceAreas', ride.areaId)),
    cash: ride.payment.type === 'cash',
  };
}

function receipt(ride) {
  const rider = db.byId('users', ride.riderId);
  const driver = ride.driverId ? db.byId('users', ride.driverId) : null;
  const vehicle = ride.vehicleId ? db.byId('vehicles', ride.vehicleId) : null;
  const option = db.byId('rideOptions', ride.optionId);
  const fare = ride.finalFare || { totalCents: 0, lines: [] };
  const txns = db.filter('transactions', (t) => t.rideId === ride.id && t.status === 'succeeded' && ['capture', 'charge', 'refund'].includes(t.type));
  return {
    receiptNumber: `VR-${ride.id.slice(-8).toUpperCase()}`,
    rideId: ride.id,
    currency: ride.currency || 'USD',
    status: ride.status,
    date: ride.completedAt || (ride.cancel && ride.cancel.at) || ride.createdAt,
    riderName: rider ? rider.name : 'Deleted user',
    driverName: shortName(driver),
    vehicle: vehicle ? `${vehicle.color} ${vehicle.make} ${vehicle.model} · ${vehicle.plate}` : null,
    option: option ? option.name : '',
    pickup: ride.pickup,
    dropoff: ride.dropoff,
    distanceM: ride.tracking && ride.tracking.distanceM > 0 ? Math.round(ride.tracking.distanceM) : ride.route.distanceM,
    durationS: ride.durationS || null,
    lines: fare.lines,
    pricingNote: ride.status !== 'completed' ? null : fare.repriced
      ? 'Re-priced on the actual distance because the trip was much longer than quoted.'
      : 'Upfront price, based on the estimated route when you requested.',
    totalCents: fare.totalCents,
    refundedCents: ride.refundedCents || 0,
    paidCents: ride.payment.paidCents || 0,
    dueCents: ride.payment.dueCents || 0,
    paymentStatus: ride.payment.status,
    paymentMethod: ride.payment.methodLabel,
    currency: ride.currency,
    payments: txns.map((t) => ({ id: t.id, type: t.type, amountCents: t.amountCents, at: t.createdAt, method: t.methodLabel })),
  };
}

function message(m, viewerId) {
  return { id: m.id, rideId: m.rideId, from: m.fromRole, text: m.text, at: m.at, mine: m.fromUserId === viewerId };
}

function supportCase(c, { forStaff = false } = {}) {
  const user = db.byId('users', c.userId);
  return {
    id: c.id, subject: c.subject, category: c.category, priority: c.priority, status: c.status,
    rideId: c.rideId, createdAt: c.createdAt, updatedAt: c.updatedAt,
    userName: user ? user.name : 'Deleted user', userRole: c.role,
    assignedTo: forStaff ? c.assignedTo || null : undefined,
    location: forStaff ? c.location || null : undefined,
    messages: c.messages.filter((m) => forStaff || !m.internal).map((m) => ({ from: m.from, text: m.text, at: m.at, internal: forStaff ? !!m.internal : undefined, staffName: m.staffName })),
  };
}

module.exports = { me, rating, shortName, photoUrl, vehicleView, riderRide, driverRide, offerView, receipt, message, supportCase, base };
