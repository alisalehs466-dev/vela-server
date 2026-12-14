'use strict';
// Backups.
// - Daily: a gzipped copy of the database in VELA_DATA_DIR/backups, the last
//   BACKUP_KEEP_DAYS (14) kept. Protects against a bad write or a mistake, but
//   lives on the same disk, so also download a full backup regularly.
// - Download: a .tar.gz of the database and every uploaded document, streamed
//   so even a large uploads folder doesn't have to fit in memory.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const db = require('./db');

const DIR = path.join(db.DATA_DIR, 'backups');
const KEEP = Number(process.env.BACKUP_KEEP_DAYS || 14);

/** Writes today's snapshot if there isn't one yet, then removes old ones. */
function daily() {
  fs.mkdirSync(DIR, { recursive: true });
  const day = new Date().toISOString().slice(0, 10);
  const file = path.join(DIR, `db-${day}.json.gz`);
  if (!fs.existsSync(file)) {
    db.saveNow();
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, zlib.gzipSync(fs.readFileSync(path.join(db.DATA_DIR, 'db.json'))));
    fs.renameSync(tmp, file);
    console.log('Backup written', path.basename(file));
  }
  const old = fs.readdirSync(DIR).filter((f) => /^db-\d{4}-\d{2}-\d{2}\.json\.gz$/.test(f)).sort().slice(0, -KEEP);
  for (const f of old) fs.rmSync(path.join(DIR, f), { force: true });
}

/** List of daily snapshots, newest first. */
function list() {
  if (!fs.existsSync(DIR)) return [];
  return fs.readdirSync(DIR).filter((f) => f.endsWith('.json.gz')).sort().reverse()
    .map((f) => ({ name: f, bytes: fs.statSync(path.join(DIR, f)).size }));
}

// ---- tar writer (ustar), enough for regular files ------------------------

function tarHeader(name, size, mtime) {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0, 'utf8');
  h.write('0000644\0', 100);
  h.write('0000000\0', 108);
  h.write('0000000\0', 116);
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  h.write(`${Math.floor(mtime / 1000).toString(8).padStart(11, '0')}\0`, 136);
  h.write('        ', 148); // checksum field counts as spaces while summing
  h.write('0', 156);
  h.write('ustar\0', 257);
  h.write('00', 263);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return h;
}

/** Every file under `dir`, as paths relative to it. */
function walk(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p, base);
    return e.isFile() ? [path.relative(base, p)] : [];
  });
}

/** Streams db.json + uploads/ as a .tar.gz into `out` (an HTTP response). */
async function streamFull(out) {
  db.saveNow();
  const gz = zlib.createGzip();
  gz.pipe(out);
  const write = (buf) => (gz.write(buf) ? null : new Promise((r) => gz.once('drain', r)));
  const files = ['db.json', ...walk(path.join(db.DATA_DIR, 'uploads')).map((f) => path.join('uploads', f))];
  for (const rel of files) {
    const full = path.join(db.DATA_DIR, rel);
    let stat;
    try { stat = fs.statSync(full); } catch { continue; } // removed while we were working
    // Read each file whole: uploads are photos of a few MB at most.
    const body = fs.readFileSync(full);
    await write(tarHeader(rel.split(path.sep).join('/'), body.length, stat.mtimeMs));
    await write(body);
    const pad = (512 - (body.length % 512)) % 512;
    if (pad) await write(Buffer.alloc(pad));
  }
  await write(Buffer.alloc(1024)); // end of archive
  gz.end();
  await new Promise((r) => out.once('finish', r));
  return files.length;
}

module.exports = { daily, list, streamFull, tarHeader };
