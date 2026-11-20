/* Context layers: what frames the news without being a headline. Fires, storm tracks and volcanoes; rocket launches;
   GPS interference; shipping chokepoints; submarine cables; military sites; public cameras. Each one is a row in the
   Layers panel, each popup lists the headlines on the map around it and can hand the question to the desk, and a news
   event's own popup gets a line saying what is nearby. Everything comes from /api/context*, with no Claude tokens. */
(() => {
  const NM = window.NewsMap; if (!NM || !window.L) return;
  const { map, $, esc, ls, ago, fmt, events, focusEvent } = NM;
  const svg = (p) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
  const ICON = {
    fires: NM.glyphSvg('flame'), storms: NM.glyphSvg('storm'),
    volcanoes: svg('<path d="m8 3 4 8 5-5 5 15H2L8 3z"/>'),
    launches: svg('<path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/><path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/><path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0"/><path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/>'),
    gps: svg('<path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9"/><path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5"/><circle cx="12" cy="12" r="2"/><path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5"/><path d="M19.1 4.9C23 8.8 23 15.1 19.1 19"/>'),
    chokepoints: svg('<path d="M12 22V8"/><path d="M5 12H2a10 10 0 0 0 20 0h-3"/><circle cx="12" cy="5" r="3"/>'),
    cables: svg('<path d="M2 12c2-3.5 4-3.5 6 0s4 3.5 6 0 4-3.5 6 0"/><path d="M2 18c2-3.5 4-3.5 6 0s4 3.5 6 0 4-3.5 6 0"/>'),
    bases: svg('<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>'),
    cameras: svg('<path d="M16.75 12h3.632a1 1 0 0 1 .894 1.447l-2.034 4.069a1 1 0 0 1-1.708.134l-2.124-2.97"/><path d="M17.106 9.053a1 1 0 0 1 .447 1.341l-3.106 6.211a1 1 0 0 1-1.342.447L3.61 12.3a2.92 2.92 0 0 1-1.3-3.91L3.69 5.6a2.92 2.92 0 0 1 3.92-1.3z"/><path d="M2 19h3.76a2 2 0 0 0 1.8-1.1L9 15"/><path d="M2 21v-4"/>'),
  };
  // key: [label, colour, on by default, panel, hover text]
  const LAYERS = {
    fires: ['Fires', '#e8662f', true, 'hazard', 'Satellite fire detections of the last 24 hours (NASA FIRMS), grouped by area, and named wildfires'],
    storms: ['Storms', '#7aa7d9', true, 'hazard', 'Tropical cyclones with the track so far (NASA EONET)'],
    volcanoes: ['Volcanoes', '#c9764f', true, 'hazard', 'Volcanoes erupting now (NASA EONET)'],
    launches: ['Launches', '#a48fd6', true, 'context', 'Rocket launches, two days back and ten ahead (Launch Library 2)'],
    gps: ['GPS interference', '#d6b74e', true, 'context', 'Regions where aircraft are reporting degraded GPS right now. It shows where, not who.'],
    chokepoints: ['Chokepoints', '#5fa8a0', false, 'context', 'Shipping chokepoints with the ships there now (IMF PortWatch and live AIS)'],
    cables: ['Sea cables', '#5b9bb5', false, 'context', 'Submarine communication cables (TeleGeography)'],
    bases: ['Military sites', '#9aa57a', false, 'context', 'Mapped military sites (OpenStreetMap). Larger ones first; zoom in for more.'],
    cameras: ['Cameras', '#8fb3d9', false, 'context', 'Public traffic cameras in New York, London, Hong Kong and California. Zoom in to a city.'],
  };
  const on = {}; for (const k of Object.keys(LAYERS)) on[k] = ls.get(`nm.ctx.${k}`, LAYERS[k][2] ? 'on' : 'off') === 'on';
  on.cameras = false; // cameras are browsed and put on the Stream Wall from the Desktop panel, not from the map
  const groups = {}; for (const k of Object.keys(LAYERS)) groups[k] = L.layerGroup();
  const canvas = L.canvas({ padding: 0.3 });
  let overview = { hazards: [], chokepoints: [], gnss: [], launches: [] }, fires = null, cables = null, counts = {};

  const km = (a, b, c, d) => { const R = 6371, r = Math.PI / 180, x = Math.sin(((c - a) * r) / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin(((d - b) * r) / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(x)); };
  const pin = (k, color, cls = '', title = '') => L.divIcon({ className: '', iconSize: [32, 32], iconAnchor: [16, 16], popupAnchor: [0, -12], html: `<div class="epin ${cls}" style="--c:${color}" title="${esc(title)}"><span class="ring"></span><span class="disc">${ICON[k]}</span></div>` });

  // Headlines on the map around a place, newest first: the link between a context item and the news.
  function related(lat, lon, radiusKm, hours = 72, re = null) {
    const cut = Date.now() - hours * 3600_000, out = [];
    for (const ev of events.values()) {
      if (ev.lat == null || Date.parse(ev.lastUpdate) < cut || ev.precision === 'global') continue;
      if (km(lat, lon, ev.lat, ev.lon) > radiusKm && !(re && re.test(ev.headline))) continue;
      out.push(ev);
    }
    return out.sort((a, b) => (b.severity - a.severity) || (Date.parse(b.lastUpdate) - Date.parse(a.lastUpdate))).slice(0, 5);
  }
  function card({ color, title, badge, lines, at, radius, re, links = [] }) {
    const rel = at ? related(at[0], at[1], radius || 150, 72, re) : [];
    const relHtml = at ? `<div class="rel"><div class="rel-h">On the map nearby</div>${rel.length ? rel.map((ev) => `<a href="#" data-ev="${esc(ev.id)}"><span class="t">${ago(ev.lastUpdate)}</span>${esc(ev.headline)}</a>`).join('') : '<div class="none">No headlines around it right now.</div>'}</div>` : '';
    return `<div class="pop epop cpop" style="--c:${color}"><h3>${esc(title)}</h3>${badge ? `<div class="meta"><span class="badge st">${esc(badge)}</span></div>` : ''}
      ${lines.filter(Boolean).map((l) => `<div class="meta">${l}</div>`).join('')}${relHtml}
      <div class="acts">${links.filter((l) => l[1]).map(([t, u]) => `<a class="btn sm" href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(t)} ↗</a>`).join('')}</div></div>`;
  }
  document.addEventListener('click', (x) => {
    const link = x.target.closest('.cpop [data-ev]'), cam = x.target.closest('[data-cam]');
    if (link) { x.preventDefault(); focusEvent(link.dataset.ev); }
    else if (cam) { x.preventDefault(); openCamera({ id: cam.dataset.cam, name: cam.dataset.name || 'Camera', by: cam.dataset.by || '', lat: Number(cam.dataset.lat), lon: Number(cam.dataset.lon), video: cam.dataset.video === '1', every: Number(cam.dataset.every) || 60 }); }
  }, true);
  const opts = { maxWidth: 380, autoPanPadding: [40, 60] };

  // ---- drawing ----
  function drawHazards() {
    for (const k of ['storms', 'volcanoes']) groups[k].clearLayers();
    named.clearLayers();
    const n = { storms: 0, volcanoes: 0, named: 0 };
    for (const h of overview.hazards) {
      if (h.kind === 'storm') {
        n.storms++;
        if (h.track) L.polyline(h.track, { color: LAYERS.storms[1], weight: 2, opacity: .8, dashArray: '5 6', interactive: false, renderer: canvas }).addTo(groups.storms);
        const wind = h.mag ? `${Math.round(h.mag)} ${esc(h.unit)} winds` : '';
        L.marker([h.lat, h.lon], { icon: pin('storms', LAYERS.storms[1], h.mag >= 64 ? 'voting' : '', h.title), zIndexOffset: 500 }).addTo(groups.storms)
          .bindPopup(() => card({ color: LAYERS.storms[1], title: h.title, badge: wind, lines: [`Position reported ${ago(h.at)}${h.track ? ` · ${h.track.length} track points` : ''}`], at: [h.lat, h.lon], radius: 700, re: new RegExp(h.title.replace(/^.*\s/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), links: [['Advisory', h.link]] }), opts);
      } else if (h.kind === 'volcano') {
        n.volcanoes++;
        L.marker([h.lat, h.lon], { icon: pin('volcanoes', LAYERS.volcanoes[1], 'sub', h.title), zIndexOffset: 200 }).addTo(groups.volcanoes)
          .bindPopup(() => card({ color: LAYERS.volcanoes[1], title: h.title, badge: 'Erupting', lines: [`Last report ${ago(h.at)}`], at: [h.lat, h.lon], radius: 300, links: [['Source', h.link]] }), opts);
      } else {
        n.named++;
        L.marker([h.lat, h.lon], { icon: pin('fires', LAYERS.fires[1], 'sub', h.title), zIndexOffset: 150 }).addTo(named)
          .bindPopup(() => card({ color: LAYERS.fires[1], title: h.title, badge: h.mag ? `${fmt(Math.round(h.mag))} ${h.unit}` : '', lines: [`Reported ${ago(h.at)}`], at: [h.lat, h.lon], radius: 150, links: [['Incident', h.link]] }), opts);
      }
    }
    counts.storms = n.storms; counts.volcanoes = n.volcanoes; counts.named = n.named;
  }
  // Fire detections: the strongest cells at a world view, all of them once zoomed to a region.
  const named = L.layerGroup(), spots = L.layerGroup();
  let fireBucket = -1;
  function drawFires(force) {
    if (!fires) return;
    const z = map.getZoom(), bucket = z <= 3 ? 0 : z <= 5 ? 1 : 2;
    if (!force && bucket === fireBucket) return;
    fireBucket = bucket; spots.clearLayers();
    const list = fires.slice(0, [500, 1300, 2500][bucket]);
    for (const [lat, lon, n, frp] of list) {
      L.circleMarker([lat, lon], { renderer: canvas, radius: Math.max(2, Math.min(8, 2 + Math.log10(frp + 10) * 1.5) * [0.6, 0.8, 1][bucket]), stroke: false, fillColor: frp >= 1000 ? '#f0452b' : LAYERS.fires[1], fillOpacity: .6 }).addTo(spots)
        .bindPopup(() => card({ color: LAYERS.fires[1], title: 'Fire activity', badge: `${fmt(n)} detections · ${fmt(frp)} MW`, lines: ['Seen by satellite in the last 24 hours. A dense cluster is a fire front; small ones can be field burns or industry.'], at: [lat, lon], radius: 120 }), opts);
    }
    counts.fires = fires.length;
  }
  function drawLaunches() {
    groups.launches.clearLayers();
    const pads = new Map();
    for (const l of overview.launches) { const key = `${l.lat.toFixed(1)},${l.lon.toFixed(1)}`; (pads.get(key) || pads.set(key, []).get(key)).push(l); }
    const now = Date.now(); let soon = 0;
    const when = (l) => { const d = Date.parse(l.net) - now, h = Math.abs(d) / 3600_000; const t = h < 1 ? `${Math.max(1, Math.round(h * 60))} min` : h < 48 ? `${Math.round(h)} h` : `${Math.round(h / 24)} days`; return d >= 0 ? `in ${t}` : `${t} ago`; };
    for (const list of pads.values()) {
      const next = list.find((l) => Date.parse(l.net) > now - 2 * 3600_000) || list[list.length - 1];
      const hrs = (Date.parse(next.net) - now) / 3600_000; if (hrs > -2 && hrs < 24) soon++;
      const cls = hrs > -1 && hrs < 2 ? 'voting' : hrs < -2 || hrs > 72 ? 'sub' : '';
      L.marker([next.lat, next.lon], { icon: pin('launches', hrs < -2 ? '#8a857c' : LAYERS.launches[1], cls, next.name), zIndexOffset: hrs > -1 && hrs < 24 ? 700 : 250 }).addTo(groups.launches)
        .bindPopup(() => card({ color: LAYERS.launches[1], title: next.name, badge: `${next.status} · ${when(next)}`,
          lines: [`${esc(next.provider)}${next.orbit && next.orbit !== 'Unknown' ? ` · ${esc(next.orbit)}` : ''}`, esc(next.pad), next.mission && next.mission !== 'Details TBD.' ? esc(next.mission.slice(0, 220)) : '',
            list.length > 1 ? `<span class="also">Also here: ${list.filter((l) => l !== next).slice(0, 4).map((l) => `${esc(l.name.split('|')[0].trim())} ${when(l)}`).join(' · ')}</span>` : ''],
          at: [next.lat, next.lon], radius: 60, re: new RegExp((next.name.split('|')[1] || next.rocket).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') || 'launch', 'i'),
          links: [['Webcast', next.video ? `https://www.youtube.com/watch?v=${next.video}` : ''], ['Details', next.page]] }), opts);
    }
    counts.launches = soon || '';
  }
  function drawGps() {
    groups.gps.clearLayers();
    for (const g of overview.gnss) {
      const color = g.level === 'high' ? '#e06c6c' : LAYERS.gps[1];
      L.circle([g.lat, g.lon], { radius: 190_000, color, weight: 1.2, dashArray: '4 6', fillColor: color, fillOpacity: .1 }).addTo(groups.gps)
        .bindPopup(() => card({ color, title: `GPS interference: ${g.name}`, badge: `${g.pct}% of aircraft · ${g.level}`, lines: [`${g.bad} of ${g.total} aircraft here reported degraded position accuracy ${ago(g.at)}.`, 'Jamming and spoofing cause this; so can a single faulty aircraft. It shows where, not who.'], at: [g.lat, g.lon], radius: 500 }), opts);
    }
    counts.gps = overview.gnss.length || '';
  }
  function drawChokepoints() {
    groups.chokepoints.clearLayers();
    for (const p of overview.chokepoints) {
      L.marker([p.lat, p.lon], { icon: pin('chokepoints', LAYERS.chokepoints[1], 'sub', p.name), zIndexOffset: 100 }).addTo(groups.chokepoints)
        .bindPopup(() => card({ color: LAYERS.chokepoints[1], title: p.name, badge: `${fmt(p.shipsNow || 0)} ships within 60 km now`, lines: [p.perYear ? `About ${fmt(p.perYear)} transits a year: ${fmt(p.tankers || 0)} tankers, ${fmt(p.containers || 0)} container ships, ${fmt(p.bulk || 0)} bulk carriers` : '', p.cargo.length ? `Main cargo: ${esc(p.cargo.join(', '))}` : ''],
          at: [p.lat, p.lon], radius: 400, re: new RegExp(p.name.replace(/ (Strait|Canal|Passage|Channel)$/i, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }), opts);
    }
    counts.chokepoints = overview.chokepoints.length || '';
  }
  function drawCables() {
    groups.cables.clearLayers(); if (!cables) return;
    for (const cb of cables) L.polyline(cb.lines, { renderer: canvas, color: LAYERS.cables[1], weight: 1.1, opacity: .6 }).addTo(groups.cables).bindTooltip(esc(cb.name), { sticky: true })
      .bindPopup((layer) => { const at = layer.getCenter(); return card({ color: LAYERS.cables[1], title: cb.name, badge: 'Submarine cable', lines: [], at: null }); }, opts);
    counts.cables = cables.length;
  }
  const viewBox = () => { const b = map.getBounds(); return [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()].map((v) => v.toFixed(3)).join(','); };
  let basesReq = 0, camsReq = 0;
  async function drawBases() {
    const mine = ++basesReq;
    try {
      const r = await (await fetch(`/api/context/bases?bbox=${viewBox()}&z=${map.getZoom()}`)).json(); if (mine !== basesReq || !on.bases) return;
      groups.bases.clearLayers();
      for (const b of r.bases) L.circleMarker([b.lat, b.lon], { renderer: canvas, radius: b.km2 >= 100 ? 5 : 3.5, color: '#1b1a18', weight: 1, fillColor: LAYERS.bases[1], fillOpacity: .9 }).addTo(groups.bases).bindTooltip(`${esc(b.name)} · ${esc(b.kind)}`)
        .bindPopup(() => card({ color: LAYERS.bases[1], title: b.name, badge: `${b.kind}${b.km2 >= 1 ? ` · ${fmt(Math.round(b.km2))} km²` : ''}`, lines: ['Mapped on OpenStreetMap. A mapped site says nothing about current activity.'], at: [b.lat, b.lon], radius: 80 }), opts);
      counts.bases = r.bases.length ? `${r.bases.length}${r.more ? '+' : ''}` : ''; renderLegend();
    } catch { /* keep what is drawn */ }
  }
  const CAM_ZOOM = 10;
  async function drawCameras() {
    const mine = ++camsReq;
    if (map.getZoom() < CAM_ZOOM) { groups.cameras.clearLayers(); counts.cameras = ''; renderLegend(); return; }
    try {
      const r = await (await fetch(`/api/context/cameras?bbox=${viewBox()}`)).json(); if (mine !== camsReq || !on.cameras) return;
      groups.cameras.clearLayers();
      for (const cam of r.cameras) L.circleMarker([cam.lat, cam.lon], { renderer: canvas, radius: 4, color: '#1b1a18', weight: 1, fillColor: LAYERS.cameras[1], fillOpacity: .95 }).addTo(groups.cameras).bindTooltip(esc(cam.name)).on('click', () => openCamera(cam));
      counts.cameras = r.cameras.length ? `${r.cameras.length}${r.more ? '+' : ''}` : ''; renderLegend();
    } catch { /* keep */ }
  }
  // A camera's picture in a popup, refreshed while it stays open.
  let camTimer = null;
  function openCamera(cam) {
    clearInterval(camTimer);
    const src = () => `/api/context/camera?id=${encodeURIComponent(cam.id)}&t=${Date.now()}`;
    const media = cam.video ? `<video class="cam" src="/api/context/camera?id=${encodeURIComponent(cam.id)}&kind=video" poster="${src()}" autoplay loop muted playsinline></video>` : `<img class="cam" alt="" src="${src()}" />`;
    const popup = L.popup({ maxWidth: 380, minWidth: 300, autoPanPadding: [40, 60] }).setLatLng([cam.lat, cam.lon])
      .setContent(`<div class="pop epop cpop" style="--c:${LAYERS.cameras[1]}"><h3>${esc(cam.name)}</h3><div class="meta">${esc(cam.by)} · public camera</div>${media}</div>`).openOn(map);
    if (!cam.video) camTimer = setInterval(() => { const img = popup.getElement()?.querySelector('img.cam'); if (!img || !popup.isOpen()) { clearInterval(camTimer); return; } const next = new Image(); next.onload = () => { img.src = next.src; }; next.src = src(); }, Math.max(4, Math.min(60, cam.every)) * 1000);
  }

  // ---- loading ----
  const DRAW = { storms: drawHazards, volcanoes: drawHazards, fires: () => { drawHazards(); drawFires(true); }, launches: drawLaunches, gps: drawGps, chokepoints: drawChokepoints, cables: drawCables, bases: drawBases, cameras: drawCameras };
  async function loadOverview() {
    try { const r = await (await fetch('/api/context')).json(); if (r.hazards) overview = r; } catch { /* keep */ }
    drawHazards(); drawLaunches(); drawGps(); drawChokepoints(); renderLegend();
  }
  async function loadFires() { if (!on.fires) return; try { const r = await (await fetch('/api/context/fires')).json(); fires = r.fires || []; drawFires(true); renderLegend(); } catch { /* keep */ } }
  async function loadCables() { if (!on.cables || cables) return; try { cables = (await (await fetch('/api/context/cables')).json()).cables || []; drawCables(); renderLegend(); } catch { /* keep */ } }
  function show(k) {
    const add = (g, yes) => { if (yes) g.addTo(map); else g.remove(); };
    add(groups[k], on[k]);
    if (k === 'fires') { add(named, on.fires); add(spots, on.fires); if (on.fires && !fires) loadFires(); }
    if (k === 'cables' && on.cables) loadCables();
    if (k === 'bases' && on.bases) drawBases();
    if (k === 'cameras') { if (on.cameras) drawCameras(); else { groups.cameras.clearLayers(); counts.cameras = ''; } }
  }
  function renderLegend() {
    const row = (k) => { const [label, color, , , tip] = LAYERS[k]; const hint = k === 'cameras' && on[k] && map.getZoom() < CAM_ZOOM ? 'zoom in' : counts[k] ?? '';
      return `<div class="lg ${on[k] ? '' : 'off'}" data-ctx="${k}" style="--c:${color}" title="${esc(tip)}"><i class="lgi">${ICON[k]}</i><span class="lbl">${label}</span><span class="n">${on[k] ? hint : ''}</span></div>`; };
    for (const [id, panel] of [['#hazardItems', 'hazard'], ['#contextItems', 'context']]) { const el = $(id); if (el) el.innerHTML = Object.keys(LAYERS).filter((k) => LAYERS[k][3] === panel && k !== 'cameras').map(row).join(''); }
  }
  for (const id of ['#hazardItems', '#contextItems']) $(id)?.addEventListener('click', (e) => {
    const k = e.target.closest('.lg')?.dataset.ctx; if (!k) return;
    on[k] = !on[k]; ls.set(`nm.ctx.${k}`, on[k] ? 'on' : 'off'); show(k); renderLegend();
  });
  let moveTimer = null;
  map.on('moveend', () => { clearTimeout(moveTimer); moveTimer = setTimeout(() => { if (on.bases) drawBases(); if (on.cameras) drawCameras(); }, 350); });
  map.on('zoomend', () => { if (on.fires) drawFires(false); });

  // ---- what is near a news event: one more line under the popup's traffic line ----
  const near = new Map();
  function nearText(n) {
    const bits = [];
    if (n.chokepoint) bits.push(`<b>${esc(n.chokepoint.name)}</b> ${n.chokepoint.km} km`);
    if (n.gnss) bits.push(`GPS interference (<b>${n.gnss.pct}%</b> of aircraft)`);
    for (const h of n.hazards) bits.push(`<b>${esc(h.title)}</b> ${h.km} km`);
    if (n.fires && !n.hazards.some((h) => h.kind === 'fire')) bits.push(`fire activity (<b>${fmt(n.fires.detections)}</b> detections)`);
    if (n.bases.length) bits.push(`<b>${esc(/[^\u0000-\u024f]/.test(n.bases[0].name) ? n.bases[0].kind : n.bases[0].name)}</b> ${n.bases[0].km} km${n.bases.length > 1 ? ` +${n.bases.length - 1} military site${n.bases.length > 2 ? 's' : ''}` : ''}`);
    const cam = n.cameras[0];
    if (cam) bits.push(`<a href="#" data-cam="${esc(cam.id)}" data-name="${esc(cam.name)}" data-by="${esc(cam.by)}" data-lat="${cam.lat}" data-lon="${cam.lon}" data-video="${cam.video ? 1 : 0}" data-every="${cam.every}">camera ${cam.km} km away</a>`);
    return bits.length ? `Nearby: ${bits.join(' · ')}` : '';
  }
  const trafficNow = NM.trafficNow;
  NM.trafficNow = (lat, lon, onReady) => {
    const base = trafficNow ? trafficNow(lat, lon, onReady) : '';
    if (lat == null || lon == null) return base;
    const key = `${lat.toFixed(2)},${lon.toFixed(2)}`, hit = near.get(key);
    if (!hit) {
      near.set(key, { txt: '', ts: Date.now() }); if (near.size > 300) near.delete(near.keys().next().value);
      fetch(`/api/context/near?lat=${lat}&lon=${lon}`).then((r) => r.json()).then((n) => { const txt = nearText(n); near.set(key, { txt, ts: Date.now() }); if (txt) onReady?.(); }).catch(() => near.delete(key));
    } else if (Date.now() - hit.ts > 10 * 60_000) near.delete(key);
    const txt = hit?.txt || '';
    return txt ? `${base}${base ? '<br>' : ''}${txt}` : base;
  };

  for (const k of Object.keys(LAYERS)) show(k);
  renderLegend(); loadOverview(); loadFires();
  setInterval(loadOverview, 5 * 60_000); setInterval(loadFires, 30 * 60_000);
  NM.layerStatus ||= {}; Object.defineProperty(NM.layerStatus, 'context', { enumerable: true, get: () => ({ on: Object.keys(on).filter((k) => on[k]), fires: fires?.length || 0, hazards: overview.hazards.length, launches: overview.launches.length }) });
})();
