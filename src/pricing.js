'use strict';
// Fares. All money is in integer cents.
//
// fare = max(minimum, base + perKm × km + perMin × minutes) × area surge + booking fee
// The rider is shown this upfront price and charged it, unless the trip ends up
// much longer than quoted (see finalFare).

const db = require('./db');
const geo = require('./geo');

const QUOTE_TTL_S = Number(process.env.QUOTE_TTL_S || 600);

/**
 * An option's prices in an area. Areas in other countries carry their own price
 * list (`area.fares[optionId]`) in the local currency; otherwise the option's defaults apply.
 * Amounts are always in hundredths of the currency unit, even for currencies without
 * coins such as DJF, so 300 DJF is stored as 30000.
 */
function priceFor(option, area) {
  return { ...option, ...(area && area.fares && area.fares[option.id]) };
}

/** Distance unit shown to people in an area. */
const unitsFor = (area) => (area && area.units === 'mi' ? 'mi' : 'km');

/**
 * Smallest step prices move in, in hundredths: whole francs for currencies without coins
 * (DJF), or whatever the area sets (`roundToCents`, e.g. 100 = whole birr, 25 = quarters).
 */
function stepFor(area) {
  if (area && area.roundToCents) return area.roundToCents;
  try {
    const digits = new Intl.NumberFormat('en-US', { style: 'currency', currency: (area && area.currency) || 'USD' }).resolvedOptions().maximumFractionDigits;
    return digits === 0 ? 100 : 1;
  } catch {
    return 1;
  }
}

function fareFor(option, area, distanceM, durationS) {
  const p = priceFor(option, area);
  const step = stepFor(area);
  const round = (n) => Math.round(n / step) * step;
  const km = distanceM / 1000;
  const min = durationS / 60;
  const base = p.baseFareCents;
  const distance = round(p.perKmCents * km);
  const time = round(p.perMinCents * min);
  const subtotal = base + distance + time;
  const minimumTopUp = Math.max(0, p.minimumFareCents - subtotal);
  const surge = area ? Number(area.surgeMultiplier || 1) : 1;
  const surgeAmount = round((subtotal + minimumTopUp) * (surge - 1));
  const bookingFee = p.bookingFeeCents;
  const total = subtotal + minimumTopUp + surgeAmount + bookingFee;
  // Prices are always set per km; areas using miles just show the distance in miles.
  const distLabel = unitsFor(area) === 'mi' ? `${(km / 1.609344).toFixed(1)} mi` : `${km.toFixed(1)} km`;
  const lines = [
    { label: 'Base fare', cents: base },
    { label: `Distance (${distLabel})`, cents: distance },
    { label: `Time (${Math.round(min)} min)`, cents: time },
  ];
  if (minimumTopUp) lines.push({ label: 'Minimum fare adjustment', cents: minimumTopUp });
  if (surgeAmount) lines.push({ label: `Busy-time pricing (×${surge})`, cents: surgeAmount });
  lines.push({ label: 'Booking fee', cents: bookingFee });
  return { totalCents: total, lines, surge, bookingFeeCents: bookingFee };
}

/** Driver share: everything except the booking fee, minus the platform commission. */
function splitEarnings(option, fareCents, bookingFeeCents, step = 1) {
  const shareable = Math.max(0, fareCents - bookingFeeCents);
  const driverCents = Math.round((shareable * (1 - option.commissionPct / 100)) / step) * step;
  return { driverCents, platformCents: fareCents - driverCents };
}

/** Options available in an area, in display order. */
function optionsFor(area) {
  return db.data.rideOptions
    .filter((o) => o.active && (!area || !area.rideOptionIds || area.rideOptionIds.includes(o.id)))
    .sort((a, b) => a.sort - b.sort);
}

async function createQuote({ pickup, dropoff, userId, nearestEtaFor }) {
  const area = geo.areaFor(pickup);
  if (!area) return { error: 'Vela isn’t available at this pickup location yet.', status: 422 };
  if (!geo.areaFor(dropoff)) return { error: 'That destination is outside our service area.', status: 422 };
  if (geo.haversine(pickup, dropoff) < 150) return { error: 'Pickup and destination are too close together.', status: 422 };
  const r = await geo.route(pickup, dropoff);
  const options = optionsFor(area).map((o) => {
    const fare = fareFor(o, area, r.distanceM, r.durationS);
    const pickupEtaS = nearestEtaFor(o.id, pickup);
    return {
      optionId: o.id, name: o.name, description: o.description, seats: o.seats, icon: o.icon,
      fareCents: fare.totalCents, lines: fare.lines, bookingFeeCents: fare.bookingFeeCents,
      pickupEtaS, available: pickupEtaS !== null,
    };
  });
  const quote = db.insert('quotes', {
    id: db.id('qt'), userId: userId || null, areaId: area.id, currency: area.currency,
    pickup, dropoff, distanceM: r.distanceM, durationS: r.durationS, path: r.path, routeSource: r.source,
    options, createdAt: db.now(), expiresAt: new Date(Date.now() + QUOTE_TTL_S * 1000).toISOString(),
  });
  // Quotes are short-lived; drop ones older than a day.
  const cutoff = Date.now() - 86_400_000;
  if (db.data.quotes.length > 500) db.data.quotes = db.data.quotes.filter((q) => Date.parse(q.createdAt) > cutoff);
  return { quote };
}

/**
 * Upfront price, unless the trip was much longer than quoted (a changed
 * destination or a long detour); then it's re-priced on actual distance/time.
 */
function finalFare(ride, option, area) {
  const actualM = ride.tracking ? ride.tracking.distanceM : 0;
  const actualS = ride.startedAt ? (Date.now() - Date.parse(ride.startedAt)) / 1000 : 0;
  if (actualM > ride.route.distanceM * 1.3 && actualM - ride.route.distanceM > 2000) {
    const fare = fareFor(option, area, actualM, Math.max(actualS, ride.route.durationS));
    return { totalCents: fare.totalCents, lines: fare.lines, repriced: true };
  }
  return { totalCents: ride.fare.totalCents, lines: ride.fare.lines, repriced: false };
}

module.exports = { fareFor, priceFor, unitsFor, stepFor, splitEarnings, optionsFor, createQuote, finalFare, QUOTE_TTL_S };
