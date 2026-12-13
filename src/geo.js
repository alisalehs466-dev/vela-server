'use strict';
// Distances, service-area lookup, and road routing.
// Routing uses an OSRM server (ROUTING_URL, default: the public OSRM demo,
// which is for testing only — run your own OSRM or use a paid provider in
// production). If routing is slow or down, we fall back to a straight-line
// estimate so quotes never block.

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

// ---- Turn-by-turn directions for the apps --------------------------------
// Apple Maps has no driving directions in Djibouti, Ethiopia or Somalia, so the
// apps ask us. Answers are cached briefly: many requests repeat (reroutes,
// rider and driver following the same trip).

const directionsCache = new Map();

async function directions(a, b) {
  const key = [a.lat, a.lng, b.lat, b.lng].map((n) => n.toFixed(4)).join(',');
  const hit = directionsCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.value;
  if (process.env.ROUTING_DISABLED === '1') return null;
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
    const value = { distanceM: Math.round(r.distance), durationS: Math.round(r.duration), path, steps, source: 'osrm' };
    directionsCache.set(key, { at: Date.now(), value });
    if (directionsCache.size > 2000) directionsCache.delete(directionsCache.keys().next().value);
    return value;
  } catch (_) {
    return null;
  }
}

async function route(a, b) {
  if (process.env.ROUTING_DISABLED !== '1') {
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

module.exports = { haversine, estimateDriveSeconds, liveDriveSeconds, validPoint, areaFor, route, directions, CITY_SPEED_MPS, ROAD_FACTOR };
