'use strict';
// Public "follow my trip" page opened from a link the rider shares.

const token = location.pathname.split('/').pop();
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const map = L.map('map').setView([37.7749, -122.4194], 13);
L.tileLayer('https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png', { subdomains: 'abcd', maxZoom: 19, attribution: '&copy; OpenStreetMap contributors &copy; CARTO' }).addTo(map);
const layer = L.layerGroup().addTo(map);
const icon = (color, cls) => L.divIcon({ className: '', html: `<div class="${cls}" style="background:${color}"></div>`, iconSize: [18, 18], iconAnchor: [9, 9] });
let fitted = false;

async function refresh() {
  try {
    const res = await fetch(`/api/public/trips/${encodeURIComponent(token)}`);
    const body = await res.json();
    if (!res.ok) { document.getElementById('info').innerHTML = `<p>${esc(body.error)}</p>`; return false; }
    const t = body.trip;
    layer.clearLayers();
    L.polyline(t.path, { color: '#111418', weight: 4, opacity: 0.6 }).addTo(layer);
    L.marker([t.pickup.lat, t.pickup.lng], { icon: icon('#111418', 'pin-marker') }).addTo(layer);
    L.marker([t.dropoff.lat, t.dropoff.lng], { icon: icon('#ff5a36', 'pin-marker') }).addTo(layer);
    if (t.driverLocation) L.marker([t.driverLocation.lat, t.driverLocation.lng], { icon: icon('#2a78d6', 'car-marker') }).addTo(layer);
    if (!fitted) { map.fitBounds(L.polyline(t.path).getBounds(), { padding: [30, 30] }); fitted = true; }
    const eta = t.etaS ? ` · about ${Math.max(1, Math.round(t.etaS / 60))} min` : '';
    document.getElementById('info').innerHTML = `
      <div class="muted">${esc(t.riderFirstName)} shared this trip with you</div>
      <div class="status">${esc(t.statusLabel)}${esc(eta)}</div>
      <div>To <b>${esc(t.dropoff.address)}</b></div>
      ${t.driver ? `<div class="person section"><img class="avatar" src="${esc(t.driver.photoUrl || '')}" alt=""><div><b>${esc(t.driver.name)}</b>${t.driver.rating ? ` · ★ ${t.driver.rating}` : ''}<div class="muted">${esc(t.vehicle ? `${t.vehicle.description} · ${t.vehicle.plate}` : '')}</div></div></div>` : ''}
      ${t.driverLocation && t.driverLocation.ageS > 30 ? `<p class="notice warn section">Driver location last updated ${t.driverLocation.ageS}s ago.</p>` : ''}`;
    return !['completed', 'canceled', 'no_drivers'].includes(t.status);
  } catch {
    return true;
  }
}

(async function loop() {
  while (await refresh()) await new Promise((r) => setTimeout(r, 4000));
})();
