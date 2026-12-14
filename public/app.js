'use strict';
// Vela Super Admin dashboard. Plain JavaScript, no build step.

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Amounts are hundredths of the currency unit; each ride and payment carries its own currency.
const money = (c, cur = 'USD') => {
  if (c == null) return '—';
  try { return new Intl.NumberFormat('en-US', { style: 'currency', currency: cur }).format(c / 100); } catch { return `${cur} ${(c / 100).toFixed(2)}`; }
};
const km = (m) => (m == null ? '—' : `${(m / 1000).toFixed(1)} km`);
const mins = (s) => (s == null ? '—' : `${Math.max(1, Math.round(s / 60))} min`);
const when = (iso) => (iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—');
const ago = (iso) => {
  if (!iso) return '—';
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return when(iso);
};

const state = {
  token: sessionStorage.getItem('vela.token'),
  me: null,
  roles: [],
  page: location.hash.slice(1) || 'overview',
  drawer: null,
  filters: {},
  version: 0,
  login: {},
  map: null,
  layers: null,
};

// ---- API ----------------------------------------------------------------

async function api(method, url, body, { raw = false } = {}) {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}), ...(method !== 'GET' ? { 'Idempotency-Key': crypto.randomUUID() } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && state.me) { signOut(); throw new Error('Your session ended. Please sign in again.'); }
  if (raw) return res;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function toast(msg, error = false) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = `toast${error ? ' error' : ''}`;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => el.classList.add('hidden'), error ? 6000 : 3000);
}

const can = (perm) => state.me && state.me.permissions.includes(perm);

// ---- Sign in (password → authenticator code) ---------------------------

function renderLogin() {
  $('#shell').classList.add('hidden');
  const el = $('#login');
  el.classList.remove('hidden');
  const s = state.login;
  let body;
  if (s.step === 'mfa') {
    body = `
      ${s.setup ? `
        <p><b>Set up two-step verification.</b> Add this key to an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password) as a time-based code:</p>
        <div class="secret">${esc(s.setup.secret.replace(/(.{4})/g, '$1 '))}</div>
        <p class="small"><a href="${esc(s.setup.otpauthUrl)}">Open in authenticator app</a> (on a phone)</p>` : '<p>Enter the 6-digit code from your authenticator app.</p>'}
      <form data-form="mfa">
        <label>Authenticator code<input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="7" required autofocus></label>
        <button class="btn primary block">Verify and sign in</button>
      </form>
      <p class="small"><a href="#" data-act="restartLogin">Start over</a></p>`;
  } else if (s.step === 'password') {
    body = `
      <p>Choose a new password (at least 10 characters) to replace your temporary one.</p>
      <form data-form="newPassword">
        <label>New password<input name="next" type="password" minlength="10" autocomplete="new-password" required autofocus></label>
        <button class="btn primary block">Save password</button>
      </form>`;
  } else {
    body = `
      <p>Staff sign-in.</p>
      <form data-form="login">
        <label>Email or username<input name="email" type="text" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required autofocus></label>
        <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
        <button class="btn primary block">Continue</button>
      </form>`;
  }
  el.innerHTML = `<div class="login-card"><div class="brand"><img src="/logo-mark.svg" alt=""><span>Vela</span><em>Admin</em></div>${s.error ? `<div class="notice bad">${esc(s.error)}</div>` : ''}${body}</div>`;
  const focus = el.querySelector('[autofocus]');
  if (focus) focus.focus();
}

const forms = {};
const actions = {};

forms.login = async (f) => {
  try {
    const r = await api('POST', '/api/admin/login', { email: f.email, password: f.password });
    if (r.token) {
      // Two-step verification is switched off: signed in straight away.
      state.token = r.token;
      sessionStorage.setItem('vela.token', r.token);
      if (r.mustChangePassword) { state.login = { step: 'password', password: f.password }; renderLogin(); return; }
      state.login = {};
      await boot();
      return;
    }
    state.login = { step: 'mfa', mfaToken: r.mfaToken, setup: r.setup, password: f.password };
  } catch (e) { state.login = { error: e.message }; }
  renderLogin();
};

forms.mfa = async (f) => {
  try {
    const r = await api('POST', '/api/admin/mfa', { mfaToken: state.login.mfaToken, code: f.code });
    state.token = r.token;
    sessionStorage.setItem('vela.token', r.token);
    if (r.mustChangePassword) { state.login = { step: 'password', password: state.login.password }; renderLogin(); return; }
    state.login = {};
    await boot();
  } catch (e) { state.login.error = e.message; renderLogin(); }
};

forms.newPassword = async (f) => {
  try {
    await api('POST', '/api/admin/password', { current: state.login.password, next: f.next });
    state.login = {};
    await boot();
  } catch (e) { state.login.error = e.message; renderLogin(); }
};

actions.restartLogin = () => { state.login = {}; renderLogin(); };

async function signOut() {
  try { if (state.token) await fetch('/api/admin/logout', { method: 'POST', headers: { Authorization: `Bearer ${state.token}` } }); } catch {}
  sessionStorage.removeItem('vela.token');
  state.token = null;
  state.me = null;
  state.login = {};
  renderLogin();
}
actions.signOut = signOut;

// ---- Shell + navigation -------------------------------------------------

const PAGES = [
  { group: 'Operations' },
  { id: 'overview', title: 'Overview', perm: 'dispatch.view', render: renderOverview },
  { id: 'live', title: 'Live map & dispatch', perm: 'dispatch.view', render: renderLive },
  { id: 'rides', title: 'Rides', perm: 'dispatch.view', render: renderRides },
  { id: 'support', title: 'Support cases', perm: 'support.view', render: renderSupport },
  { group: 'People & fleet' },
  { id: 'riders', title: 'Customers', perm: 'riders.view', render: renderRiders },
  { id: 'drivers', title: 'Drivers', perm: 'drivers.view', render: renderDrivers },
  { id: 'vehicles', title: 'Vehicles', perm: 'vehicles.view', render: renderVehicles },
  { group: 'Marketplace' },
  { id: 'areas', title: 'Service areas', perm: 'areas.view', render: renderAreas },
  { id: 'pricing', title: 'Ride options & pricing', perm: 'pricing.view', render: renderPricing },
  { group: 'Money' },
  { id: 'payments', title: 'Payments & refunds', perm: 'payments.view', render: renderPayments },
  { id: 'payouts', title: 'Driver payouts', perm: 'payouts.view', render: renderPayouts },
  { id: 'reports', title: 'Reports', perm: 'reports.view', render: renderReports },
  { group: 'Administration' },
  { id: 'staff', title: 'Staff & roles', perm: 'staff.manage', render: renderStaff },
  { id: 'audit', title: 'Audit log', perm: 'audit.view', render: renderAudit },
];

async function boot() {
  try {
    const r = await api('GET', '/api/admin/me');
    state.me = r.staff;
    state.roles = r.roles;
  } catch { state.token = null; sessionStorage.removeItem('vela.token'); renderLogin(); return; }
  $('#login').classList.add('hidden');
  $('#shell').classList.remove('hidden');
  $('#me').innerHTML = `<b>${esc(state.me.name)}</b>${esc(state.me.roleLabel)}<br><button class="btn small" data-act="signOut">Sign out</button>`;
  const allowed = PAGES.filter((p) => !p.id || can(p.perm));
  if (!allowed.find((p) => p.id === state.page)) state.page = allowed.find((p) => p.id).id;
  renderNav();
  await renderPage();
  syncLoop();
}

function renderNav(badges = state.badges || {}) {
  state.badges = badges;
  const html = [];
  let pendingGroup = null;
  for (const p of PAGES) {
    if (!p.id) { pendingGroup = p.group; continue; }
    if (!can(p.perm)) continue;
    if (pendingGroup) { html.push(`<div class="group">${esc(pendingGroup)}</div>`); pendingGroup = null; }
    const b = badges[p.id] ? `<span class="badge">${badges[p.id]}</span>` : '';
    html.push(`<a data-act="go" data-page="${p.id}" class="${p.id === state.page ? 'active' : ''}">${esc(p.title)}${b}</a>`);
  }
  $('#nav').innerHTML = html.join('');
}

actions.go = ({ page }) => {
  state.page = page;
  location.hash = page;
  renderNav();
  renderPage();
};

window.addEventListener('hashchange', () => {
  const page = location.hash.slice(1);
  if (page && page !== state.page && state.me) actions.go({ page });
});

async function renderPage() {
  const page = PAGES.find((p) => p.id === state.page);
  $('#title').textContent = page.title;
  if (state.page !== 'live' && state.map) { state.map.remove(); state.map = null; }
  try {
    await page.render($('#main'));
  } catch (e) {
    $('#main').innerHTML = `<div class="notice bad">${esc(e.message)}</div>`;
  }
}

/** True while staff are typing, so live refreshes don't wipe their input. */
function busyTyping() {
  const a = document.activeElement;
  return a && ['INPUT', 'TEXTAREA', 'SELECT'].includes(a.tagName) && a.type !== 'search';
}

async function syncLoop() {
  if (syncLoop.running) return;
  syncLoop.running = true;
  while (state.me) {
    try {
      const r = await api('GET', `/api/admin/sync?since=${state.version}&wait=25`);
      $('#live-dot').classList.add('on');
      if (r.version !== state.version) {
        const first = state.version === 0;
        state.version = r.version;
        if (!first && !busyTyping()) {
          await (state.page === 'live' ? updateLive() : renderPage());
          if (state.drawer) await renderDrawer();
        }
        refreshBadges();
      }
    } catch {
      $('#live-dot').classList.remove('on');
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  syncLoop.running = false;
}

async function refreshBadges() {
  if (!can('dispatch.view')) return;
  try {
    const o = await api('GET', '/api/admin/overview');
    renderNav({ overview: o.attention.length || '', drivers: o.kpis.pendingApplications || '', support: o.kpis.openCases || '' });
  } catch {}
}

setInterval(() => { $('#clock').textContent = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); }, 1000);

// ---- shared bits --------------------------------------------------------

const RIDE_CHIP = { searching: 'info', accepted: 'info', arrived: 'info', in_progress: 'info', completed: 'good', canceled: '', no_drivers: 'warn' };
const rideChip = (r) => `<span class="chip ${RIDE_CHIP[r.status] || ''}">${esc(r.statusLabel || r.status)}</span>`;
const FLAG = { gps_lost: ['bad', 'GPS lost'], driver_unreachable: ['bad', 'Driver offline'], payment_failed: ['bad', 'Payment failed'], unassigned: ['warn', 'Unassigned'], safety_check: ['bad', 'Safety check'] };
const flagChips = (flags = []) => flags.map((f) => `<span class="chip ${(FLAG[f] || [])[0] || 'warn'}">${esc((FLAG[f] || [])[1] || f)}</span>`).join(' ');
const statusChip = (s) => {
  const cls = { active: 'good', approved: 'good', paid: 'good', succeeded: 'good', resolved: 'good', pending_review: 'warn', pending: 'warn', processing: 'warn', applying: '', open: 'warn', in_progress: 'info', suspended: 'bad', rejected: 'bad', failed: 'bad', deactivated: '', deleted: '', expired: 'bad', urgent: 'bad', voided: '', authorized: 'info', missing: '' }[s] ?? '';
  return `<span class="chip ${cls}">${esc(String(s).replace(/_/g, ' '))}</span>`;
};
const avatar = (url, name) => (url ? `<img class="avatar" src="${esc(url)}" alt="">` : `<div class="avatar">${esc((name || '?')[0])}</div>`);
const place = (p) => esc(p ? p.name || p.address : '—');

function table(cols, rows, { onRow, empty = 'Nothing here yet.' } = {}) {
  if (!rows.length) return `<div class="table-wrap"><div class="empty">${esc(empty)}</div></div>`;
  return `<div class="table-wrap"><table><thead><tr>${cols.map((c) => `<th class="${c.num ? 'num' : ''}">${esc(c.label)}</th>`).join('')}</tr></thead><tbody>${
    rows.map((r) => `<tr class="${onRow ? 'click' : ''}" ${onRow ? onRow(r) : ''}>${cols.map((c) => `<td class="${c.num ? 'num' : ''}">${c.html(r)}</td>`).join('')}</tr>`).join('')
  }</tbody></table></div>`;
}

function toolbar({ search, tabs, tabKey, buttons = '' }) {
  const f = state.filters[state.page] || {};
  return `<div class="toolbar">
    ${tabs ? `<div class="tabs">${tabs.map(([v, l]) => `<button data-act="filter" data-key="${tabKey}" data-value="${v}" class="${(f[tabKey] || '') === v ? 'active' : ''}">${esc(l)}</button>`).join('')}</div>` : ''}
    ${search ? `<input type="search" placeholder="${esc(search)}" value="${esc(f.q || '')}" data-search>` : ''}
    <span class="spacer"></span>${buttons}</div>`;
}

const filters = () => state.filters[state.page] || {};
const qs = (obj) => new URLSearchParams(Object.entries(obj).filter(([, v]) => v)).toString();

actions.filter = ({ key, value }) => {
  state.filters[state.page] = { ...filters(), [key]: value };
  renderPage();
};

let searchTimer;
document.addEventListener('input', (e) => {
  if (!e.target.matches('[data-search]')) return;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(async () => {
    state.filters[state.page] = { ...filters(), q: e.target.value };
    const pos = e.target.selectionStart;
    await renderPage();
    const input = $('[data-search]');
    if (input) { input.focus(); input.setSelectionRange(pos, pos); }
  }, 250);
});

// ---- Overview -----------------------------------------------------------

const ATTN = { unassigned: ['warn', '!'], slow_match: ['warn', '⏱'], gps_lost: ['bad', '⌖'], driver_unreachable: ['bad', '⚡'], payment_failed: ['bad', '$'], pin_locked: ['bad', '#'], safety: ['bad', '⚠'] };

function attentionList(items) {
  if (!items.length) return '<p class="muted">Nothing needs attention right now.</p>';
  return `<ul class="attn">${items.map((a) => `<li data-act="${a.caseId ? 'openCase' : 'openRide'}" data-id="${esc(a.caseId || a.rideId)}">
    <span class="icon ${(ATTN[a.kind] || ['info'])[0]}" aria-hidden="true">${(ATTN[a.kind] || ['', '•'])[1]}</span>
    <div><b>${esc(a.text)}</b><div class="muted small">${esc(a.kind.replace(/_/g, ' '))} · ${ago(a.at)}${a.rideId ? ` · ride …${esc(a.rideId.slice(-6))}` : ''}</div></div></li>`).join('')}</ul>`;
}

async function renderOverview(el) {
  const o = await api('GET', '/api/admin/overview');
  const k = o.kpis;
  const tile = (label, value, sub = '') => `<div class="card kpi"><div class="label">${label}</div><div class="value">${value}</div><div class="sub">${sub}</div></div>`;
  el.innerHTML = `
    <div class="grid kpis">
      ${tile('Active rides', k.activeRides)}
      ${tile('Drivers online', k.onlineDrivers)}
      ${tile('Rides today', k.ridesToday, `${k.completedToday} completed · ${k.canceledToday} canceled`)}
      ${tile('Gross bookings today', money(k.grossTodayCents), `${money(k.platformTodayCents)} platform revenue`)}
      ${tile('Driver applications', k.pendingApplications, 'waiting for review')}
      ${tile('Open support cases', k.openCases)}
      ${tile('Document alerts', k.documentAlerts, 'expired or expiring in 30 days')}
    </div>
    <div class="grid two section">
      <div class="card"><h2>Needs attention</h2>${attentionList(o.attention)}</div>
      <div class="card"><h2>Recent alerts</h2>${o.alerts.length ? `<ul class="attn">${o.alerts.slice(0, 12).map((a) => `<li ${a.rideId ? `data-act="openRide" data-id="${esc(a.rideId)}"` : ''}><div><b>${esc(a.title)}</b><div class="muted small">${esc(a.body)} · ${ago(a.at)}</div></div></li>`).join('')}</ul>` : '<p class="muted">No alerts yet.</p>'}</div>
    </div>
    ${o.documentAlerts.length ? `<div class="card section"><h2>Driver document expiry</h2>${table([
      { label: 'Driver', html: (a) => esc(a.driverName) },
      { label: 'Document', html: (a) => esc(a.document) },
      { label: 'Expires', html: (a) => esc(a.expiresOn) },
      { label: 'Status', html: (a) => (a.level === 'expired' ? statusChip('expired') : '<span class="chip warn">expiring soon</span>') },
    ], o.documentAlerts, { onRow: (a) => `data-act="openDriver" data-id="${esc(a.driverId)}"` })}</div>` : ''}`;
}

// ---- Live map -----------------------------------------------------------

const DRIVER_COLOR = { available: '#12b76a', offered: '#eda100', on_trip: '#2a78d6' };

async function renderLive(el) {
  el.innerHTML = `
    <div class="live-layout">
      <div><div id="map" class="map"></div>
        <div class="legend"><span><i style="background:${DRIVER_COLOR.available}"></i>Available driver</span><span><i style="background:${DRIVER_COLOR.offered}"></i>Request offered</span><span><i style="background:${DRIVER_COLOR.on_trip}"></i>On a trip</span><span><i style="background:#111418;border-radius:2px"></i>Pickup</span><span><i style="background:#ff5a36;border-radius:2px"></i>Drop-off</span></div>
      </div>
      <div><div class="card"><h2>Active rides <span class="muted small" id="live-count"></span></h2><div class="ride-list" id="live-rides"></div></div>
      <div class="card section"><h2>Needs attention</h2><div id="live-attn"></div></div></div>
    </div>`;
  state.map = L.map('map', { zoomControl: true }).setView([37.7749, -122.4194], 12);
  L.tileLayer(VELA_TILES.url, VELA_TILES.options).addTo(state.map);
  state.layers = L.layerGroup().addTo(state.map);
  state.fitted = false;
  await updateLive();
}

const dot = (color, cls = 'car-marker') => L.divIcon({ className: '', html: `<div class="${cls}" style="background:${color}"></div>`, iconSize: [18, 18], iconAnchor: [9, 9] });

async function updateLive() {
  if (!state.map) return;
  const d = await api('GET', '/api/admin/live');
  const g = state.layers;
  g.clearLayers();
  const bounds = [];
  for (const a of d.areas.filter((x) => x.active)) {
    L.circle([a.center.lat, a.center.lng], { radius: a.radiusKm * 1000, color: '#2a78d6', weight: 1, fillOpacity: 0.03, dashArray: '4 6' }).addTo(g);
  }
  for (const r of d.rides) {
    if (r.path && r.path.length) L.polyline(r.path, { color: '#111418', weight: 3, opacity: 0.55 }).addTo(g);
    L.marker([r.pickup.lat, r.pickup.lng], { icon: dot('#111418', 'pin-marker') }).bindTooltip(`Pickup · ${r.riderName}`).on('click', () => openRide(r.id)).addTo(g);
    L.marker([r.dropoff.lat, r.dropoff.lng], { icon: dot('#ff5a36', 'pin-marker') }).bindTooltip(`Drop-off · ${r.dropoff.name || r.dropoff.address}`).on('click', () => openRide(r.id)).addTo(g);
    bounds.push([r.pickup.lat, r.pickup.lng], [r.dropoff.lat, r.dropoff.lng]);
  }
  for (const v of d.drivers) {
    L.marker([v.location.lat, v.location.lng], { icon: dot(DRIVER_COLOR[v.state] || '#888') })
      .bindTooltip(`${v.name} · ${v.state.replace('_', ' ')}<br>${v.vehicle}`).on('click', () => openDriver(v.id)).addTo(g);
    bounds.push([v.location.lat, v.location.lng]);
  }
  if (!state.fitted && bounds.length) { state.map.fitBounds(bounds, { padding: [40, 40], maxZoom: 14 }); state.fitted = true; }
  $('#live-count').textContent = `${d.rides.length} rides · ${d.drivers.length} drivers online`;
  $('#live-rides').innerHTML = d.rides.length ? d.rides.map((r) => `<div class="ride-item" data-act="openRide" data-id="${esc(r.id)}">
    <div class="top"><b>${esc(r.riderName)}</b>${rideChip(r)}</div>
    <div class="small muted">${place(r.pickup)} → ${place(r.dropoff)}</div>
    <div class="small">${r.driverName ? `Driver: ${esc(r.driverName)}` : r.offeredTo ? `Offered to ${esc(r.offeredTo)}` : r.searchingForS != null ? `Searching ${r.searchingForS}s` : ''} ${r.driverLocation ? `· GPS ${r.driverLocation.ageS}s ago` : ''}</div>
    <div>${flagChips(r.flags)}</div></div>`).join('') : '<p class="muted">No active rides.</p>';
  $('#live-attn').innerHTML = attentionList(d.attention);
}

// ---- Rides --------------------------------------------------------------

async function renderRides(el) {
  const f = filters();
  const { rides } = await api('GET', `/api/admin/rides?${qs({ status: f.status, q: f.q, flag: f.flag })}`);
  el.innerHTML = toolbar({ search: 'Search rider, driver, address, ride ID', tabKey: 'status', tabs: [['', 'All'], ['active', 'Active'], ['completed', 'Completed'], ['canceled', 'Canceled'], ['no_drivers', 'No drivers']] })
    + table([
      { label: 'Requested', html: (r) => `${when(r.createdAt)}<div class="muted small mono">…${esc(r.id.slice(-8))}</div>` },
      { label: 'Rider', html: (r) => esc(r.riderName) },
      { label: 'Driver', html: (r) => esc(r.driverName || '—') },
      { label: 'Route', html: (r) => `${place(r.pickup)}<div class="muted small">→ ${place(r.dropoff)}</div>` },
      { label: 'Option', html: (r) => esc(r.option) },
      { label: 'Status', html: (r) => `${rideChip(r)} ${flagChips(r.flags)}` },
      { label: 'Fare', num: true, html: (r) => `${money(r.fareCents, r.currency)}${r.refundedCents ? `<div class="small muted">−${money(r.refundedCents, r.currency)} refunded</div>` : ''}` },
      { label: 'Payment', html: (r) => statusChip(r.paymentStatus) },
    ], rides, { onRow: (r) => `data-act="openRide" data-id="${esc(r.id)}"`, empty: 'No rides match.' });
}

// ---- Drawer -------------------------------------------------------------

async function openDrawer(kind, id) {
  state.drawer = { kind, id };
  $('#drawer').classList.remove('hidden');
  $('#drawer-scrim').classList.remove('hidden');
  $('#drawer').innerHTML = '<div class="drawer-body muted">Loading…</div>';
  await renderDrawer();
}
const openRide = (id) => openDrawer('ride', id);
const openDriver = (id) => openDrawer('driver', id);
actions.openRide = ({ id }) => openRide(id);
actions.openDriver = ({ id }) => openDriver(id);
actions.openRider = ({ id }) => openDrawer('rider', id);
actions.openCase = ({ id }) => openDrawer('case', id);
actions.openVehicle = ({ id }) => openDrawer('vehicle', id);
actions.openArea = ({ id }) => openDrawer('area', id);
actions.openOption = ({ id }) => openDrawer('option', id);
actions.openStaff = ({ id }) => openDrawer('staff', id);
actions.newRecord = ({ kind }) => openDrawer(kind, null);
actions.closeDrawer = () => {
  state.drawer = null;
  $('#drawer').classList.add('hidden');
  $('#drawer-scrim').classList.add('hidden');
};
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && state.drawer) actions.closeDrawer(); });

const DRAWERS = {};

async function renderDrawer() {
  if (!state.drawer) return;
  if (busyTyping() && $('#drawer').contains(document.activeElement)) return;
  const { kind, id } = state.drawer;
  try {
    const { title, html, after } = await DRAWERS[kind](id);
    $('#drawer').innerHTML = `<div class="drawer-head"><h2>${title}</h2><button class="btn small" data-act="closeDrawer">Close</button></div><div class="drawer-body">${html}</div>`;
    if (after) after();
  } catch (e) {
    $('#drawer').innerHTML = `<div class="drawer-head"><h2>Error</h2><button class="btn small" data-act="closeDrawer">Close</button></div><div class="drawer-body"><div class="notice bad">${esc(e.message)}</div></div>`;
  }
}

function receiptHtml(rc) {
  return `<div class="receipt"><div class="line"><b>${esc(rc.receiptNumber)}</b><span class="muted">${when(rc.date)}</span></div>
    ${rc.lines.map((l) => `<div class="line"><span>${esc(l.label)}</span><span>${money(l.cents, rc.currency)}</span></div>`).join('')}
    <div class="line total"><span>Total</span><span>${money(rc.totalCents, rc.currency)}</span></div>
    ${rc.refundedCents ? `<div class="line"><span>Refunded</span><span>−${money(rc.refundedCents, rc.currency)}</span></div>` : ''}
    <div class="line muted small"><span>${esc(rc.paymentMethod || '')}</span><span>${esc(rc.paymentStatus)}</span></div></div>`;
}

DRAWERS.ride = async (id) => {
  const { ride: r, eligibleDrivers } = await api('GET', `/api/admin/rides/${id}`);
  const mayAct = can('dispatch.intervene');
  const acts = [];
  if (mayAct) {
    if (r.status === 'searching') {
      acts.push(`<form data-form="assign" data-id="${r.id}" class="card"><b>Send to a specific driver</b>
        ${eligibleDrivers.length ? `<label>Driver<select name="driverId">${eligibleDrivers.map((d) => `<option value="${esc(d.id)}">${esc(d.name)} · ${km(d.distanceM)} away</option>`).join('')}</select></label><button class="btn primary small">Send request</button>` : '<p class="muted small">No eligible drivers online near the pickup.</p>'}</form>`);
    }
    if (r.status === 'no_drivers' || (r.status === 'searching' && r.searchingForS > 30)) {
      acts.push(`<button class="btn primary" data-act="intervene" data-id="${r.id}" data-action="retry">Restart driver search</button>`);
    }
    if (r.flags.includes('unassigned')) acts.push(`<button class="btn" data-act="intervene" data-id="${r.id}" data-action="dismiss">Mark handled</button>`);
    if (['accepted', 'arrived'].includes(r.status)) acts.push(`<button class="btn" data-act="interveneReason" data-id="${r.id}" data-action="reassign">Reassign to another driver</button>`);
    if (['searching', 'accepted', 'arrived'].includes(r.status)) acts.push(`<button class="btn danger" data-act="interveneReason" data-id="${r.id}" data-action="cancel">Cancel ride…</button>`);
    if (r.status === 'in_progress') acts.push(`<button class="btn" data-act="interveneReason" data-id="${r.id}" data-action="complete">Complete trip for driver…</button>`);
  }
  const canRefund = (can('payments.refund') || can('payments.refund_small')) && r.payment.captureId && r.payment.status === 'paid';
  const people = (p, label, kind) => (p ? `<div class="person" data-act="${kind}" data-id="${esc(p.id)}" style="cursor:pointer">${avatar(p.photoUrl, p.name)}<div><b>${esc(p.name)}</b><div class="muted small">${esc(label)} · ${p.rating ? `★ ${p.rating}` : 'no ratings yet'}${p.phone ? ` · ${esc(p.phone)}` : ''}</div></div></div>` : '');
  return {
    title: `Ride …${esc(r.id.slice(-8))} ${rideChip(r)}`,
    html: `
      ${r.flags.length ? `<div class="notice warn">${flagChips(r.flags)} ${r.flags.includes('gps_lost') ? 'The driver’s phone has stopped sending GPS. Riders see the last known position.' : ''} ${r.flags.includes('driver_unreachable') ? 'The driver app hasn’t connected recently. Consider reassigning.' : ''}</div>` : ''}
      ${r.payment.status === 'failed' ? `<div class="notice bad">Payment failed: ${esc(r.payment.failureReason)} — ${money(r.payment.dueCents, r.currency)} owed by the rider.</div>` : ''}
      ${acts.length ? `<div class="actions">${acts.join('')}</div>` : ''}
      <div class="grid two section">${people(r.rider, 'Rider', 'openRider')}${people(r.driver, r.vehicle ? `${r.vehicle.color} ${r.vehicle.make} ${r.vehicle.model} · ${r.vehicle.plate}` : 'Driver', 'openDriver')}</div>
      <h3>Trip</h3>
      <dl class="kv">
        <dt>Pickup</dt><dd>${place(r.pickup)}<div class="muted small">${esc(r.pickup.address)}</div></dd>
        <dt>Drop-off</dt><dd>${place(r.dropoff)}<div class="muted small">${esc(r.dropoff.address)}</div></dd>
        <dt>Option</dt><dd>${esc(r.option)}</dd>
        <dt>Route</dt><dd>${km(r.route.distanceM)} · ${mins(r.route.durationS)} quoted (${esc(r.route.source)})${r.trackedDistanceM ? ` · ${km(r.trackedDistanceM)} driven` : ''}</dd>
        <dt>Quoted fare</dt><dd>${money(r.quotedFareCents, r.currency)}</dd>
        ${r.finalFare ? `<dt>Final fare</dt><dd>${money(r.finalFare.totalCents, r.currency)}${r.finalFare.repriced ? ' (re-priced: route much longer than quoted)' : ''}</dd>` : ''}
        ${r.earnings ? `<dt>Driver earns</dt><dd>${money(r.earnings.driverCents, r.currency)} · platform ${money(r.earnings.platformCents, r.currency)}${r.earnings.taxCents ? ` · tax ${money(r.earnings.taxCents, r.currency)}` : ''}</dd>` : ''}
        <dt>Pickup PIN</dt><dd>${r.pinVerifiedAt ? `Verified ${when(r.pinVerifiedAt)}` : `Not verified${r.pinAttempts ? ` · ${r.pinAttempts} wrong attempts` : ''}`}</dd>
        ${r.cancel ? `<dt>Canceled</dt><dd>By ${esc(r.cancel.by)}${r.cancel.reason ? ` — ${esc(r.cancel.reason)}` : ''} · fee ${money(r.cancel.feeCents, r.currency)}</dd>` : ''}
        ${r.note ? `<dt>Rider note</dt><dd>${esc(r.note)}</dd>` : ''}
        <dt>Ratings</dt><dd>${r.ratings.byRider ? `Rider gave ${'★'.repeat(r.ratings.byRider.stars)}${r.ratings.byRider.comment ? ` “${esc(r.ratings.byRider.comment)}”` : ''}` : 'Rider: —'}<br>${r.ratings.byDriver ? `Driver gave ${'★'.repeat(r.ratings.byDriver.stars)}` : 'Driver: —'}</dd>
        <dt>Share link</dt><dd><a href="${esc(r.shareUrl)}" target="_blank" rel="noopener">Open live trip page</a></dd>
      </dl>
      <h3>Timeline</h3>
      <ul class="timeline">${r.timeline.map((t) => `<li><b>${esc(t.label)}</b> <span class="muted small">${when(t.at)}${t.note ? ` · ${esc(t.note)}` : ''}</span></li>`).join('')}</ul>
      ${r.offers.length ? `<h3>Driver requests</h3>${table([
        { label: 'Driver', html: (o) => esc(o.driverName) },
        { label: 'Sent', html: (o) => when(o.sentAt) },
        { label: 'Away', html: (o) => km(o.pickupDistanceM) },
        { label: 'Response', html: (o) => statusChip(o.status) },
      ], r.offers)}` : ''}
      <h3>Payments</h3>
      ${table([
        { label: 'When', html: (t) => when(t.createdAt) },
        { label: 'Type', html: (t) => esc(t.type) },
        { label: 'Card', html: (t) => esc(t.method || '—') },
        { label: 'Status', html: (t) => `${statusChip(t.status)}${t.failureReason ? `<div class="small muted">${esc(t.failureReason)}</div>` : ''}` },
        { label: 'Amount', num: true, html: (t) => money(t.amountCents, t.currency) },
      ], r.transactions, { empty: 'No payment activity.' })}
      ${canRefund ? `<form data-form="refund" data-id="${r.id}" class="card section"><b>Issue a refund</b>
        <div class="form-row"><label>Amount ($)<input name="amount" type="number" step="0.01" min="0.01" required></label><label>Reason<input name="reason" required placeholder="Shown in the audit log"></label></div>
        ${!can('payments.refund') ? '<p class="small muted">Your role can refund up to $25.00.</p>' : ''}<button class="btn primary small">Refund to card</button></form>` : ''}
      ${r.receipt ? `<h3>Receipt</h3>${receiptHtml(r.receipt)}` : ''}
      ${r.messages.length ? `<h3>Rider ↔ driver messages</h3><div class="chat">${r.messages.map((m) => `<div class="bubble ${m.from === 'driver' ? 'right' : ''}"><div class="who">${esc(m.from)} · ${when(m.at)}</div>${esc(m.text)}</div>`).join('')}</div>` : ''}
      ${r.supportCases.length ? `<h3>Support cases</h3>${r.supportCases.map((c) => `<div class="ride-item" data-act="openCase" data-id="${c.id}">${esc(c.subject)} ${statusChip(c.status)} ${c.priority === 'urgent' ? statusChip('urgent') : ''}</div>`).join('')}` : ''}`,
  };
};

actions.intervene = async ({ id, action }) => {
  try { await api('POST', `/api/admin/rides/${id}/intervene`, { action }); toast('Done.'); renderDrawer(); }
  catch (e) { toast(e.message, true); }
};

actions.interveneReason = async ({ id, action }) => {
  const labels = { cancel: 'Why is this ride being canceled? (shown to the rider)', reassign: 'Why reassign? (recorded in the audit log)', complete: 'Why are you completing this trip for the driver?' };
  const reason = prompt(labels[action]);
  if (reason === null) return;
  let waiveFee = false;
  if (action === 'cancel') waiveFee = confirm('Waive any cancellation fee for the rider?\n\nOK = waive the fee, Cancel = apply the normal policy');
  try { await api('POST', `/api/admin/rides/${id}/intervene`, { action, reason, waiveFee }); toast('Done.'); renderDrawer(); }
  catch (e) { toast(e.message, true); }
};

forms.assign = async (f, el) => {
  try { await api('POST', `/api/admin/rides/${el.dataset.id}/intervene`, { action: 'assign', driverId: f.driverId }); toast('Request sent to the driver.'); renderDrawer(); }
  catch (e) { toast(e.message, true); }
};

forms.refund = async (f, el) => {
  const amountCents = Math.round(Number(f.amount) * 100);
  if (!confirm(`Refund ${money(amountCents)} to the rider’s card?`)) return;
  try { await api('POST', `/api/admin/rides/${el.dataset.id}/refund`, { amountCents, reason: f.reason }); toast('Refund issued.'); renderDrawer(); }
  catch (e) { toast(e.message, true); }
};

// ---- Customers ----------------------------------------------------------

async function renderRiders(el) {
  const f = filters();
  const { riders } = await api('GET', `/api/admin/riders?${qs({ q: f.q, status: f.status })}`);
  el.innerHTML = toolbar({ search: 'Search name, email, phone', tabKey: 'status', tabs: [['', 'All'], ['active', 'Active'], ['suspended', 'Suspended'], ['deactivated', 'Deactivated']], buttons: can('riders.manage') ? '<button class="btn primary" data-act="newRecord" data-kind="rider">Add customer</button>' : '' })
    + table([
      { label: 'Customer', html: (u) => `<div class="person">${avatar(u.photoUrl, u.name)}<div><b>${esc(u.name)}</b><div class="muted small">${esc(u.email || '')}</div></div></div>` },
      { label: 'Phone', html: (u) => esc(u.phone || '—') },
      { label: 'Rides', num: true, html: (u) => u.rideCount },
      { label: 'Rating', num: true, html: (u) => (u.rating ? `★ ${u.rating}` : '—') },
      { label: 'Status', html: (u) => statusChip(u.status) },
      { label: 'Joined', html: (u) => when(u.createdAt) },
    ], riders, { onRow: (u) => `data-act="openRider" data-id="${esc(u.id)}"`, empty: 'No customers match.' });
}

DRAWERS.rider = async (id) => {
  if (!id) {
    return { title: 'Add customer', html: `<form data-form="createRider"><label>Full name<input name="name" required></label><label>Email<input name="email" type="email" required></label><label>Phone<input name="phone"></label><button class="btn primary">Create account</button><p class="small muted">A temporary password is shown once. Share it securely.</p></form>` };
  }
  const { rider: u } = await api('GET', `/api/admin/riders/${id}`);
  const manage = can('riders.manage') && u.status !== 'deleted';
  return {
    title: esc(u.name),
    html: `
      <div class="person">${avatar(u.photoUrl, u.name)}<div><b>${esc(u.name)}</b> ${statusChip(u.status)}<div class="muted small">${esc(u.email || '')} · ${esc(u.phone || '')}</div><div class="small">${u.rating ? `★ ${u.rating} from ${u.ratingCount} drivers` : 'No ratings yet'} · ${u.rideCount} rides</div></div></div>
      ${u.outstandingCents ? `<div class="notice bad section">Outstanding balance ${money(u.outstandingCents)} (failed payment).</div>` : ''}
      ${manage ? `<form data-form="editRider" data-id="${u.id}" class="section"><div class="form-row three"><label>Name<input name="name" value="${esc(u.name)}"></label><label>Email<input name="email" value="${esc(u.email)}"></label><label>Phone<input name="phone" value="${esc(u.phone || '')}"></label></div><button class="btn small">Save changes</button></form>
      <div class="actions">${u.status === 'active' ? `<button class="btn" data-act="userStatus" data-kind="riders" data-id="${u.id}" data-status="suspended">Suspend</button><button class="btn" data-act="userStatus" data-kind="riders" data-id="${u.id}" data-status="deactivated">Deactivate</button>` : `<button class="btn" data-act="userStatus" data-kind="riders" data-id="${u.id}" data-status="active">Reactivate</button>`}
      ${can('records.delete') ? `<button class="btn danger" data-act="deleteRecord" data-kind="riders" data-id="${u.id}">Delete account…</button>` : ''}</div>` : ''}
      <h3>Payment methods</h3>${u.paymentMethods.length ? u.paymentMethods.map((m) => `<div>${esc(m.label)}${m.expMonth ? ` · exp ${m.expMonth}/${m.expYear}` : ''}${m.isDefault ? ' · default' : ''}</div>`).join('') : '<p class="muted">None saved.</p>'}
      <h3>Rides</h3>${table([
        { label: 'When', html: (r) => when(r.createdAt) },
        { label: 'Route', html: (r) => `${place(r.pickup)} → ${place(r.dropoff)}` },
        { label: 'Status', html: (r) => rideChip(r) },
        { label: 'Fare', num: true, html: (r) => money(r.fareCents, r.currency) },
      ], u.rides, { onRow: (r) => `data-act="openRide" data-id="${r.id}"`, empty: 'No rides yet.' })}
      ${u.supportCases.length ? `<h3>Support</h3>${u.supportCases.map((c) => `<div class="ride-item" data-act="openCase" data-id="${c.id}">${esc(c.subject)} ${statusChip(c.status)}</div>`).join('')}` : ''}`,
  };
};

forms.createRider = async (f) => {
  try {
    const r = await api('POST', '/api/admin/riders', f);
    alert(`Account created.\n\nTemporary password: ${r.temporaryPassword}\n\nShare it securely; it won't be shown again.`);
    openDrawer('rider', r.rider.id);
    renderPage();
  } catch (e) { toast(e.message, true); }
};

forms.editRider = async (f, el) => {
  try { await api('PATCH', `/api/admin/riders/${el.dataset.id}`, f); toast('Saved.'); renderDrawer(); renderPage(); }
  catch (e) { toast(e.message, true); }
};

actions.userStatus = async ({ kind, id, status }) => {
  let reason = '';
  if (status !== 'active') {
    reason = prompt(`Reason for ${status === 'suspended' ? 'suspending' : 'deactivating'} this account (recorded in the audit log):`);
    if (!reason) return;
  }
  try { await api('POST', `/api/admin/${kind}/${id}/status`, { status, reason }); toast('Status updated.'); renderDrawer(); renderPage(); }
  catch (e) { toast(e.message, true); }
};

actions.deleteRecord = async ({ kind, id }) => {
  const reason = prompt('Reason for deleting (recorded in the audit log).\n\nPeople with trips are anonymized: their trip and payment records are kept as required.');
  if (!reason) return;
  try {
    const r = await api('DELETE', `/api/admin/${kind}/${id}`, { reason });
    toast(r.result === 'anonymized' ? 'Personal data removed. Trip and payment records kept.' : 'Deleted.');
    actions.closeDrawer();
    renderPage();
  } catch (e) { toast(e.message, true); }
};

// ---- Drivers ------------------------------------------------------------

const DRIVER_STATE = { available: ['good', 'Available'], offered: ['warn', 'Request offered'], on_trip: ['info', 'On trip'], offline: ['', 'Offline'] };

async function renderDrivers(el) {
  const f = filters();
  const { drivers } = await api('GET', `/api/admin/drivers?${qs({ q: f.q, status: f.status })}`);
  el.innerHTML = toolbar({ search: 'Search name, email, plate', tabKey: 'status', tabs: [['', 'All'], ['pending_review', 'Applications'], ['approved', 'Approved'], ['online', 'Online'], ['alerts', 'Document alerts'], ['suspended', 'Suspended']], buttons: can('drivers.manage') ? '<button class="btn primary" data-act="newRecord" data-kind="driver">Add driver</button>' : '' })
    + table([
      { label: 'Driver', html: (d) => `<div class="person">${avatar(d.photoUrl, d.name)}<div><b>${esc(d.name)}</b><div class="muted small">${esc(d.email || '')}</div></div></div>` },
      { label: 'Vehicle', html: (d) => (d.vehicle ? `${esc(d.vehicle.make)} ${esc(d.vehicle.model)}<div class="muted small">${esc(d.vehicle.plate)}</div>` : '—') },
      { label: 'Status', html: (d) => `${statusChip(d.driverStatus)} ${d.pendingDocs ? `<span class="chip warn">${d.pendingDocs} docs to review</span>` : ''} ${d.expired ? statusChip('expired') : d.expiringSoon ? '<span class="chip warn">expiring soon</span>' : ''}` },
      { label: 'Now', html: (d) => `<span class="chip ${DRIVER_STATE[d.state][0]}">${DRIVER_STATE[d.state][1]}</span>` },
      { label: 'Trips', num: true, html: (d) => d.tripCount },
      { label: 'Rating', num: true, html: (d) => (d.rating ? `★ ${d.rating}` : '—') },
    ], drivers, { onRow: (d) => `data-act="openDriver" data-id="${esc(d.id)}"`, empty: 'No drivers match.' });
}

DRAWERS.driver = async (id) => {
  if (!id) {
    return { title: 'Add driver', html: `<form data-form="createDriver"><label>Full name<input name="name" required></label><label>Email<input name="email" type="email" required></label><label>Phone<input name="phone"></label><button class="btn primary">Create driver account</button><p class="small muted">The driver signs in to Vela Driver with the temporary password and uploads their documents. They can’t go online until approved.</p></form>` };
  }
  const { driver: d } = await api('GET', `/api/admin/drivers/${id}`);
  const review = can('drivers.review') && d.status !== 'deleted';
  const btn = (action, label, cls = '') => `<button class="btn ${cls}" data-act="driverStatus" data-id="${d.id}" data-action="${action}">${label}</button>`;
  const statusActions = [];
  if (review) {
    if (['pending_review', 'applying', 'rejected'].includes(d.driverStatus)) statusActions.push(btn('approve', 'Approve driver', 'primary'), btn('reject', 'Reject application…', 'danger'));
    if (d.driverStatus === 'approved') statusActions.push(btn('suspend', 'Suspend…'), btn('deactivate', 'Deactivate…', 'danger'));
    if (['suspended', 'deactivated'].includes(d.driverStatus)) statusActions.push(btn('reinstate', 'Reinstate', 'primary'));
  }
  if (can('records.delete') && d.status !== 'deleted') statusActions.push(`<button class="btn danger" data-act="deleteRecord" data-kind="drivers" data-id="${d.id}">Delete account…</button>`);
  const today = new Date().toISOString().slice(0, 10);
  return {
    title: esc(d.name),
    html: `
      <div class="person">${avatar(d.photoUrl, d.name)}<div><b>${esc(d.name)}</b> ${statusChip(d.driverStatus)} <span class="chip ${DRIVER_STATE[d.state][0]}">${DRIVER_STATE[d.state][1]}</span><div class="muted small">${esc(d.email || '')} · ${esc(d.phone || '')}</div><div class="small">${d.rating ? `★ ${d.rating}` : 'No ratings yet'} · ${d.tripCount} trips · ${d.cancelCount} driver cancellations</div></div></div>
      ${d.reviewNote ? `<div class="notice warn section">${esc(d.reviewNote)}</div>` : ''}
      ${d.driverStatus === 'approved' && d.blockers.length ? `<div class="notice bad section">Can’t go online: ${esc(d.blockers.join(' '))}</div>` : ''}
      ${statusActions.length ? `<div class="actions">${statusActions.join('')}</div>` : ''}
      <h3>Documents</h3>
      <div class="docs">${d.documents.length ? d.documents.map((doc) => `<div class="doc"><img data-doc="${esc(doc.fileKey)}" alt="${esc(doc.label)}"><div class="meta"><b>${esc(doc.label)}</b><div>${statusChip(doc.status)} ${doc.expiresOn ? `<span class="small ${doc.expiresOn < today ? '' : 'muted'}">${doc.expiresOn < today ? '<span class="chip bad">expired</span>' : 'exp'} ${esc(doc.expiresOn)}</span>` : ''}</div>${doc.note ? `<div class="small muted">${esc(doc.note)}</div>` : ''}
        ${review && doc.status !== 'approved' ? `<div class="actions"><button class="btn small primary" data-act="reviewDoc" data-id="${d.id}" data-doc="${doc.id}" data-decision="approved">Approve</button><button class="btn small danger" data-act="reviewDoc" data-id="${d.id}" data-doc="${doc.id}" data-decision="rejected">Reject…</button></div>` : ''}
        ${review && doc.status === 'approved' ? `<div class="actions"><button class="btn small danger" data-act="reviewDoc" data-id="${d.id}" data-doc="${doc.id}" data-decision="rejected">Revoke…</button></div>` : ''}</div></div>`).join('') : '<p class="muted">No documents uploaded yet.</p>'}</div>
      <h3>License & insurance</h3>
      <dl class="kv">
        <dt>License</dt><dd>${d.license ? `${esc(d.license.number)} · ${esc(d.license.region || '')} · expires ${esc(d.license.expiresOn)}` : '—'}</dd>
        <dt>Insurance</dt><dd>${d.insurance ? `${esc(d.insurance.provider)} · ${esc(d.insurance.policyNumber)} · expires ${esc(d.insurance.expiresOn)}` : '—'}</dd>
      </dl>
      <h3>Vehicle</h3>
      ${d.vehicle ? `<div class="ride-item" data-act="openVehicle" data-id="${d.vehicle.id}"><b>${esc(d.vehicle.year)} ${esc(d.vehicle.color)} ${esc(d.vehicle.make)} ${esc(d.vehicle.model)}</b> · ${esc(d.vehicle.plate)} · ${d.vehicle.seats} seats ${statusChip(d.vehicle.status)}</div>` : '<p class="muted">No vehicle yet.</p>'}
      <h3>Money</h3><dl class="kv"><dt>Unpaid earnings</dt><dd>${money(d.unpaidCents)}</dd><dt>Payouts</dt><dd>${d.payouts.length ? d.payouts.map((p) => `${money(p.amountCents)} ${statusChip(p.status)} ${when(p.createdAt)}`).join('<br>') : '—'}</dd></dl>
      <h3>Recent rides</h3>${table([
        { label: 'When', html: (r) => when(r.createdAt) },
        { label: 'Route', html: (r) => `${place(r.pickup)} → ${place(r.dropoff)}` },
        { label: 'Status', html: (r) => rideChip(r) },
      ], d.recentRides, { onRow: (r) => `data-act="openRide" data-id="${r.id}"`, empty: 'No rides yet.' })}`,
    after: loadDocImages,
  };
};

/** Document images need the staff session, so fetch them as blobs. */
async function loadDocImages() {
  for (const img of document.querySelectorAll('img[data-doc]')) {
    try {
      const res = await api('GET', `/api/admin/files/${img.dataset.doc}`, null, { raw: true });
      if (res.ok) img.src = URL.createObjectURL(await res.blob());
      img.onclick = () => window.open(img.src, '_blank');
    } catch {}
  }
}

actions.reviewDoc = async ({ id, doc, decision }) => {
  let note = '';
  if (decision === 'rejected') { note = prompt('What does the driver need to fix? (sent to the driver)'); if (!note) return; }
  try { await api('POST', `/api/admin/drivers/${id}/documents/${doc}`, { decision, note }); toast(decision === 'approved' ? 'Document approved.' : 'Document rejected; the driver was notified.'); renderDrawer(); }
  catch (e) { toast(e.message, true); }
};

actions.driverStatus = async ({ id, action }) => {
  let note = '';
  if (['reject', 'suspend', 'deactivate'].includes(action)) { note = prompt('Reason (sent to the driver and recorded in the audit log):'); if (!note) return; }
  try { await api('POST', `/api/admin/drivers/${id}/status`, { action, note }); toast('Driver updated.'); renderDrawer(); renderPage(); }
  catch (e) { toast(e.message, true); }
};

forms.createDriver = async (f) => {
  try {
    const r = await api('POST', '/api/admin/drivers', f);
    alert(`Driver account created.\n\nTemporary password: ${r.temporaryPassword}\n\nShare it securely; it won't be shown again.`);
    openDrawer('driver', r.driver.id);
    renderPage();
  } catch (e) { toast(e.message, true); }
};

// ---- Vehicles -----------------------------------------------------------

let optionCache = null;
async function rideOptions() {
  if (!optionCache && can('pricing.view')) optionCache = (await api('GET', '/api/admin/ride-options')).options;
  return optionCache || [];
}

async function renderVehicles(el) {
  const f = filters();
  const { vehicles } = await api('GET', `/api/admin/vehicles?${qs({ q: f.q, status: f.status })}`);
  el.innerHTML = toolbar({ search: 'Search plate, make, driver', tabKey: 'status', tabs: [['', 'All'], ['pending', 'Pending'], ['approved', 'Approved'], ['suspended', 'Suspended'], ['deactivated', 'Deactivated']], buttons: can('vehicles.manage') ? '<button class="btn primary" data-act="newRecord" data-kind="vehicle">Add vehicle</button>' : '' })
    + table([
      { label: 'Vehicle', html: (v) => `<b>${esc(v.year)} ${esc(v.make)} ${esc(v.model)}</b><div class="muted small">${esc(v.color)} · ${v.seats} seats</div>` },
      { label: 'Plate', html: (v) => `<span class="mono">${esc(v.plate)}</span>` },
      { label: 'Driver', html: (v) => esc(v.driverName) },
      { label: 'Ride options', html: (v) => esc(v.rideOptionIds.join(', ').replace(/opt_/g, '') || '—') },
      { label: 'Trips', num: true, html: (v) => v.tripCount },
      { label: 'Status', html: (v) => statusChip(v.status) },
    ], vehicles, { onRow: (v) => `data-act="openVehicle" data-id="${esc(v.id)}"` });
}

DRAWERS.vehicle = async (id) => {
  const options = await rideOptions();
  const manage = can('vehicles.manage');
  let v = { make: '', model: '', year: '', color: '', plate: '', seats: 4, rideOptionIds: [] };
  let drivers = [];
  if (id) v = (await api('GET', '/api/admin/vehicles')).vehicles.find((x) => x.id === id);
  else drivers = (await api('GET', '/api/admin/drivers')).drivers;
  const fields = `
    ${!id ? `<label>Driver<select name="driverId" required>${drivers.map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join('')}</select></label>` : `<p>Driver: <a href="#" data-act="openDriver" data-id="${esc(v.driverId)}">${esc(v.driverName)}</a> ${statusChip(v.status)}</p>`}
    <div class="form-row three"><label>Make<input name="make" value="${esc(v.make)}" required></label><label>Model<input name="model" value="${esc(v.model)}" required></label><label>Year<input name="year" type="number" value="${esc(v.year)}" required></label></div>
    <div class="form-row three"><label>Color<input name="color" value="${esc(v.color)}"></label><label>Plate<input name="plate" value="${esc(v.plate)}" required></label><label>Seats<input name="seats" type="number" min="4" max="8" value="${esc(v.seats)}"></label></div>
    ${options.length ? `<label>Ride options this vehicle can serve</label>${options.map((o) => `<label class="check"><input type="checkbox" name="opt:${o.id}" ${v.rideOptionIds.includes(o.id) ? 'checked' : ''}> ${esc(o.name)}</label>`).join('')}` : ''}`;
  return {
    title: id ? `${esc(v.make)} ${esc(v.model)} · ${esc(v.plate)}` : 'Add vehicle',
    html: manage ? `<form data-form="saveVehicle" data-id="${id || ''}">${fields}<button class="btn primary">${id ? 'Save' : 'Add vehicle'}</button></form>
      ${id ? `<div class="actions">${v.status !== 'approved' ? `<button class="btn" data-act="vehicleStatus" data-id="${id}" data-status="approved">Approve</button>` : `<button class="btn" data-act="vehicleStatus" data-id="${id}" data-status="suspended">Suspend…</button>`}
      ${v.status !== 'deactivated' ? `<button class="btn" data-act="vehicleStatus" data-id="${id}" data-status="deactivated">Deactivate…</button>` : ''}
      ${can('records.delete') ? `<button class="btn danger" data-act="deleteVehicle" data-id="${id}">Delete…</button>` : ''}</div><p class="small muted">Vehicles with trip records can be deactivated but not deleted.</p>` : ''}` : `<dl class="kv"><dt>Vehicle</dt><dd>${esc(v.year)} ${esc(v.color)} ${esc(v.make)} ${esc(v.model)}</dd><dt>Plate</dt><dd>${esc(v.plate)}</dd><dt>Status</dt><dd>${statusChip(v.status)}</dd></dl>`,
  };
};

forms.saveVehicle = async (f, el) => {
  const rideOptionIds = Object.keys(f).filter((k) => k.startsWith('opt:')).map((k) => k.slice(4));
  const body = { make: f.make, model: f.model, year: f.year, color: f.color, plate: f.plate, seats: f.seats, rideOptionIds, driverId: f.driverId };
  try {
    const id = el.dataset.id;
    const r = id ? await api('PATCH', `/api/admin/vehicles/${id}`, body) : await api('POST', '/api/admin/vehicles', body);
    toast('Saved.');
    openDrawer('vehicle', r.vehicle.id);
    renderPage();
  } catch (e) { toast(e.message, true); }
};

actions.vehicleStatus = async ({ id, status }) => {
  let reason = '';
  if (status !== 'approved') { reason = prompt('Reason (recorded in the audit log):'); if (!reason) return; }
  try { await api('POST', `/api/admin/vehicles/${id}/status`, { status, reason }); toast('Vehicle updated.'); renderDrawer(); renderPage(); }
  catch (e) { toast(e.message, true); }
};

actions.deleteVehicle = async ({ id }) => {
  const reason = prompt('Reason for deleting this vehicle:');
  if (!reason) return;
  try { await api('DELETE', `/api/admin/vehicles/${id}`, { reason }); toast('Vehicle deleted.'); actions.closeDrawer(); renderPage(); }
  catch (e) { toast(e.message, true); }
};

// ---- Service areas ------------------------------------------------------

async function renderAreas(el) {
  const { areas } = await api('GET', '/api/admin/areas');
  el.innerHTML = toolbar({ buttons: can('areas.manage') ? '<button class="btn primary" data-act="newRecord" data-kind="area">Add service area</button>' : '' })
    + `<div class="grid two"><div>${table([
      { label: 'Area', html: (a) => `<b>${esc(a.name)}</b><div class="muted small">${a.center.lat.toFixed(4)}, ${a.center.lng.toFixed(4)}</div>` },
      { label: 'Radius', num: true, html: (a) => `${a.radiusKm} km` },
      { label: 'Busy-time pricing', num: true, html: (a) => `×${a.surgeMultiplier}` },
      { label: 'Tax', num: true, html: (a) => (a.taxPct ? `${esc(a.taxName || 'Tax')} ${a.taxPct}%` : '—') },
      { label: 'Currency', html: (a) => esc(a.currency) },
      { label: 'Status', html: (a) => (a.active ? statusChip('active') : statusChip('deactivated')) },
    ], areas, { onRow: (a) => `data-act="openArea" data-id="${esc(a.id)}"` })}</div><div id="area-map" class="map short"></div></div>`;
  const map = L.map('area-map').setView([37.7749, -122.4194], 9);
  L.tileLayer(VELA_TILES.url, VELA_TILES.options).addTo(map);
  const b = [];
  for (const a of areas) {
    const c = L.circle([a.center.lat, a.center.lng], { radius: a.radiusKm * 1000, color: a.active ? '#2a78d6' : '#999', weight: 2, fillOpacity: 0.06 }).bindTooltip(a.name).addTo(map);
    b.push(c.getBounds());
  }
  if (b.length) map.fitBounds(b.reduce((acc, x) => acc.extend(x)));
}

DRAWERS.area = async (id) => {
  const options = await rideOptions();
  let a = { name: '', center: { lat: 37.7749, lng: -122.4194 }, radiusKm: 25, surgeMultiplier: 1, taxPct: 0, taxName: 'Tax', currency: 'USD', active: true, rideOptionIds: null };
  if (id) a = (await api('GET', '/api/admin/areas')).areas.find((x) => x.id === id);
  const manage = can('areas.manage');
  return {
    title: id ? esc(a.name) : 'Add service area',
    html: `<form data-form="saveArea" data-id="${id || ''}">
      <label>Name<input name="name" value="${esc(a.name)}" required ${manage ? '' : 'disabled'}></label>
      <div class="form-row three"><label>Center latitude<input name="lat" type="number" step="0.0001" value="${a.center.lat}" required></label><label>Center longitude<input name="lng" type="number" step="0.0001" value="${a.center.lng}" required></label><label>Radius (km)<input name="radiusKm" type="number" step="1" min="1" max="20040" value="${a.radiusKm}"></label></div>
      <div class="form-row"><label>Busy-time multiplier (1 = normal)<input name="surgeMultiplier" type="number" step="0.1" min="1" max="3" value="${a.surgeMultiplier}"></label><label>Currency<input name="currency" value="${esc(a.currency)}" maxlength="3"></label></div>
      <div class="form-row"><label>Government tax rate (%, 0 = none)<input name="taxPct" type="number" step="0.5" min="0" max="30" value="${a.taxPct || 0}"></label><label>Tax name shown to riders<input name="taxName" value="${esc(a.taxName || 'Tax')}" maxlength="20"></label></div>
      <p class="small muted">Tax is added on the trip fare and service fee, shown as its own line, and kept out of driver earnings and platform revenue.</p>
      <label>Ride options offered here</label>${options.map((o) => `<label class="check"><input type="checkbox" name="opt:${o.id}" ${!a.rideOptionIds || a.rideOptionIds.includes(o.id) ? 'checked' : ''}> ${esc(o.name)}</label>`).join('')}
      <label class="check"><input type="checkbox" name="active" ${a.active ? 'checked' : ''}> Accepting rides</label>
      ${manage ? `<button class="btn primary">${id ? 'Save' : 'Create area'}</button>` : ''}
    </form>${id && can('records.delete') ? '<div class="actions"><button class="btn danger" data-act="deleteSimple" data-url="/api/admin/areas/' + esc(id) + '">Delete…</button></div><p class="small muted">Areas with trip records can only be deactivated.</p>' : ''}`,
  };
};

forms.saveArea = async (f, el) => {
  const ids = Object.keys(f).filter((k) => k.startsWith('opt:')).map((k) => k.slice(4));
  const body = { name: f.name, center: { lat: Number(f.lat), lng: Number(f.lng) }, radiusKm: Number(f.radiusKm), surgeMultiplier: Number(f.surgeMultiplier), taxPct: Number(f.taxPct), taxName: f.taxName, currency: f.currency, active: !!f.active, rideOptionIds: ids };
  try {
    const id = el.dataset.id;
    await (id ? api('PATCH', `/api/admin/areas/${id}`, body) : api('POST', '/api/admin/areas', body));
    toast('Saved.'); actions.closeDrawer(); renderPage();
  } catch (e) { toast(e.message, true); }
};

actions.deleteSimple = async ({ url }) => {
  const reason = prompt('Reason for deleting (recorded in the audit log):');
  if (!reason) return;
  try { await api('DELETE', url, { reason }); toast('Deleted.'); actions.closeDrawer(); renderPage(); }
  catch (e) { toast(e.message, true); }
};

// ---- Pricing ------------------------------------------------------------

async function renderPricing(el) {
  optionCache = null;
  const options = await rideOptions();
  const example = (o) => {
    const subtotal = o.baseFareCents + o.perKmCents * 8 + o.perMinCents * 20;
    return Math.max(subtotal, o.minimumFareCents) + o.bookingFeeCents;
  };
  el.innerHTML = toolbar({ buttons: can('pricing.manage') ? '<button class="btn primary" data-act="newRecord" data-kind="option">Add ride option</button>' : '' })
    + '<div class="notice">Fare = max(minimum, base + per km × distance + per minute × time) × area busy-time multiplier + booking fee. Riders see this upfront price before they request.</div>'
    + table([
      { label: 'Option', html: (o) => `<b>${esc(o.name)}</b><div class="muted small">${esc(o.description)} · ${o.seats} seats</div>` },
      { label: 'Base', num: true, html: (o) => money(o.baseFareCents) },
      { label: 'Per km', num: true, html: (o) => money(o.perKmCents) },
      { label: 'Per min', num: true, html: (o) => money(o.perMinCents) },
      { label: 'Minimum', num: true, html: (o) => money(o.minimumFareCents) },
      { label: 'Service fee', num: true, html: (o) => money(o.bookingFeeCents) },
      { label: 'Cancel fee', num: true, html: (o) => money(o.cancelFeeCents) },
      { label: 'Commission', num: true, html: (o) => `${o.commissionPct}%` },
      { label: '8 km / 20 min', num: true, html: (o) => money(example(o)) },
      { label: 'Status', html: (o) => (o.active ? statusChip('active') : statusChip('deactivated')) },
    ], options, { onRow: (o) => `data-act="openOption" data-id="${esc(o.id)}"` });
}

DRAWERS.option = async (id) => {
  const options = await rideOptions();
  const o = id ? options.find((x) => x.id === id) : { name: '', description: '', icon: 'car.fill', seats: 4, minSeats: 4, minVehicleYear: 2012, baseFareCents: 250, perKmCents: 110, perMinCents: 30, minimumFareCents: 700, bookingFeeCents: 250, cancelFeeCents: 500, commissionPct: 25, active: true, sort: options.length + 1 };
  const manage = can('pricing.manage');
  const dollars = (k, label) => `<label>${label} ($)<input name="${k}" type="number" step="0.01" min="0" value="${(o[k] / 100).toFixed(2)}" ${manage ? '' : 'disabled'}></label>`;
  return {
    title: id ? esc(o.name) : 'Add ride option',
    html: `<form data-form="saveOption" data-id="${id || ''}">
      <div class="form-row"><label>Name<input name="name" value="${esc(o.name)}" required></label><label>Description<input name="description" value="${esc(o.description)}"></label></div>
      <div class="form-row three"><label>Seats shown to riders<input name="seats" type="number" value="${o.seats}"></label><label>Vehicle min. seats<input name="minSeats" type="number" value="${o.minSeats}"></label><label>Vehicle min. year<input name="minVehicleYear" type="number" value="${o.minVehicleYear}"></label></div>
      <div class="form-row three">${dollars('baseFareCents', 'Base fare')}${dollars('perKmCents', 'Per km')}${dollars('perMinCents', 'Per minute')}</div>
      <div class="form-row three">${dollars('minimumFareCents', 'Minimum fare')}${dollars('bookingFeeCents', 'Service fee (to Vela)')}${dollars('cancelFeeCents', 'Cancellation / no-show fee')}</div>
      <div class="form-row three"><label>Commission (%)<input name="commissionPct" type="number" step="0.5" value="${o.commissionPct}"></label><label>App icon (SF Symbol)<input name="icon" value="${esc(o.icon)}"></label><label>Sort order<input name="sort" type="number" value="${o.sort}"></label></div>
      <label class="check"><input type="checkbox" name="active" ${o.active ? 'checked' : ''}> Available to riders</label>
      ${manage ? `<button class="btn primary">${id ? 'Save pricing' : 'Create option'}</button><p class="small muted">Price changes apply to new quotes. Rides already requested keep their upfront price.</p>` : ''}
    </form>${id && can('records.delete') ? `<div class="actions"><button class="btn danger" data-act="deleteSimple" data-url="/api/admin/ride-options/${esc(id)}">Delete…</button></div>` : ''}`,
  };
};

forms.saveOption = async (f, el) => {
  const body = { name: f.name, description: f.description, icon: f.icon, seats: f.seats, minSeats: f.minSeats, minVehicleYear: f.minVehicleYear, commissionPct: f.commissionPct, sort: f.sort, active: !!f.active };
  for (const k of ['baseFareCents', 'perKmCents', 'perMinCents', 'minimumFareCents', 'bookingFeeCents', 'cancelFeeCents']) body[k] = Math.round(Number(f[k]) * 100);
  try {
    const id = el.dataset.id;
    await (id ? api('PATCH', `/api/admin/ride-options/${id}`, body) : api('POST', '/api/admin/ride-options', body));
    optionCache = null;
    toast('Pricing saved.'); actions.closeDrawer(); renderPage();
  } catch (e) { toast(e.message, true); }
};

// ---- Payments -----------------------------------------------------------

async function renderPayments(el) {
  const f = filters();
  const { transactions, provider } = await api('GET', `/api/admin/payments?${qs({ type: f.type, status: f.status, q: f.q })}`);
  el.innerHTML = (provider === 'sandbox' ? '<div class="notice warn">Payments are in <b>sandbox mode</b>: the full authorize → capture → refund flow runs, but no real money moves. See DEPLOY.md to connect a live processor.</div>' : '')
    + toolbar({ search: 'Search ride, customer, card', tabKey: 'type', tabs: [['', 'All'], ['authorization', 'Holds'], ['capture', 'Charges'], ['charge', 'Fees & balances'], ['cash', 'Cash'], ['refund', 'Refunds'], ['void', 'Released']] })
    + table([
      { label: 'When', html: (t) => when(t.createdAt) },
      { label: 'Type', html: (t) => esc(t.type) },
      { label: 'Customer', html: (t) => esc(t.userName) },
      { label: 'Card', html: (t) => esc(t.method || '—') },
      { label: 'Ride', html: (t) => (t.rideId ? `<a href="#" data-act="openRide" data-id="${esc(t.rideId)}" class="mono">…${esc(t.rideId.slice(-8))}</a>` : '—') },
      { label: 'Status', html: (t) => `${statusChip(t.status)}${t.failureReason ? `<div class="small muted">${esc(t.failureReason)}</div>` : ''}${t.reason ? `<div class="small muted">${esc(t.reason)}</div>` : ''}` },
      { label: 'Amount', num: true, html: (t) => `${t.type === 'refund' ? '−' : ''}${money(t.amountCents, t.currency)}` },
      { label: 'Reference', html: (t) => `<span class="mono small">${esc(t.gatewayRef)}</span>` },
    ], transactions, { empty: 'No transactions yet.' });
}

// ---- Payouts ------------------------------------------------------------

async function renderPayouts(el) {
  const { payouts, unpaid } = await api('GET', '/api/admin/payouts');
  const total = unpaid.filter((u) => u.amountCents > 0).reduce((s, u) => s + u.amountCents, 0);
  el.innerHTML = `
    <div class="card"><h2>Ready to pay <span>${can('payouts.manage') && total > 0 ? `<button class="btn primary" data-act="runPayouts">Create payouts (${money(total)})</button>` : ''}</span></h2>
    ${table([
      { label: 'Driver', html: (u) => `<a href="#" data-act="openDriver" data-id="${esc(u.driverId)}">${esc(u.driverName)}</a>` },
      { label: 'Trips', num: true, html: (u) => u.trips },
      { label: 'Balance', num: true, html: (u) => (u.amountCents < 0 ? `<span class="chip warn">driver owes ${money(-u.amountCents)}</span>` : money(u.amountCents)) },
    ], unpaid, { empty: 'All driver earnings have been paid out.' })}
    <p class="small muted">Cash fares a driver collected are subtracted from what Vela owes them. When a driver owes Vela, no payout is created until the balance is positive again.</p></div>
    <div class="card section"><h2>Payout history</h2>
    ${table([
      { label: 'Created', html: (p) => when(p.createdAt) },
      { label: 'Driver', html: (p) => esc(p.driverName) },
      { label: 'Trips', num: true, html: (p) => p.trips },
      { label: 'Amount', num: true, html: (p) => money(p.amountCents) },
      { label: 'Status', html: (p) => `${statusChip(p.status)}${p.failureReason ? `<div class="small muted">${esc(p.failureReason)}</div>` : ''}${p.paidAt ? `<div class="small muted">${when(p.paidAt)}</div>` : ''}` },
      { label: '', html: (p) => (p.status === 'processing' && can('payouts.manage') ? `<button class="btn small" data-act="payoutStatus" data-id="${p.id}" data-status="paid">Mark paid</button> <button class="btn small danger" data-act="payoutStatus" data-id="${p.id}" data-status="failed">Failed…</button>` : '') },
    ], payouts, { empty: 'No payouts yet.' })}</div>`;
}

actions.runPayouts = async () => {
  if (!confirm('Create payouts for all unpaid driver earnings?')) return;
  try { const r = await api('POST', '/api/admin/payouts/run'); toast(`${r.created} payouts created.`); renderPage(); }
  catch (e) { toast(e.message, true); }
};

actions.payoutStatus = async ({ id, status }) => {
  let reason = '';
  if (status === 'failed') { reason = prompt('Why did the payout fail? (sent to the driver)'); if (!reason) return; }
  try { await api('POST', `/api/admin/payouts/${id}/status`, { status, reason }); toast('Payout updated.'); renderPage(); }
  catch (e) { toast(e.message, true); }
};

// ---- Support ------------------------------------------------------------

async function renderSupport(el) {
  const f = { status: 'open', ...filters() };
  const { cases } = await api('GET', `/api/admin/support?${qs({ status: f.status, q: f.q, priority: f.priority })}`);
  el.innerHTML = toolbar({ search: 'Search subject, person, ride', tabKey: 'status', tabs: [['open', 'Open'], ['in_progress', 'In progress'], ['resolved', 'Resolved'], ['', 'All']] })
    + table([
      { label: 'Case', html: (c) => `<b>${esc(c.subject)}</b><div class="muted small">${esc(c.messages[0] ? c.messages[0].text.slice(0, 90) : '')}</div>` },
      { label: 'From', html: (c) => `${esc(c.userName)}<div class="muted small">${esc(c.userRole)}</div>` },
      { label: 'Category', html: (c) => esc(c.category.replace('_', ' ')) },
      { label: 'Priority', html: (c) => (c.priority === 'urgent' ? statusChip('urgent') : '<span class="chip">normal</span>') },
      { label: 'Status', html: (c) => statusChip(c.status) },
      { label: 'Updated', html: (c) => ago(c.updatedAt) },
    ], cases, { onRow: (c) => `data-act="openCase" data-id="${esc(c.id)}"`, empty: 'No cases here.' });
}

DRAWERS.case = async (id) => {
  const { case: c } = await api('GET', `/api/admin/support/${id}`);
  const manage = can('support.manage');
  return {
    title: `${esc(c.subject)} ${c.priority === 'urgent' ? statusChip('urgent') : ''}`,
    html: `
      <dl class="kv"><dt>From</dt><dd>${esc(c.userName)} (${esc(c.userRole)})${c.user && c.user.phone ? ` · ${esc(c.user.phone)}` : ''}</dd>
      <dt>Status</dt><dd>${statusChip(c.status)}${c.assignedTo ? ` · assigned to ${esc(c.assignedTo)}` : ''}</dd>
      ${c.rideId ? `<dt>Ride</dt><dd><a href="#" data-act="openRide" data-id="${esc(c.rideId)}">Open ride …${esc(c.rideId.slice(-8))}</a></dd>` : ''}
      ${c.location ? `<dt>Reported at</dt><dd><a target="_blank" rel="noopener" href="https://www.openstreetmap.org/?mlat=${c.location.lat}&mlon=${c.location.lng}#map=17/${c.location.lat}/${c.location.lng}">${c.location.lat.toFixed(5)}, ${c.location.lng.toFixed(5)}</a></dd>` : ''}</dl>
      ${c.priority === 'urgent' ? '<div class="notice bad section">Safety report. If anyone is in danger, contact local emergency services first, then the reporter.</div>' : ''}
      <h3>Conversation</h3>
      <div class="chat">${c.messages.map((m) => `<div class="bubble ${m.from === 'support' ? 'right' : ''} ${m.internal ? 'internal' : ''}"><div class="who">${m.from === 'support' ? `Support${m.staffName ? ` · ${esc(m.staffName)}` : ''}${m.internal ? ' · internal note' : ''}` : esc(m.from)} · ${when(m.at)}</div>${esc(m.text)}</div>`).join('')}</div>
      ${manage ? `<form data-form="caseReply" data-id="${c.id}" class="section">
        <label>Reply<textarea name="text" rows="3" placeholder="Write to the ${esc(c.userRole)}…"></textarea></label>
        <label class="check"><input type="checkbox" name="internal"> Internal note (not shown to the customer)</label>
        <div class="form-row"><label>Status<select name="status">${['open', 'in_progress', 'resolved'].map((s) => `<option value="${s}" ${s === c.status ? 'selected' : ''}>${s.replace('_', ' ')}</option>`).join('')}</select></label><label class="check" style="margin-top:22px"><input type="checkbox" name="assignToMe" ${c.assignedTo ? '' : 'checked'}> Assign to me</label></div>
        <button class="btn primary">Send / update</button></form>` : ''}`,
  };
};

forms.caseReply = async (f, el) => {
  try {
    await api('POST', `/api/admin/support/${el.dataset.id}`, { text: f.text, internal: !!f.internal, status: f.status, assignToMe: !!f.assignToMe });
    toast('Case updated.'); document.activeElement.blur(); renderDrawer(); renderPage();
  } catch (e) { toast(e.message, true); }
};

// ---- Reports (single-series bar chart + table view) ---------------------

async function renderReports(el) {
  const days = Number(filters().days || 14);
  const r = await api('GET', `/api/admin/reports?days=${days}`);
  const rows = r.rows;
  const sum = (k) => rows.reduce((s, x) => s + x[k], 0);
  const tile = (label, value) => `<div class="card kpi"><div class="label">${label}</div><div class="value">${value}</div></div>`;
  el.innerHTML = `${toolbar({ tabKey: 'days', tabs: [['7', '7 days'], ['14', '14 days'], ['30', '30 days'], ['90', '90 days']], buttons: '<button class="btn" data-act="exportCsv">Export CSV</button>' })}
    <div class="grid kpis">${tile('Completed trips', sum('completed'))}${tile('Gross bookings', money(sum('grossCents')))}${tile('Platform revenue', money(sum('platformCents')))}${tile('Tax collected', money(sum('taxCents')))}${tile('Driver earnings', money(sum('driverCents')))}${tile('Refunds', money(sum('refundsCents')))}${tile('Avg. driver rating', r.ratings.driverAvg ? `★ ${r.ratings.driverAvg}` : '—')}</div>
    <div class="card section"><h2>Completed trips per day</h2><div class="viz-root" id="chart"></div></div>
    <div class="section">${table([
      { label: 'Date', html: (x) => esc(x.date) },
      { label: 'Requested', num: true, html: (x) => x.requested },
      { label: 'Completed', num: true, html: (x) => x.completed },
      { label: 'Canceled', num: true, html: (x) => x.canceled },
      { label: 'No drivers', num: true, html: (x) => x.noDrivers },
      { label: 'Gross', num: true, html: (x) => money(x.grossCents) },
      { label: 'Platform', num: true, html: (x) => money(x.platformCents) },
      { label: 'Tax', num: true, html: (x) => money(x.taxCents || 0) },
      { label: 'Drivers', num: true, html: (x) => money(x.driverCents) },
      { label: 'Refunds', num: true, html: (x) => money(x.refundsCents) },
      { label: 'Unpaid', num: true, html: (x) => money(x.failedPaymentsCents) },
    ], [...rows].reverse())}</div>`;
  drawBars($('#chart'), rows.map((x) => ({ label: x.date.slice(5), value: x.completed, tip: `${x.date}: ${x.completed} completed · ${money(x.grossCents)}` })));
}

/** Thin bars, rounded data end, 2px gaps, recessive grid, hover tooltip. */
function drawBars(root, data) {
  const W = 900, H = 240, pad = { l: 36, r: 8, t: 12, b: 26 };
  const max = Math.max(1, ...data.map((d) => d.value));
  const step = Math.max(1, Math.ceil(max / 4));
  const top = step * 4;
  const iw = W - pad.l - pad.r, ih = H - pad.t - pad.b;
  const bw = Math.max(4, Math.min(28, iw / data.length - 2));
  const x = (i) => pad.l + (i + 0.5) * (iw / data.length);
  const y = (v) => pad.t + ih - (v / top) * ih;
  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Completed trips per day">`;
  for (let v = 0; v <= top; v += step) svg += `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y(v)}" y2="${y(v)}" stroke="var(--grid)"/><text x="${pad.l - 6}" y="${y(v) + 4}" text-anchor="end" font-size="11" fill="var(--text-secondary)">${v}</text>`;
  const every = Math.ceil(data.length / 14);
  data.forEach((d, i) => {
    const h = Math.max(0, y(0) - y(d.value));
    const r = Math.min(4, bw / 2, h);
    const x0 = x(i) - bw / 2, y0 = y(d.value);
    if (h > 0) svg += `<path d="M${x0},${y(0)} V${y0 + r} Q${x0},${y0} ${x0 + r},${y0} H${x0 + bw - r} Q${x0 + bw},${y0} ${x0 + bw},${y0 + r} V${y(0)} Z" fill="var(--series-1)"/>`;
    svg += `<rect x="${x(i) - iw / data.length / 2}" y="${pad.t}" width="${iw / data.length}" height="${ih}" fill="transparent" data-tip="${esc(d.tip)}"/>`;
    if (i % every === 0) svg += `<text x="${x(i)}" y="${H - 8}" text-anchor="middle" font-size="11" fill="var(--text-secondary)">${esc(d.label)}</text>`;
  });
  root.innerHTML = `${svg}</svg><div class="tip hidden"></div>`;
  const tip = root.querySelector('.tip');
  root.querySelector('svg').addEventListener('mousemove', (e) => {
    const t = e.target.dataset && e.target.dataset.tip;
    if (!t) { tip.classList.add('hidden'); return; }
    const box = root.getBoundingClientRect();
    tip.textContent = t;
    tip.style.left = `${e.clientX - box.left}px`;
    tip.style.top = `${e.clientY - box.top}px`;
    tip.classList.remove('hidden');
  });
  root.querySelector('svg').addEventListener('mouseleave', () => tip.classList.add('hidden'));
}

actions.exportCsv = async () => {
  const days = Number(filters().days || 14);
  const res = await api('GET', `/api/admin/reports?days=${days}&format=csv`, null, { raw: true });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(await res.blob());
  a.download = `vela-report-${days}d.csv`;
  a.click();
};

// ---- Audit + staff ------------------------------------------------------

async function renderAudit(el) {
  const { entries } = await api('GET', `/api/admin/audit?${qs({ q: filters().q })}`);
  el.innerHTML = toolbar({ search: 'Search action, staff, record' }) + table([
    { label: 'When', html: (e) => when(e.at) },
    { label: 'Staff', html: (e) => `${esc(e.adminEmail)}<div class="muted small">${esc(e.adminRole)}</div>` },
    { label: 'Action', html: (e) => `<span class="mono">${esc(e.action)}</span>` },
    { label: 'Record', html: (e) => `<span class="mono small">${esc(e.targetType || '')} ${esc(e.targetId || '')}</span>` },
    { label: 'Details', html: (e) => `<span class="small muted">${esc(JSON.stringify(e.details)).slice(0, 220)}</span>` },
    { label: 'IP', html: (e) => `<span class="mono small">${esc(e.ip)}</span>` },
  ], entries, { empty: 'No audit entries.' });
}

async function renderStaff(el) {
  const [{ staff, roles }, { settings }] = await Promise.all([api('GET', '/api/admin/staff'), api('GET', '/api/admin/settings')]);
  state.roles = roles;
  el.innerHTML = `<div class="card" style="margin-bottom:16px"><h2>Security</h2>
      <label class="check"><input type="checkbox" data-act="toggleMfa" ${settings.requireMfa ? 'checked' : ''}> Require a 6-digit code from an authenticator app when staff sign in</label>
      ${settings.requireMfa ? '' : '<p class="small" style="color:var(--warn)">Off: anyone with a staff password can sign in. Turn this on before launch.</p>'}</div>`
    + (can('backups.manage') ? await backupCard() : '')
    + toolbar({ buttons: '<button class="btn primary" data-act="newRecord" data-kind="staff">Add staff member</button>' })
    + table([
      { label: 'Name', html: (s) => `<b>${esc(s.name)}</b><div class="muted small">${esc(s.email)}</div>` },
      { label: 'Role', html: (s) => esc(s.roleLabel) },
      { label: 'MFA', html: (s) => (s.mfaEnabled ? statusChip('active') : '<span class="chip warn">set up at first sign-in</span>') },
      { label: 'Status', html: (s) => statusChip(s.status) },
      { label: 'Last sign-in', html: (s) => when(s.lastLoginAt) },
    ], staff, { onRow: (s) => `data-act="openStaff" data-id="${esc(s.id)}"` })
    + `<div class="card section"><h2>What each role can do</h2>${table([
      { label: 'Role', html: (r) => `<b>${esc(r.label)}</b>` },
      { label: 'Permissions', html: (r) => `<span class="small">${esc(r.permissions.includes('*') ? 'Everything, including staff management, audit log and deleting records' : r.permissions.join(', '))}</span>` },
    ], roles)}</div>`;
}

DRAWERS.staff = async (id) => {
  const roleOptions = (sel) => state.roles.map((r) => `<option value="${r.id}" ${r.id === sel ? 'selected' : ''}>${esc(r.label)}</option>`).join('');
  if (!id) return { title: 'Add staff member', html: `<form data-form="createStaff"><label>Full name<input name="name" required></label><label>Work email<input name="email" type="email" required></label><label>Role<select name="adminRole">${roleOptions('support')}</select></label><button class="btn primary">Create</button><p class="small muted">They get a temporary password, must set up an authenticator app at first sign-in, and must choose a new password.</p></form>` };
  const s = (await api('GET', '/api/admin/staff')).staff.find((x) => x.id === id);
  const self = s.id === state.me.id;
  return {
    title: esc(s.name),
    html: `<dl class="kv"><dt>Email</dt><dd>${esc(s.email)}</dd><dt>Status</dt><dd>${statusChip(s.status)}</dd><dt>MFA</dt><dd>${s.mfaEnabled ? 'Enabled' : 'Not set up yet'}</dd><dt>Last sign-in</dt><dd>${when(s.lastLoginAt)}</dd></dl>
      ${self ? '<p class="muted section">You can’t change your own role or status.</p>' : `<form data-form="editStaff" data-id="${s.id}" class="section"><div class="form-row"><label>Role<select name="adminRole">${roleOptions(s.adminRole)}</select></label><label>Status<select name="status">${['active', 'suspended', 'deactivated'].map((x) => `<option ${x === s.status ? 'selected' : ''}>${x}</option>`).join('')}</select></label></div><button class="btn primary small">Save</button></form>`}
      <div class="actions"><button class="btn" data-act="staffReset" data-id="${s.id}" data-what="resetMfa">Reset MFA</button><button class="btn" data-act="staffReset" data-id="${s.id}" data-what="resetPassword">Reset password</button></div>`,
  };
};

async function backupCard() {
  const { daily } = await api('GET', '/api/admin/backups');
  const last = daily[0];
  return `<div class="card" style="margin-bottom:16px"><h2>Backups</h2>
      <p class="small">The server saves a copy of the database every day and keeps the last 14 days${last ? ` (latest: ${esc(last.name)})` : ''}. These copies are on the same disk as the data, so also download a full backup (database and driver documents) at least once a week and keep it somewhere safe.</p>
      <button class="btn" data-act="downloadBackup">Download full backup</button></div>`;
}

actions.downloadBackup = async (_, el) => {
  el.disabled = true;
  try {
    const res = await api('GET', '/api/admin/backups/download', null, { raw: true });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(await res.blob());
    a.download = `vela-backup-${new Date().toISOString().slice(0, 10)}.tar.gz`;
    a.click();
    toast('Backup downloaded.');
  } catch (e) { toast(e.message, true); }
  el.disabled = false;
};

actions.toggleMfa = async (_, el) => {
  const on = el.checked;
  if (!on && !confirm('Turn off the 6-digit sign-in code for all staff? Anyone with a staff password will be able to sign in.')) { el.checked = true; return; }
  try { await api('PATCH', '/api/admin/settings', { requireMfa: on }); toast(on ? '6-digit code required at sign-in.' : '6-digit code turned off.'); renderPage(); }
  catch (e) { toast(e.message, true); el.checked = !on; }
};

forms.createStaff = async (f) => {
  try {
    const r = await api('POST', '/api/admin/staff', f);
    alert(`Staff account created.\n\nTemporary password: ${r.temporaryPassword}\n\nShare it securely; it won't be shown again.`);
    actions.closeDrawer(); renderPage();
  } catch (e) { toast(e.message, true); }
};

forms.editStaff = async (f, el) => {
  try { await api('PATCH', `/api/admin/staff/${el.dataset.id}`, f); toast('Saved.'); renderDrawer(); renderPage(); }
  catch (e) { toast(e.message, true); }
};

actions.staffReset = async ({ id, what }) => {
  if (!confirm(what === 'resetMfa' ? 'Reset two-step verification? They will set it up again at next sign-in.' : 'Reset password? They will be signed out everywhere.')) return;
  try {
    const r = await api('PATCH', `/api/admin/staff/${id}`, { [what]: true });
    if (r.temporaryPassword) alert(`Temporary password: ${r.temporaryPassword}`);
    toast('Done.'); renderDrawer();
  } catch (e) { toast(e.message, true); }
};

// ---- event wiring -------------------------------------------------------

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  if (el.type !== 'checkbox') e.preventDefault();
  const fn = actions[el.dataset.act];
  if (fn) fn({ ...el.dataset }, el);
});

document.addEventListener('submit', async (e) => {
  const el = e.target.closest('[data-form]');
  if (!el) return;
  e.preventDefault();
  const fn = forms[el.dataset.form];
  if (!fn) return;
  const btn = el.querySelector('button:not([type=button])');
  if (btn) btn.disabled = true;
  try { await fn(Object.fromEntries(new FormData(el)), el); } finally { if (btn) btn.disabled = false; }
});

if (state.token) boot(); else renderLogin();
