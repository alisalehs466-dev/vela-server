'use strict';
// JSON-file database. Everything lives in memory and is written to disk
// atomically (temp file + rename) shortly after each change, so a crash never
// leaves a half-written file. Fine for one server and a pilot city; swap this
// module for Postgres before running more than one server instance.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.VELA_DATA_DIR || path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'db.json');

const COLLECTIONS = [
  'users', 'sessions', 'drivers', 'vehicles', 'serviceAreas', 'rideOptions',
  'paymentMethods', 'quotes', 'rides', 'transactions', 'payouts', 'messages',
  'notifications', 'supportCases', 'auditLog', 'idempotency', 'devices', 'files',
];

let data = null;
let saveTimer = null;

function load() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(path.join(DATA_DIR, 'uploads'), { recursive: true });
  if (fs.existsSync(FILE)) {
    data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } else {
    data = {};
  }
  for (const name of COLLECTIONS) data[name] = data[name] || [];
  data.meta = data.meta || { createdAt: new Date().toISOString() };
  return data;
}

function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, FILE);
}

/** Schedules a write. Many changes in the same tick become one write. */
function save() {
  if (!saveTimer) saveTimer = setTimeout(saveNow, 150);
}

function id(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

const now = () => new Date().toISOString();

module.exports = {
  DATA_DIR,
  load,
  save,
  saveNow,
  id,
  now,
  get data() { return data; },
  table(name) { return data[name]; },
  find(name, pred) { return data[name].find(pred); },
  filter(name, pred) { return data[name].filter(pred); },
  byId(name, value) { return data[name].find((r) => r.id === value); },
  insert(name, row) { data[name].push(row); save(); return row; },
  remove(name, pred) {
    const before = data[name].length;
    data[name] = data[name].filter((r) => !pred(r));
    save();
    return before - data[name].length;
  },
};
