'use strict';
// Address and place search with Google Places (New), for the rider's "Where to?".
// Apple Maps finds few places in Djibouti, Ethiopia and Somalia; Google knows the
// hotels, neighbourhoods and landmarks people actually search for.
//
// Suggestions and the chosen place share a session token, which Google bills as
// one search. Only the fields we need are requested (cheapest tier).

const KEY = process.env.GOOGLE_MAPS_KEY || '';
const TIMEOUT_MS = 4000;
const LANGS = new Set(['en', 'fr', 'es', 'ar', 'so']);
// Vela only serves these countries, so search only finds places there (Google region codes).
const COUNTRIES = String(process.env.SERVICE_COUNTRIES || 'dj,et,so').toLowerCase().split(',').map((c) => c.trim()).filter((c) => /^[a-z]{2}$/.test(c));

const enabled = () => !!KEY;

async function google(url, { method = 'GET', body, fields }) {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': KEY, ...(fields ? { 'X-Goog-FieldMask': fields } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error('Google Places', res.status, j.error && j.error.status);
    return null;
  }
  return j;
}

/** Suggestions while typing, near `near` ({lat, lng}). */
async function autocomplete(input, near, lang, session) {
  const body = {
    input,
    ...(COUNTRIES.length ? { includedRegionCodes: COUNTRIES.slice(0, 15) } : {}),
    ...(LANGS.has(lang) ? { languageCode: lang } : {}),
    ...(session ? { sessionToken: session } : {}),
    ...(near ? { locationBias: { circle: { center: { latitude: near.lat, longitude: near.lng }, radius: 50000 } }, origin: { latitude: near.lat, longitude: near.lng } } : {}),
  };
  const j = await google('https://places.googleapis.com/v1/places:autocomplete', { method: 'POST', body });
  if (!j) return null;
  return (j.suggestions || [])
    .map((s) => s.placePrediction)
    .filter(Boolean)
    .slice(0, 8)
    .map((p) => ({
      id: p.placeId,
      title: (p.structuredFormat && p.structuredFormat.mainText && p.structuredFormat.mainText.text) || (p.text && p.text.text) || '',
      subtitle: (p.structuredFormat && p.structuredFormat.secondaryText && p.structuredFormat.secondaryText.text) || '',
      distanceM: p.distanceMeters || null,
    }));
}

/** Coordinates and address of a chosen suggestion. */
async function details(id, lang, session) {
  if (!/^[\w-]{10,300}$/.test(id)) return null;
  const params = new URLSearchParams();
  if (session) params.set('sessionToken', session);
  if (LANGS.has(lang)) params.set('languageCode', lang);
  const j = await google(`https://places.googleapis.com/v1/places/${encodeURIComponent(id)}?${params}`, { fields: 'id,formattedAddress,location' });
  if (!j || !j.location) return null;
  return { lat: j.location.latitude, lng: j.location.longitude, address: j.formattedAddress || '' };
}

module.exports = { enabled, autocomplete, details };
