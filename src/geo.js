'use strict';
// Distances, service-area lookup, and road routing.
// Routing uses Google Maps when GOOGLE_MAPS_KEY is set, otherwise an OSRM server
// (ROUTING_URL, default: the public OSRM demo, for testing only). If routing is
// slow or down, we fall back to a straight-line estimate so quotes never block.

const db = require('./db');

const ROUTING_URL = process.env.ROUTING_URL || 'https://router.project-osrm.org';
const ROUTING_TIMEOUT_MS = Number(process.env.ROUTING_TIMEOUT_MS || 4000);
const ROAD_FACTOR = 1.35;          // straight line → typical road distance
const CITY_SPEED_MPS = 8.3;        // ~30 km/h average city speed

function haversine(a, b) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Rough driving time between two points without calling the router. */
function estimateDriveSeconds(a, b) {
  return Math.round((haversine(a, b) * ROAD_FACTOR) / CITY_SPEED_MPS) + 60;
}

/** Live ETA from a driver's position: no fixed buffer, 0 once they're there. */
function liveDriveSeconds(a, b) {
  const d = haversine(a, b);
  if (d < 150) return 0; // parked at the pickup / drop-off (GPS and road snapping)
  return Math.round((d * ROAD_FACTOR) / CITY_SPEED_MPS);
}

/** Shortest distance in meters from a point to a route path ([[lat, lng], ...]). */
function distanceToPath(p, path) {
  if (!Array.isArray(path) || !path.length) return Infinity;
  // Flat projection around the point: accurate to a few meters over city distances.
  const kx = 111320 * Math.cos((p.lat * Math.PI) / 180);
  const ky = 110540;
  const xy = (q) => [(q[1] - p.lng) * kx, (q[0] - p.lat) * ky];
  if (path.length === 1) { const [x, y] = xy(path[0]); return Math.hypot(x, y); }
  let best = Infinity;
  for (let i = 1; i < path.length; i++) {
    const [ax, ay] = xy(path[i - 1]);
    const [bx, by] = xy(path[i]);
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}

function validPoint(p) {
  return p && Number.isFinite(p.lat) && Number.isFinite(p.lng)
    && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180;
}

/** The most specific active area covering a point: a city or country wins over a wider fallback area. */
function areaFor(point) {
  return db.data.serviceAreas
    .filter((a) => a.active && haversine(point, a.center) <= a.radiusKm * 1000)
    .sort((a, b) => a.radiusKm - b.radiusKm)[0] || null;
}

// Google encoded polyline → [[lat, lng], ...]
function decodePolyline(str) {
  let index = 0, lat = 0, lng = 0;
  const out = [];
  while (index < str.length) {
    for (const which of [0, 1]) {
      let result = 0, shift = 0, b;
      do {
        b = str.charCodeAt(index++) - 63;
        result |= (b & 0x1f) << shift;
        shift += 5;
      } while (b >= 0x20);
      const delta = result & 1 ? ~(result >> 1) : result >> 1;
      if (which === 0) lat += delta; else lng += delta;
    }
    out.push([lat / 1e5, lng / 1e5]);
  }
  return out;
}

/** Thins a long path so responses stay small on slow connections. */
function simplify(points, max = 300) {
  if (points.length <= max) return points;
  const step = points.length / max;
  const out = [];
  for (let i = 0; i < max; i++) out.push(points[Math.floor(i * step)]);
  out.push(points[points.length - 1]);
  return out;
}

// ---- Google Maps (Routes API) ----------------------------------------------
// With GOOGLE_MAPS_KEY set, routes and turn-by-turn directions come from Google
// (best street data in Djibouti, Ethiopia and Somalia). Without it, or if Google
// fails, we use OSRM, then a straight-line estimate, so quotes never block.

const GOOGLE_MAPS_KEY = process.env.GOOGLE_MAPS_KEY || '';
// Languages Google writes directions in for us; for others the app builds them itself.
const GOOGLE_LANGS = new Set(['en', 'fr', 'es', 'ar']);

async function googleRoute(a, b, { steps = false, lang = 'en' } = {}) {
  if (!GOOGLE_MAPS_KEY) return null;
  const fields = ['routes.distanceMeters', 'routes.duration', 'routes.polyline.encodedPolyline'];
  if (steps) fields.push('routes.legs.steps.navigationInstruction', 'routes.legs.steps.polyline.encodedPolyline', 'routes.legs.steps.distanceMeters');
  const body = {
    origin: { location: { latLng: { latitude: a.lat, longitude: a.lng } } },
    destination: { location: { latLng: { latitude: b.lat, longitude: b.lng } } },
    travelMode: 'DRIVE',
    ...(GOOGLE_LANGS.has(lang) ? { languageCode: lang } : {}),
  };
  try {
    const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': GOOGLE_MAPS_KEY, 'X-Goog-FieldMask': fields.join(',') },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ROUTING_TIMEOUT_MS),
    });
    const j = await res.json();
    if (!res.ok) { console.error('Google Routes', res.status, j.error && j.error.status); return null; }
    return (j.routes && j.routes[0]) || null;
  } catch (err) {
    console.error('Google Routes error', err.message);
    return null;
  }
}

/** Google maneuver (e.g. TURN_SLIGHT_LEFT) → the OSRM-style type and modifier the apps understand. */
function fromGoogleManeuver(m = '') {
  const side = m.includes('LEFT') ? 'left' : m.includes('RIGHT') ? 'right' : null;
  if (m === 'DEPART') return { type: 'depart', modifier: null };
  if (m.startsWith('ROUNDABOUT')) return { type: 'roundabout', modifier: side };
  if (m.startsWith('UTURN')) return { type: 'turn', modifier: 'uturn' };
  if (m.startsWith('RAMP')) return { type: 'on ramp', modifier: side };
  if (m.startsWith('FORK')) return { type: 'fork', modifier: side };
  if (m === 'MERGE') return { type: 'merge', modifier: null };
  if (m === 'NAME_CHANGE' || m === 'STRAIGHT') return { type: 'continue', modifier: 'straight' };
  if (m.includes('SLIGHT')) return { type: 'turn', modifier: `slight ${side}` };
  if (m.includes('SHARP')) return { type: 'turn', modifier: `sharp ${side}` };
  if (side) return { type: 'turn', modifier: side };
  return { type: 'continue', modifier: 'straight' };
}

const parseSeconds = (d) => Math.round(parseFloat(String(d || '0').replace('s', '')) || 0);

// ---- Turn-by-turn directions for the apps --------------------------------
// Apple Maps has no driving directions in Djibouti, Ethiopia or Somalia, so the
// apps ask us. Answers are cached briefly: many requests repeat (reroutes,
// rider and driver following the same trip), and it keeps the Google bill low.

const directionsCache = new Map();

async function directions(a, b, lang = 'en') {
  const key = [a.lat, a.lng, b.lat, b.lng].map((n) => n.toFixed(4)).join(',') + '|' + lang;
  const hit = directionsCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.value;
  if (process.env.ROUTING_DISABLED === '1') return null;
  const value = (await googleDirections(a, b, lang)) || (await osrmDirections(a, b));
  if (value) {
    directionsCache.set(key, { at: Date.now(), value });
    if (directionsCache.size > 2000) directionsCache.delete(directionsCache.keys().next().value);
  }
  return value;
}

async function googleDirections(a, b, lang) {
  const r = await googleRoute(a, b, { steps: true, lang });
  if (!r || !r.legs) return null;
  const path = [];
  const steps = [];
  for (const leg of r.legs) {
    for (const s of leg.steps || []) {
      const at = Math.max(0, path.length - 1);
      const pts = s.polyline ? decodePolyline(s.polyline.encodedPolyline) : [];
      if (path.length) pts.shift();
      path.push(...pts);
      const nav = s.navigationInstruction || {};
      // Google's sentence is already in the rider's language; the street name is inside it.
      steps.push({ ...fromGoogleManeuver(nav.maneuver), name: null, exit: null, at, distanceM: s.distanceMeters || 0, text: nav.instructions || null });
    }
  }
  if (path.length < 2) return null;
  steps.push({ type: 'arrive', modifier: null, name: null, exit: null, at: path.length - 1, distanceM: 0, text: null });
  return { distanceM: r.distanceMeters || 0, durationS: parseSeconds(r.duration), path, steps, source: 'google' };
}

async function osrmDirections(a, b) {
  try {
    const url = `${ROUTING_URL}/route/v1/driving/${a.lng},${a.lat};${b.lng},${b.lat}?overview=full&geometries=polyline&steps=true`;
    const res = await fetch(url, { signal: AbortSignal.timeout(ROUTING_TIMEOUT_MS) });
    const body = await res.json();
    const r = body.routes && body.routes[0];
    if (body.code !== 'Ok' || !r) return null;
    // One path for the whole trip; each step says where on it its maneuver happens.
    const path = [];
    const steps = [];
    for (const leg of r.legs) {
      for (const s of leg.steps) {
        // The maneuver happens at the first point of the step (shared with the end of the previous one).
        const at = Math.max(0, path.length - 1);
        const pts = decodePolyline(s.geometry);
        if (path.length) pts.shift();
        path.push(...pts);
        const m = s.maneuver || {};
        steps.push({
          type: m.type || 'continue',
          modifier: m.modifier || null,
          name: s.name || s.ref || null,
          exit: m.exit || null,
          at, // index in `path` where this maneuver is
          distanceM: Math.round(s.distance),
        });
      }
    }
    return { distanceM: Math.round(r.distance), durationS: Math.round(r.duration), path, steps, source: 'osrm' };
  } catch (_) {
    return null;
  }
}

async function route(a, b) {
  if (process.env.ROUTING_DISABLED !== '1') {
    const g = await googleRoute(a, b);
    if (g && g.polyline) {
      return { distanceM: g.distanceMeters || 0, durationS: parseSeconds(g.duration), path: simplify(decodePolyline(g.polyline.encodedPolyline)), source: 'google' };
    }
    try {
      const url = `${ROUTING_URL}/route/v1/driving/${a.lng},${a.lat};${b.lng},${b.lat}?overview=full&geometries=polyline`;
      const res = await fetch(url, { signal: AbortSignal.timeout(ROUTING_TIMEOUT_MS) });
      const body = await res.json();
      const r = body.routes && body.routes[0];
      if (body.code === 'Ok' && r) {
        return {
          distanceM: Math.round(r.distance),
          durationS: Math.round(r.duration),
          path: simplify(decodePolyline(r.geometry)),
          source: 'osrm',
        };
      }
    } catch (_) { /* fall through to the estimate */ }
  }
  return {
    distanceM: Math.round(haversine(a, b) * ROAD_FACTOR),
    durationS: estimateDriveSeconds(a, b),
    path: [[a.lat, a.lng], [b.lat, b.lng]],
    source: 'estimate',
  };
}

module.exports = { haversine, estimateDriveSeconds, liveDriveSeconds, distanceToPath, validPoint, areaFor, route, directions, CITY_SPEED_MPS, ROAD_FACTOR };
