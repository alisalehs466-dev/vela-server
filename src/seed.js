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

module.exports = { seed, DEMO_PASSWORD };
