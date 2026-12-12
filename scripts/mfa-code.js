'use strict';
// Development helper: prints the current MFA code for a staff account, read
// from the local database. Refuses to run in production.
//   npm run mfa-code              → admin@vela.test
//   npm run mfa-code -- ops@x.com

if (process.env.NODE_ENV === 'production') {
  console.error('Not available in production. Use your authenticator app.');
  process.exit(1);
}
const fs = require('fs');
const path = require('path');
const { totpNow } = require('../src/auth');

const dir = process.env.VELA_DATA_DIR || path.join(__dirname, '..', 'data');
const data = JSON.parse(fs.readFileSync(path.join(dir, 'db.json'), 'utf8'));
const email = process.argv[2] || 'admin@vela.test';
const user = data.users.find((u) => u.role === 'admin' && u.email === email);
if (!user || !(user.mfaSecret || user.mfaPendingSecret)) {
  console.error(`No MFA set up for ${email}.`);
  process.exit(1);
}
const left = 30 - (Math.floor(Date.now() / 1000) % 30);
console.log(`${totpNow(user.mfaSecret || user.mfaPendingSecret)}  (valid ${left}s more)`);
