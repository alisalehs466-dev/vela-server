'use strict';
// First-run data: one service area, three ride options, and the demo accounts
// (one rider, one approved driver, one super admin). Production
// (NODE_ENV=production) seeds only the area, options and the super admin.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./db');
const auth = require('./auth');

const DEMO_PASSWORD = 'VelaDemo2026';

function copyPhoto(name) {
  const src = path.join(__dirname, '..', 'seed-photos', name);
  if (!fs.existsSync(src)) return null;
  const key = crypto.randomBytes(16).toString('hex');
  fs.copyFileSync(src, path.join(db.DATA_DIR, 'uploads', `${key}.jpg`));
  return key;
}

function seed() {
  const data = db.data;
  if (data.meta.seeded) return null;
  const now = db.now();
  const prod = process.env.NODE_ENV === 'production';

  data.rideOptions.push(
    { id: 'opt_go', name: 'Vela Go', description: 'Affordable everyday rides', icon: 'car.fill', seats: 4, minSeats: 4, minVehicleYear: 2012,
      baseFareCents: 250, perKmCents: 110, perMinCents: 30, minimumFareCents: 700, bookingFeeCents: 250, cancelFeeCents: 500, commissionPct: 25, active: true, sort: 1, createdAt: now },
    { id: 'opt_comfort', name: 'Vela Comfort', description: 'Newer cars with extra legroom', icon: 'car.side.fill', seats: 4, minSeats: 4, minVehicleYear: 2019,
      baseFareCents: 350, perKmCents: 150, perMinCents: 40, minimumFareCents: 1000, bookingFeeCents: 250, cancelFeeCents: 600, commissionPct: 25, active: true, sort: 2, createdAt: now },
    { id: 'opt_xl', name: 'Vela XL', description: 'Up to 6 riders', icon: 'suv.side.fill', seats: 6, minSeats: 6, minVehicleYear: 2015,
      baseFareCents: 450, perKmCents: 190, perMinCents: 45, minimumFareCents: 1200, bookingFeeCents: 250, cancelFeeCents: 700, commissionPct: 25, active: true, sort: 3, createdAt: now },
  );
  data.serviceAreas.push({
    // Pilot: accept rides anywhere. Narrow this to your launch city in the dashboard (Service areas).
    id: 'area_sf', name: 'Everywhere (pilot)', center: { lat: 37.7749, lng: -122.4194 }, radiusKm: 20040,
    currency: 'USD', surgeMultiplier: 1, active: true, rideOptionIds: null, createdAt: now,
  });

  const adminEmail = process.env.VELA_ADMIN_EMAIL || 'admin@vela.test';
  const adminPassword = process.env.VELA_ADMIN_PASSWORD || crypto.randomBytes(12).toString('base64url');
  const adminSecret = process.env.VELA_ADMIN_TOTP_SECRET || auth.newTotpSecret();
  data.users.push({
    id: 'usr_admin', role: 'admin', adminRole: 'superadmin', name: 'Super Admin', email: adminEmail, phone: null,
    passwordHash: auth.hashPassword(adminPassword), mfaEnabled: true, mfaSecret: adminSecret, status: 'active', createdAt: now,
  });

  if (!prod) {
    data.users.push({
      id: 'usr_rider', role: 'rider', name: 'Jordan Rivera', email: 'rider@vela.test', phone: '+1 415 555 0142',
      passwordHash: auth.hashPassword(DEMO_PASSWORD), status: 'active', ratingSum: 0, ratingCount: 0, photoKey: copyPhoto('rider.jpg'), createdAt: now,
    });
    data.paymentMethods.push({ id: 'pm_demo_visa', userId: 'usr_rider', brand: 'Visa', last4: '4242', expMonth: 12, expYear: 2030, sandboxBehavior: 'ok', isDefault: true, createdAt: now });

    const photo = copyPhoto('driver.jpg');
    data.users.push({
      id: 'usr_driver', role: 'driver', name: 'Daniel Brooks', email: 'driver@vela.test', phone: '+1 415 555 0199',
      passwordHash: auth.hashPassword(DEMO_PASSWORD), status: 'active', ratingSum: 0, ratingCount: 0, photoKey: photo, createdAt: now,
    });
    data.vehicles.push({ id: 'veh_demo', driverId: 'usr_driver', make: 'Toyota', model: 'Camry Hybrid', year: 2022, color: 'White', plate: '8VEL123', seats: 4, status: 'approved', rideOptionIds: ['opt_go', 'opt_comfort'], createdAt: now });
    const doc = (type, label, expiresOn) => ({ id: db.id('doc'), type, label, fileKey: photo, status: 'approved', note: null, expiresOn, uploadedAt: now, reviewedBy: adminEmail, reviewedAt: now });
    data.drivers.push({
      userId: 'usr_driver', status: 'approved', online: false, vehicleId: 'veh_demo',
      license: { number: 'D1234567', region: 'CA', expiresOn: '2029-08-31' },
      insurance: { provider: 'Golden Gate Mutual', policyNumber: 'GGM-448812', expiresOn: '2027-06-30' },
      documents: [doc('identity', 'Identity photo', null), doc('license', 'Driver’s license', '2029-08-31'), doc('insurance', 'Insurance certificate', '2027-06-30')],
      location: { lat: 37.7880, lng: -122.4075, heading: 0, speed: 0, at: now }, lastSeenAt: now, tripCount: 0,
      submittedAt: now, approvedAt: now, createdAt: now,
    });
  }

  data.meta.seeded = now;
  db.saveNow();
  return { adminEmail, adminPassword, adminSecret, demoPassword: prod ? null : DEMO_PASSWORD };
}

// ---- Horn of Africa ------------------------------------------------------
// Service areas with local prices, in hundredths of the currency unit (30000 = 300 DJF).
// The pickup point picks the area, and the smallest area containing it wins, so each
// city or country gets its own currency and prices ahead of the wide pilot area.
// Somalia and Somaliland price in US dollars, which is what riders pay there day to day.
// Prices are starting points: change them per area in the dashboard data or here.
// Tax: VAT in Djibouti (10%) and Ethiopia (15%); Somalia/Somaliland start at 0 until a rate
// is confirmed. Change any rate in the dashboard (Service areas).

const fares = (go, comfort, xl) => {
  const c = (n) => Math.round(n * 100);
  const row = ([base, perKm, perMin, minimum, booking, cancel]) => ({
    baseFareCents: c(base), perKmCents: c(perKm), perMinCents: c(perMin),
    minimumFareCents: c(minimum), bookingFeeCents: c(booking), cancelFeeCents: c(cancel),
  });
  return { opt_go: row(go), opt_comfort: row(comfort), opt_xl: row(xl) };
};

//                 [base, per km, per min, minimum, booking fee, cancel fee]
// Djibouti: a 9.6 km, 26 min Vela Go trip comes to about 1,100 DJF with service fee and VAT.
const DJIBOUTI_FARES = fares([150, 60, 7, 300, 100, 300], [250, 80, 9, 450, 100, 400], [300, 95, 11, 550, 100, 500]);

// One-time price changes for areas that already exist on a running server (each runs once).
const FARE_UPDATES = [
  { id: 'dj-2026-12-14', areaId: 'area_dj', fares: DJIBOUTI_FARES },
];

const COUNTRY_AREAS = [
  { id: 'area_dj', name: 'Djibouti', center: { lat: 11.5890, lng: 43.1450 }, radiusKm: 120, currency: 'DJF', taxPct: 10, taxName: 'VAT',
    fares: DJIBOUTI_FARES },
  { id: 'area_et', name: 'Ethiopia', center: { lat: 9.1500, lng: 40.4900 }, radiusKm: 700, currency: 'ETB', roundToCents: 100, taxPct: 15, taxName: 'VAT',
    fares: fares([70, 20, 2, 150, 15, 50], [90, 26, 3, 200, 15, 70], [120, 32, 3.5, 250, 15, 90]) },
  { id: 'area_so_south', name: 'Somalia (Mogadishu)', center: { lat: 2.6000, lng: 45.6000 }, radiusKm: 300, currency: 'USD', roundToCents: 25, taxPct: 0, taxName: 'Tax',
    fares: fares([1, 0.4, 0.04, 2, 0.25, 1], [1.5, 0.55, 0.05, 3, 0.25, 1.5], [2, 0.7, 0.06, 4, 0.25, 2]) },
  { id: 'area_so_puntland', name: 'Somalia (Bosaso, Garowe)', center: { lat: 9.6000, lng: 49.0000 }, radiusKm: 250, currency: 'USD', roundToCents: 25, taxPct: 0, taxName: 'Tax',
    fares: fares([1, 0.4, 0.04, 2, 0.25, 1], [1.5, 0.55, 0.05, 3, 0.25, 1.5], [2, 0.7, 0.06, 4, 0.25, 2]) },
  { id: 'area_somaliland', name: 'Somaliland (Hargeisa, Berbera, Burao)', center: { lat: 9.8000, lng: 44.8000 }, radiusKm: 140, currency: 'USD', roundToCents: 25, taxPct: 0, taxName: 'Tax',
    fares: fares([1, 0.4, 0.04, 2, 0.25, 1], [1.5, 0.55, 0.05, 3, 0.25, 1.5], [2, 0.7, 0.06, 4, 0.25, 2]) },
];

/** Adds any missing country areas. Safe to run on every start; existing areas are left as they are. */
function addCountryAreas() {
  let changed = false;
  for (const a of COUNTRY_AREAS) {
    const existing = db.byId('serviceAreas', a.id);
    if (!existing) {
      db.data.serviceAreas.push({ ...a, units: 'km', surgeMultiplier: 1, active: true, rideOptionIds: null, createdAt: db.now() });
      changed = true;
      continue;
    }
    // Fill in settings added later without overwriting anything already set.
    for (const [k, v] of Object.entries(a)) {
      if (existing[k] === undefined) { existing[k] = v; changed = true; }
    }
  }
  const applied = db.data.meta.fareUpdates || (db.data.meta.fareUpdates = []);
  for (const u of FARE_UPDATES) {
    const area = db.byId('serviceAreas', u.areaId);
    if (!area || applied.includes(u.id)) continue;
    area.fares = { ...area.fares, ...structuredClone(u.fares) };
    applied.push(u.id);
    changed = true;
  }
  // The wide pilot area is priced for the US, so it shows miles.
  const pilot = db.byId('serviceAreas', 'area_sf');
  if (pilot && !pilot.units) { pilot.units = 'mi'; changed = true; }
  if (changed) db.saveNow();
}


// ---- App Review --------------------------------------------------------
// Accounts for Apple's App Review team, created once on every server (production too).
// Only password hashes are stored here; the passwords are given to Apple in the review notes.
// The driver is approved with an approved car, so the reviewer can go online and take a test ride.
const REVIEW_RIDER = { id: 'usr_review_rider', name: 'App Review Rider', email: 'review.rider@vela-sas.com', phone: '+253 77 00 00 01',
  passwordHash: 'scrypt$5b0f51cf3813c05de5916974beeb70e5$1a2d0dc004eaff25503929b691e2e9afb6190a61a04859ab5f1ca94a6e21a66d2381f6acd0c88ae4c36eb9751a5a2af8c4b87c39a43e0ac0dc359b4f4c9d536e' };
const REVIEW_DRIVER = { id: 'usr_review_driver', name: 'App Review Driver', email: 'review.driver@vela-sas.com', phone: '+253 77 00 00 02',
  passwordHash: 'scrypt$49f0d71be3f217687bfea22fd36bff6d$b0fa4aec47c9ef9558f99caecad3017f0eb0d16f98418c7f4d3426094381078907387dc38b2ce54a09274c0ea5e66fdc645edd12b883036e6fa52cef0473c2c6' };

function addReviewAccounts() {
  const now = db.now();
  let changed = false;
  for (const u of [REVIEW_RIDER, REVIEW_DRIVER]) {
    if (db.byId('users', u.id) || db.data.users.some((x) => x.email === u.email)) continue;
    db.data.users.push({ ...u, role: u === REVIEW_DRIVER ? 'driver' : 'rider', status: 'active', ratingSum: 0, ratingCount: 0, photoKey: null, createdAt: now });
    changed = true;
  }
  if (db.byId('users', REVIEW_DRIVER.id) && !db.data.drivers.some((d) => d.userId === REVIEW_DRIVER.id)) {
    const vehicle = { id: 'veh_review', driverId: REVIEW_DRIVER.id, make: 'Toyota', model: 'Corolla', year: 2021, color: 'White', plate: 'REVIEW1', seats: 4,
      status: 'approved', rideOptionIds: ['opt_go', 'opt_comfort'], createdAt: now };
    if (!db.byId('vehicles', vehicle.id)) db.data.vehicles.push(vehicle);
    const doc = (type, label, expiresOn) => ({ id: db.id('doc'), type, label, fileKey: null, status: 'approved', note: 'App Review account', expiresOn, uploadedAt: now, reviewedBy: 'system', reviewedAt: now });
    db.data.drivers.push({
      userId: REVIEW_DRIVER.id, status: 'approved', online: false, vehicleId: vehicle.id,
      license: { number: 'REVIEW-0001', region: 'DJ', expiresOn: '2030-12-31' },
      insurance: { provider: 'App Review', policyNumber: 'REVIEW-0001', expiresOn: '2030-12-31' },
      documents: [doc('identity', 'Identity photo', null), doc('license', 'Driver’s license', '2030-12-31'), doc('insurance', 'Insurance certificate', '2030-12-31')],
      location: null, lastSeenAt: now, tripCount: 0, submittedAt: now, approvedAt: now, createdAt: now,
    });
    changed = true;
  }
  if (changed) db.saveNow();
}

module.exports = { seed, addCountryAreas, addReviewAccounts, DEMO_PASSWORD };
