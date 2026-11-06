/* NewsMap front-end: Leaflet dark map + SSE live feed + "Ask the desk" console. No build step. */
(() => {
  const CATS = ['conflict', 'terror', 'disaster', 'accident', 'unrest', 'politics', 'security', 'crime', 'health', 'economy', 'other'];
  const CAT_LABEL = { conflict: 'Conflict', terror: 'Terror', disaster: 'Disaster', accident: 'Accident', unrest: 'Unrest', politics: 'Politics', security: 'Security', crime: 'Crime', health: 'Health', economy: 'Economy', other: 'Other' };
  const palette = new Map();
  const color = (c) => { const key = CATS.includes(c) ? c : 'other'; if (!palette.has(key)) palette.set(key, getComputedStyle(document.documentElement).getPropertyValue(`--${key}`).trim()); return palette.get(key); };
  const $ = (s) => document.querySelector(s);
  const ls = { get: (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch { return d; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} } };

  const state = {
    events: new Map(), markers: new Map(), activeId: null, hours: 24, minSev: 1, search: '', archive: false,
    cats: new Set(JSON.parse(ls.get('nm.cats', 'null')) || CATS), unseen: 0, lastStatus: null,
  };

  // ---- Map ----
  // Attribution is shown in the small © badge (bottom-left) instead of Leaflet's bar.
  const map = L.map('map', { zoomControl: true, worldCopyJump: true, minZoom: 1, zoomSnap: 1, zoomAnimation: false, fadeAnimation: false, markerZoomAnimation: false, attributionControl: false, maxBounds: [[-85, -1e4], [85, 1e4]], maxBoundsViscosity: 1 }).setView([25, 15], 3);
  // A small local overview stays visible while detailed network tiles arrive after a jump.
  const overviewPane = map.createPane('worldOverview');
  overviewPane.style.zIndex = '150'; overviewPane.style.pointerEvents = 'none';
  for (const shift of [0]) L.imageOverlay('/map/world-dark.jpg', [[-85.05112878, -180 + shift], [85.05112878, 180 + shift]], { pane: 'worldOverview', interactive: false }).addTo(map);
  // Request the destination zoom only, rather than downloading each intermediate zoom during flights.
  const tileOptions = { maxZoom: 16, keepBuffer: 3, updateWhenIdle: false, updateWhenZooming: false, updateInterval: 150 };
  const esriDark = L.layerGroup([
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', { ...tileOptions }),
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}', { ...tileOptions, pane: 'shadowPane' }),
  ]);
  esriDark.addTo(map);
  map.zoomControl.setPosition('bottomright');
  // Firefox-based browsers (LibreWolf included) composite hundreds of shadowed markers and two full-size canvases far
  // more slowly than Chromium, and fingerprinting protection coarsens timers to 17-100 ms, which makes drag inertia
  // and flights stutter. A "lite" mode trims the decorative work and turns inertia off when timers are coarse.
  const isGecko = /Gecko\/\d/.test(navigator.userAgent) && !/like Gecko/.test(navigator.userAgent);
  const coarseTimers = (() => { const t0 = performance.now(); let n = 0; while (performance.now() === t0 && n < 2e5) n++; return performance.now() - t0 >= 4; })();
  const lite = isGecko || coarseTimers || ls.get('nm.lite') === 'on';
  if (lite) document.documentElement.classList.add('lite');
  if (coarseTimers) map.options.inertia = false;
  // Never zoom out past the point where the world is shorter than the view (a thin band with void above and below):
  // the minimum zoom is whatever makes one world copy at least as tall as the map.
  function fitMinZoom() {
    const h = map.getSize().y; if (!h) return;
    const z = Math.max(1, Math.ceil(Math.log2(h / 256)));
    map.setMinZoom(z);
    if (map.getZoom() < z) map.setZoom(z);
  }
  map.whenReady(fitMinZoom);
  map.on('resize', fitMinZoom);

  // ---- Phone layout: the feed is a bottom sheet (peek / full / min) ----
  const mq = matchMedia('(max-width: 900px)');
  const sheet = { mode: ls.get('nm.sheet', 'peek') };
  function applySheet() {
    document.body.classList.toggle('sheet-full', mq.matches && sheet.mode === 'full');
    document.body.classList.toggle('sheet-min', mq.matches && sheet.mode === 'min');
    setTimeout(() => { map.invalidateSize(); fitMinZoom(); }, 330);
  }
  function setSheet(mode) { sheet.mode = mode; ls.set('nm.sheet', mode); applySheet(); }
  const handle = $('#sheetHandle');
  let drag = null;
  handle.addEventListener('pointerdown', (e) => { drag = { y: e.clientY, moved: false }; try { handle.setPointerCapture(e.pointerId); } catch { /* synthetic events */ } });
  handle.addEventListener('pointermove', (e) => { if (drag && Math.abs(e.clientY - drag.y) > 24) drag.moved = true; });
  handle.addEventListener('pointerup', (e) => {
    if (!drag) return;
    const dy = e.clientY - drag.y; drag = null;
    if (Math.abs(dy) > 24) setSheet(dy < 0 ? (sheet.mode === 'min' ? 'peek' : 'full') : (sheet.mode === 'full' ? 'peek' : 'min')); // swipe
    else setSheet(sheet.mode === 'peek' ? 'full' : sheet.mode === 'full' ? 'min' : 'peek'); // tap cycles
  });
  mq.addEventListener('change', applySheet);
  applySheet();

  // ---- Glyphs ----
  // Stroke icons on a 24x24 grid. Each event gets one from its wording (earthquake, drone, ship, protest...) and falls
  // back to its category, so the map reads at a glance instead of as coloured circles.
  // Filled silhouettes where the shape allows it (they survive 11 px far better than thin strokes); strokes only for
  // line-like symbols (waves, seismograph, spiral, crosshair).
  const F = 'fill="currentColor" stroke="none"';
  const ICONS = {
    dot: `<circle cx="12" cy="12" r="3.6" ${F}/>`,
    burst: `<path ${F} d="M12 2l1.9 5.6 5.4-2.4-2.4 5.4L22 12l-5.1 1.4 2.4 5.4-5.4-2.4L12 22l-1.9-5.6-5.4 2.4 2.4-5.4L2 12l5.1-1.4-2.4-5.4 5.4 2.4z"/>`,
    crosshair: '<circle cx="12" cy="12" r="5.5"/><path d="M12 2.5v4.5M12 17v4.5M2.5 12H7M17 12h4.5"/>',
    missile: `<path ${F} d="M21 3c-5.6.1-10.4 3.4-12.6 8.6l4 4C17.6 13.4 20.9 8.6 21 3z"/><path d="M8.4 11.6L4.5 12.6l2.2 2.2M12.4 15.6l-1 3.9 2.2-2.2M4 20l3.2-3.2"/>`,
    jet: `<path ${F} d="M12 2.5l2.2 7.3L22 13v2.2l-7.6-1.2-1 5.2 2.3 2.1v1.2L12 21.4l-3.7 1.1v-1.2l2.3-2.1-1-5.2L2 15.2V13l7.8-3.2z"/>`,
    ship: `<path ${F} d="M2.5 14.5h19L19.2 19H4.8z"/><path d="M7 13V9h10v4M11 9V5.5h2V9"/>`,
    bomb: `<circle cx="10" cy="14.5" r="6.5" ${F}/><path d="M14.6 9.9L18 6.5M18 6.5l2.5-1M18 6.5l1 2.5"/>`,
    waves: '<path stroke-width="2.6" d="M2.5 8.5c2.4 0 2.4-2.2 4.8-2.2s2.4 2.2 4.7 2.2 2.4-2.2 4.8-2.2 2.4 2.2 4.7 2.2M2.5 15.5c2.4 0 2.4-2.2 4.8-2.2s2.4 2.2 4.7 2.2 2.4-2.2 4.8-2.2 2.4 2.2 4.7 2.2"/>',
    quake: '<path stroke-width="2.6" d="M2.5 12h3.3l2.2-6.5 3 13 3-9.5 2.2 6.5 1.6-3.5h3.7"/>',
    flame: `<path ${F} d="M12.5 2.5c.8 4.2 5.5 5.8 5.5 11a6 6 0 0 1-12 0c0-2.3 1-3.6 2.3-4.8.1 2.2 1 3.3 2.2 3.3-.4-3.3-1.3-6.6 2-9.5z"/>`,
    storm: '<path d="M12 12a2.5 2.5 0 1 0 2.5-2.5 5 5 0 1 0 5 5 8.5 8.5 0 1 1-8.5-8.5"/>',
    warning: `<path ${F} fill-rule="evenodd" d="M12 2.5L23 21H1zM10.9 9h2.2v5.5h-2.2zm0 7.3h2.2v2.2h-2.2z"/>`,
    megaphone: `<path ${F} d="M3 9.5v5h3.5L15 19V5L6.5 9.5z"/><path d="M18 9a4.5 4.5 0 0 1 0 6"/>`,
    building: `<path ${F} d="M2.5 9.5L12 3l9.5 6.5V11h-19zM4 12.5h3V19H4zm5 0h2.5V19H9zm3.5 0H15V19h-2.5zm4.5 0h3V19h-3zM2.5 20h19v2h-19z"/>`,
    ballot: `<path ${F} fill-rule="evenodd" d="M3 11.5h18V21H3zM8 13h8v1.8H8z"/><path d="M8 11.5V3.5h8v8M9.5 7.5l2 2 3.5-4"/>`,
    shield: `<path ${F} d="M12 2.5l8.5 3.2v6.3c0 5.2-3.6 8.6-8.5 9.5-4.9-.9-8.5-4.3-8.5-9.5V5.7z"/>`,
    gavel: `<path ${F} d="M13.5 2.5l8 8-3.2 3.2-8-8z"/><path d="M10.5 8.5l-7.5 7.5 3.2 3.2 7.5-7.5M2.5 21.5h11"/>`,
    cross: `<path ${F} d="M9.5 3h5v6.5H21v5h-6.5V21h-5v-6.5H3v-5h6.5z"/>`,
    virus: `<circle cx="12" cy="12" r="4.5" ${F}/><path d="M12 2.5v4M12 17.5v4M2.5 12h4M17.5 12h4M5.3 5.3l2.8 2.8M15.9 15.9l2.8 2.8M18.7 5.3l-2.8 2.8M8.1 15.9l-2.8 2.8"/>`,
    chart: `<path ${F} d="M3 13h4v8H3zm7-5h4v13h-4zm7-5h4v18h-4z"/>`,
    train: `<path ${F} fill-rule="evenodd" d="M6 2.5h12a3 3 0 0 1 3 3v9a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3v-9a3 3 0 0 1 3-3zM6 6h5v4.5H6zm7 0h5v4.5h-5z"/><path d="M8 22l1.5-4.5M16 22l-1.5-4.5"/>`,
    nuclear: `<circle cx="12" cy="12" r="2.2" ${F}/><path ${F} d="M12 9.5a2.5 2.5 0 0 0-2.2 1.3L5.5 8.3a7.5 7.5 0 0 1 13 0l-4.3 2.5A2.5 2.5 0 0 0 12 9.5zM9.8 13.3a2.5 2.5 0 0 0 2.2 1.2v5a7.5 7.5 0 0 1-6.5-3.7zM14.2 13.3l4.3 2.5a7.5 7.5 0 0 1-6.5 3.7v-5a2.5 2.5 0 0 0 2.2-1.2z"/>`,
  };
  const CAT_ICON = { conflict: 'burst', terror: 'bomb', disaster: 'waves', accident: 'warning', unrest: 'megaphone', politics: 'building', security: 'shield', crime: 'gavel', health: 'cross', economy: 'chart', other: 'dot' };
  const KEYWORD_ICONS = [
    [/earthquake|\bquake\b|seismic|tremor|aftershock/i, 'quake'], [/wildfire|\bfires?\b|blaze|burning/i, 'flame'], [/\bflood|tsunami|storm surge|landslide|mudslide/i, 'waves'],
    [/hurricane|typhoon|cyclone|tornado|\bstorm\b|blizzard/i, 'storm'], [/nuclear|radiation|reactor/i, 'nuclear'], [/outbreak|\bvirus\b|measles|ebola|cholera|epidemic|pandemic|infection/i, 'virus'],
    [/\bdrones?\b|missile|rocket|shahed|geran|iskander|himars|atacms/i, 'missile'], [/airstrike|air strike|warplane|fighter jet|\bjets?\b|bomber|air force|helicopter|plane crash|aircraft|airliner|airport/i, 'jet'],
    [/\bships?\b|vessel|tanker|\bnavy\b|naval|frigate|warship|destroyer|maritime|seafarer|strait of|port of|pirates?/i, 'ship'], [/\btrains?\b|derail|railway|metro/i, 'train'],
    [/explosion|\bblast|detonat/i, 'burst'], [/protest|demonstrat|\brally\b|\briot|clashes with police/i, 'megaphone'], [/election|\bvote|voting|ballot|\bpolls\b|referendum/i, 'ballot'],
    [/\btroops|soldiers|infantry|offensive|captured|front ?line|assault|shelling|artillery|ambush/i, 'crosshair'], [/car crash|collision|pile-up|highway|bus crash/i, 'warning'],
  ];
  function iconKey(ev) {
    const t = `${ev.headline} ${ev.summary || ''}`;
    for (const [re, k] of KEYWORD_ICONS) if (re.test(t)) return k;
    return CAT_ICON[ev.category] || 'dot';
  }
  const glyphSvg = (k) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[k] || ICONS.dot}</svg>`;
  const glyph = (ev) => glyphSvg(iconKey(ev));

  // Pin diameter: severity sets the size, corroboration adds a little; zoomed out to a continent the pins shrink so
  // a busy region reads as a cluster rather than one blob.
  const zoomScale = () => { const z = map.getZoom(); return z <= 3 ? .72 : z <= 4 ? .84 : 1; };
  const sizeFor = (ev) => Math.round((15 + ev.severity * 2 + Math.min(3, (ev.sourceCount || 1) - 1)) * zoomScale());
  let lastScale = zoomScale();
  map.on('zoomend', () => { const s = zoomScale(); if (s !== lastScale) { lastScale = s; for (const ev of state.events.values()) upsertMarker(ev); } });
  const isFresh = (ev) => Date.now() - Date.parse(ev.firstSeen) < 15 * 60_000 || Date.now() - Date.parse(ev.lastUpdate) < 5 * 60_000;

  // News pins share one canvas rather than hundreds of animated DOM/SVG trees.
  const sprites = new Map(), SPRITE_PX = 48;
  const pinRenderer = new (L.Canvas.extend({
    _updateNewsPin(layer) {
      if (!this._drawing || layer._empty()) return;
      const ctx = this._ctx, p = layer._point, icon = layer.options.icon, r = layer._radius;
      if (!icon) return;
      ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fillStyle = icon.color; ctx.fill();
      ctx.lineWidth = icon.active ? 3 : 1.5;
      ctx.strokeStyle = icon.active ? '#eee9df' : '#242320'; ctx.stroke();
      if (icon.fresh) { ctx.beginPath(); ctx.arc(p.x, p.y, r + 2, 0, Math.PI * 2); ctx.lineWidth = 1; ctx.strokeStyle = icon.color; ctx.stroke(); }
      // Glyphs are rasterised once into a small offscreen canvas: drawing an SVG <img> straight onto a canvas makes
      // Firefox re-rasterise the SVG on every call, which is most of the redraw cost there.
      let sp = sprites.get(icon.glyph);
      if (!sp) {
        sp = { ready: false, canvas: null }; sprites.set(icon.glyph, sp);
        const img = new Image();
        img.onload = () => {
          const c = document.createElement('canvas'); c.width = c.height = SPRITE_PX;
          c.getContext('2d').drawImage(img, 0, 0, SPRITE_PX, SPRITE_PX); sp.canvas = c; sp.ready = true;
          if (!this._spriteFrame) this._spriteFrame = requestAnimationFrame(() => { this._spriteFrame = null; if (this._map) { this._redrawBounds = null; this._redraw(); } });
        };
        const svg = icon.glyph.replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" ').replaceAll('currentColor', '#fff');
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
      }
      if (sp.ready) ctx.drawImage(sp.canvas, p.x - r * .6, p.y - r * .6, r * 1.2, r * 1.2);
    }
  }))({ padding: .25 });
  const NewsPin = L.CircleMarker.extend({
    _updatePath() { this._renderer._updateNewsPin(this); },
    setIcon(icon) { this.options.icon = icon; return this.setRadius(icon.size / 2); },
    setZIndexOffset(z) { if (this._newsZ !== z) { this._newsZ = z; if (this.options.icon?.active) this.bringToFront(); } return this; }
  });
  function iconFor(ev) {
    return { color: color(ev.category), size: sizeFor(ev), glyph: glyph(ev), fresh: isFresh(ev), active: state.activeId === ev.id };
  }

  function popupHtml(ev) {
    const srcs = ev.sources.slice().sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts)).slice(0, 8)
      .map((s) => `<a href="${esc(s.url)}" target="_blank" rel="noopener"${s.titleEn ? ` title="${esc(s.title)}"` : ''}>${s.kind ? `<i class="src-kind ${s.kind}">${s.kind === 'state-media' ? 'state' : s.kind}</i> ` : ''}${esc(s.name)} · ${esc(s.titleEn || s.title)}</a>`).join('');
    const upds = ev.updates.slice(-4).reverse().map((u) => `<div class="upd"><span class="t">${ago(u.ts)} · ${esc(u.source)}</span><br>${esc(u.headline)}</div>`).join('');
    // Live traffic near the event (traffic.js fills this in asynchronously and re-renders the popup when ready).
    const tnow = ev.precision !== 'global' && window.NewsMap?.trafficNow ? window.NewsMap.trafficNow(ev.lat, ev.lon, () => { const m = state.markers.get(ev.id); if (m?.isPopupOpen()) m.setPopupContent(popupHtml(state.events.get(ev.id) || ev)); }) : '';
    return `<div class="pop"><button class="link share" data-share="${esc(ev.id)}" title="Copy a link to this event">link</button><h3>${esc(ev.headline)}</h3><div class="meta"><b>${esc(CAT_LABEL[ev.category] || ev.category)}</b> · sev ${ev.severity} · ${esc(placeStr(ev))} · ${ago(ev.lastUpdate)}${ev.status !== 'new' ? ` · <b>${ev.status}</b>` : ''}${ev.archived ? ' · <b>archived</b>' : ''}</div><p>${esc(ev.summary || '')}</p>${tnow ? `<div class="tnow">${tnow}</div>` : ''}${upds}<div class="src">${srcs}</div></div>`;
  }
  // Shareable link: /e/<id> opens the map on that event (served with title tags for link previews).
  const shareUrl = (id) => `${location.origin}/e/${encodeURIComponent(id)}`;
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-share]'); if (!b) return;
    const url = shareUrl(b.dataset.share);
    (navigator.clipboard?.writeText(url) || Promise.reject()).then(() => { b.textContent = 'copied'; setTimeout(() => { b.textContent = 'link'; }, 1500); }).catch(() => { prompt('Link to this event', url); });
  });

  const pendingPins = new Set();
  map.on('moveend', () => { map.getContainer().classList.remove('map-moving'); for (const id of pendingPins) { const ev = state.events.get(id); if (ev) upsertMarker(ev); } pendingPins.clear(); });
  function upsertMarker(ev) {
    if (map.getContainer().classList.contains('map-moving')) { pendingPins.add(ev.id); return; }
    let m = state.markers.get(ev.id);
    if (ev.lat == null || ev.lon == null || !visible(ev)) { if (m) { m.remove(); state.markers.delete(ev.id); } return; }
    const iconKey = JSON.stringify([ev.category, sizeFor(ev), glyph(ev), isFresh(ev), state.activeId === ev.id]);
    if (!m) {
      const icon = iconFor(ev);
      m = new NewsPin([ev.lat, ev.lon], { renderer: pinRenderer, icon, radius: icon.size / 2, weight: 2, bubblingMouseEvents: false }).addTo(map);
      m.bindPopup(() => popupHtml(state.events.get(ev.id) || ev), { maxWidth: 380, autoPanPadding: [40, 60] });
      m.on('click', () => setActive(ev.id, { scroll: true }));
      state.markers.set(ev.id, m);
    } else {
      const pos = m.getLatLng();
      if (pos.lat !== ev.lat || pos.lng !== ev.lon) m.setLatLng([ev.lat, ev.lon]);
      if (m._newsIconKey !== iconKey) m.setIcon(iconFor(ev));
      if (m.isPopupOpen()) m.setPopupContent(popupHtml(ev));
    }
    m.setZIndexOffset(ev.severity * 100 + (isFresh(ev) ? 1000 : 0));
    m._newsIconKey = iconKey;
  }

  map.on('movestart zoomstart', () => map.getContainer().classList.add('map-moving'));
  map.on('moveend zoomend', () => map.getContainer().classList.remove('map-moving'));

  // ---- Filters ----
  function visible(ev) {
    if (!state.cats.has(ev.category)) return false;
    if (ev.severity < state.minSev) return false;
    // Archived events show only in the "older" window, or when opened by link.
    if (state.archive ? !ev.archived : (ev.archived ? state.hours !== Infinity : Date.parse(ev.lastUpdate) < Date.now() - state.hours * 3600_000)) return false;
    if (state.search && !state.archive) {
      const q = state.search.toLowerCase();
      const hay = `${ev.headline} ${ev.summary} ${ev.place} ${ev.country} ${ev.sources.map((s) => s.name + ' ' + s.title + ' ' + (s.titleEn || '')).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }
  function applyFilters() { for (const ev of state.events.values()) upsertMarker(ev); renderFeed(); renderLegend(); updateCount(); }
  function updateCount() { $('#feedMeta').textContent = String([...state.events.values()].filter(visible).length); }

  // ---- Feed ----
  const feedList = $('#feedList');
  const sorted = () => [...state.events.values()].filter(visible).sort((a, b) => Date.parse(b.lastUpdate) - Date.parse(a.lastUpdate));

  function itemHtml(ev) {
    const pips = [1, 2, 3, 4, 5].map((i) => `<i class="${i <= ev.severity ? 'on' : ''}"></i>`).join('');
    const badge = ev.status === 'confirmed' ? '<span class="badge confirmed">confirmed</span>' : ev.status === 'developing' ? '<span class="badge developing">developing</span>' : '';
    const nopin = ev.lat == null ? '<span class="badge nopin">no pin</span>' : '';
    const watch = watchMatch(ev) ? '<span class="badge watch">watch</span>' : '';
    const archived = ev.archived ? `<span class="badge archived" title="From the archive">${esc(String(ev.firstSeen).slice(0, 10))}</span>` : '';
    const n = ev.sourceCount || 1;
    const kinds = new Set(ev.sources.map((s) => s.kind).filter(Boolean));
    const official = kinds.has('government') || kinds.has('military') ? `<span class="badge official" title="${esc([...new Set(ev.sources.filter((s) => s.kind && s.kind !== 'state-media').map((s) => `${s.name} (${s.country || ''})`))].join(', '))}">official</span>` : kinds.has('state-media') ? `<span class="badge state" title="${esc([...new Set(ev.sources.filter((s) => s.kind === 'state-media').map((s) => `${s.name} (${s.country || ''})`))].join(', '))}">state media</span>` : '';
    return `<div class="h">${esc(ev.headline)}</div><div class="m"><span class="cat"><i class="gl">${glyph(ev)}</i>${esc(CAT_LABEL[ev.category] || ev.category)}</span><span class="sevpips">${pips}</span><span>${ago(ev.lastUpdate)}</span><span class="dotsep">·</span><span>${esc(placeStr(ev))}</span><span class="dotsep">·</span><span>${n} source${n === 1 ? '' : 's'}</span>${badge}${official}${watch}${nopin}${archived}</div><div class="s">${esc(ev.summary || '')}${ev.sources[0] ? ` <a href="${esc(ev.sources[0].url)}" target="_blank" rel="noopener">${esc(ev.sources[0].name)} ↗</a>` : ''}</div>`;
  }

  // While the user is scrolled down, brand-new events are held back (counted in the "N new" pill) so the list
  // does not jump under them. Scrolling back to the top, or clicking the pill, releases them.
  const held = new Set();
  const isScrolled = () => feedList.scrollTop > 60;
  function releaseHeld() { held.clear(); $('#newBanner').classList.add('hidden'); renderFeed(); }

  let feedPending = false;
  map.on('moveend', () => { if (feedPending) { feedPending = false; renderFeed(); } });
  function renderFeed() {
    if (map.getContainer().classList.contains('map-moving')) { feedPending = true; return; }
    const list = sorted().filter((ev) => !held.has(ev.id));
    updateCount();
    if (!list.length) { feedList.innerHTML = `<div class="empty">${state.archive ? (state.search ? 'Nothing in the archive matches.' : 'The archive is empty so far: events move there after 72 hours.') : `Nothing yet. ${state.events.size ? 'Try widening the filters.' : 'Feeds are being polled; first items usually land within a minute.'}`}</div>`; return; }
    const existing = new Map([...feedList.children].map((el) => [el.dataset.id, el]));
    const keep = new Set(list.map(ev => ev.id));
    for (const el of [...feedList.children]) if (!keep.has(el.dataset.id)) el.remove();
    let cursor = feedList.firstElementChild;
    for (const ev of list) {
      let el = existing.get(ev.id);
      if (!el) { el = document.createElement('div'); el.className = 'item'; el.dataset.id = ev.id; el.addEventListener('click', () => focusEvent(ev.id)); }
      const v = `${ev.lastUpdate}|${ev.headline}|${ev.sourceCount}|${ev.status}|${watchMatch(ev) ? 'w' : ''}`;
      if (el.dataset.v !== v) { el.innerHTML = itemHtml(ev); el.dataset.v = v; }
      el.style.setProperty('--c', color(ev.category));
      el.classList.toggle('active', ev.id === state.activeId);
      if (el !== cursor) feedList.insertBefore(el, cursor);
      cursor = el.nextElementSibling;
    }
  }

  function focusEvent(id) {
    const ev = state.events.get(id); if (!ev) return;
    setActive(id);
    if (mq.matches && sheet.mode === 'full') setSheet('peek'); // show the map when picking from the sheet on a phone
    if (ev.lat != null) {
      map.flyTo([ev.lat, ev.lon], Math.max(map.getZoom(), ev.precision === 'city' ? 7 : ev.precision === 'region' ? 5 : 4), { duration: .8 });
      setTimeout(() => state.markers.get(id)?.openPopup(), 850);
    }
  }
  function setActive(id, { scroll = false } = {}) {
    const prev = state.activeId; state.activeId = id;
    for (const i of [prev, id]) { const e = state.events.get(i); if (e) upsertMarker(e); }
    renderFeed();
    if (scroll) feedList.querySelector(`[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  // ---- Legend ----
  function renderLegend() {
    const counts = {}; for (const ev of state.events.values()) if (Date.parse(ev.lastUpdate) >= Date.now() - state.hours * 3600_000) counts[ev.category] = (counts[ev.category] || 0) + 1;
    $('#legendItems').innerHTML = CATS.map((c) => `<div class="lg ${state.cats.has(c) ? '' : 'off'}" data-cat="${c}" style="--c:${color(c)}" title="${CAT_LABEL[c]}: click to toggle, shift-click to show only this"><i class="lgi">${glyphSvg(CAT_ICON[c])}</i><span class="lbl">${CAT_LABEL[c]}</span><span class="n">${counts[c] || ''}</span></div>`).join('');
  }
  $('#legendItems').addEventListener('click', (e) => {
    const el = e.target.closest('.lg'); if (!el) return;
    const c = el.dataset.cat;
    if (e.shiftKey) state.cats = new Set([c]); else state.cats.has(c) ? state.cats.delete(c) : state.cats.add(c);
    ls.set('nm.cats', JSON.stringify([...state.cats])); applyFilters();
  });
  $('#legendAll').onclick = () => { state.cats = new Set(CATS); ls.set('nm.cats', JSON.stringify(CATS)); applyFilters(); };
  $('#legendNone').onclick = () => { state.cats = new Set(); ls.set('nm.cats', '[]'); applyFilters(); };
  // The Layers panel floats above map popups; if a popup opens under it, pan the map just enough to clear it.
  function clearLegend(popup) {
    const p = popup?.getElement(); if (!p || !popup.isOpen()) return;
    const a = p.getBoundingClientRect(), b = $('#legend').getBoundingClientRect();
    if (a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom) return;
    const dx = b.right + 12 - a.left, dy = a.bottom + 12 - b.top;
    const mapRight = $('#map').getBoundingClientRect().right;
    const okX = a.right + dx <= mapRight - 8, okY = a.top - dy >= 8; // stay clear of the feed panel and the top edge
    map.panBy(okX && (dx <= dy || !okY) ? [-dx, 0] : okY ? [0, dy] : [-dx, 0]);
  }
  map.on('popupopen', (e) => setTimeout(() => clearLegend(e.popup), 320));
  map.on('zoomend', () => setTimeout(() => clearLegend(map._popup), 450));
  const legend = $('#legend');
  legend.classList.toggle('collapsed', ls.get('nm.legend') === 'collapsed' || (ls.get('nm.legend') == null && mq.matches)); // phones start collapsed
  $('#legendToggle').onclick = () => { legend.classList.toggle('collapsed'); ls.set('nm.legend', legend.classList.contains('collapsed') ? 'collapsed' : 'open'); };

  // ---- Watch list ----
  // Comma-separated terms matched against headline, summary, place, country and category; "sev:N" matches anything at
  // severity N or above. A hit gets a toast whatever its severity, a badge in the feed, and (opt-in) a desktop
  // notification. Stored in the browser only.
  const watch = { terms: [], minSev: 0, notify: ls.get('nm.watchNotify') === 'on' };
  function parseWatch(s) {
    watch.terms = []; watch.minSev = 0;
    for (const raw of String(s || '').split(',')) {
      const t = raw.trim().toLowerCase(); if (!t) continue;
      const m = t.match(/^sev(?:erity)?\s*[:>=]+\s*([1-5])$/); if (m) { watch.minSev = Number(m[1]); continue; }
      watch.terms.push(t);
    }
  }
  function watchMatch(ev) {
    if (!watch.terms.length && !watch.minSev) return false;
    if (watch.minSev && ev.severity >= watch.minSev) return true;
    if (!watch.terms.length) return false;
    const hay = `${ev.headline} ${ev.summary || ''} ${ev.place || ''} ${ev.country || ''} ${ev.category}`.toLowerCase();
    return watch.terms.some((t) => hay.includes(t));
  }
  const watchInput = $('#watchTerms'), watchNotify = $('#watchNotify');
  watchInput.value = ls.get('nm.watch', ''); parseWatch(watchInput.value);
  watchNotify.checked = watch.notify && 'Notification' in window && Notification.permission === 'granted';
  let wt; watchInput.oninput = () => { clearTimeout(wt); wt = setTimeout(() => { ls.set('nm.watch', watchInput.value); parseWatch(watchInput.value); for (const el of feedList.children) el.dataset.v = ''; renderFeed(); }, 250); };
  watchNotify.onchange = async () => {
    if (watchNotify.checked) {
      if (!('Notification' in window)) { watchNotify.checked = false; return; }
      const p = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
      watchNotify.checked = p === 'granted';
    }
    watch.notify = watchNotify.checked; ls.set('nm.watchNotify', watch.notify ? 'on' : 'off');
  };
  function notifyWatch(ev) {
    if (!watch.notify || !('Notification' in window) || Notification.permission !== 'granted' || !document.hidden) return;
    try { const n = new Notification(ev.headline, { body: `${CAT_LABEL[ev.category]} · sev ${ev.severity} · ${placeStr(ev)}`, tag: ev.id, icon: '/icons/apple-touch-icon.png' }); n.onclick = () => { window.focus(); focusEvent(ev.id); n.close(); }; } catch { /* not allowed here */ }
  }

  // ---- Toasts / title ----
  function toast(ev, watched = false) {
    const el = document.createElement('div'); el.className = `toast${watched ? ' watch' : ''}`; el.style.setProperty('--c', color(ev.category));
    el.innerHTML = `<div class="t"><i class="gl">${glyph(ev)}</i>${watched ? 'Watch · ' : ''}${esc(CAT_LABEL[ev.category])} · sev ${ev.severity} · ${esc(placeStr(ev))}</div>${esc(ev.headline)}`;
    el.onclick = () => { focusEvent(ev.id); el.remove(); };
    $('#toast').prepend(el); setTimeout(() => el.remove(), watched ? 15000 : 9000);
    while ($('#toast').children.length > 4) $('#toast').lastChild.remove();
  }
  function updateTitle() { document.title = state.unseen && document.hidden ? `(${state.unseen}) News` : 'News'; }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { state.unseen = 0; updateTitle(); } });

  // ---- Data ----
  function ingest(ev, { announce = false } = {}) {
    const prev = state.events.get(ev.id);
    state.events.set(ev.id, ev);
    upsertMarker(ev);
    if (announce && !prev && visible(ev)) {
      if (document.hidden) { state.unseen++; updateTitle(); }
      const watched = watchMatch(ev);
      if (watched) { toast(ev, true); notifyWatch(ev); }
      else if (ev.severity >= 3) toast(ev);
      if (isScrolled()) { held.add(ev.id); $('#newCount').textContent = held.size; $('#newBanner').classList.remove('hidden'); }
      else setTimeout(() => feedList.querySelector(`[data-id="${CSS.escape(ev.id)}"]`)?.classList.add('new'), 0);
    }
  }

  async function loadEvents() {
    const r = await fetch(`/api/events?hours=${Math.max(state.hours, 24)}`); const j = await r.json();
    for (const ev of j.events) ingest(ev);
    renderFeed(); renderLegend();
  }
  // "older" window: the search box queries the archive on the server (events that aged out of the live store).
  let archiveSeq = 0;
  async function loadArchive() {
    const seq = ++archiveSeq;
    for (const [id, ev] of state.events) if (ev.archived) { state.events.delete(id); state.markers.get(id)?.remove(); state.markers.delete(id); }
    feedList.innerHTML = '<div class="empty">Searching the archive…</div>';
    const r = await fetch(`/api/archive?q=${encodeURIComponent(state.search)}&limit=300`); const j = await r.json();
    if (seq !== archiveSeq) return;
    for (const ev of j.events) { ev.archived = true; if (!state.events.has(ev.id)) ingest(ev); }
    applyFilters();
  }
  // /e/<id> or ?e=<id>: open on that event once the live set is in; fall back to the archive.
  async function openLinked() {
    const id = location.pathname.match(/^\/e\/([^/]+)/)?.[1] || new URLSearchParams(location.search).get('e');
    if (!id) return;
    const decoded = decodeURIComponent(id);
    if (!state.events.has(decoded)) {
      try { const j = await (await fetch(`/api/archive?id=${encodeURIComponent(decoded)}&limit=1`)).json(); const ev = j.events[0]; if (ev) { ev.archived = true; state.hours = Infinity; ingest(ev); } } catch { /* offline */ }
    }
    const ev = state.events.get(decoded); if (!ev) return;
    if (ev.archived) { for (const el of feedList.children) el.dataset.v = ''; }
    setTimeout(() => { focusEvent(decoded); setActive(decoded, { scroll: true }); }, 300);
  }

  function connect() {
    const es = new EventSource('/api/stream');
    es.onopen = () => $('#liveDot').classList.add('hidden');
    es.onerror = () => $('#liveDot').classList.remove('hidden');
    es.addEventListener('event.new', (e) => { ingest(JSON.parse(e.data), { announce: true }); renderFeed(); renderLegend(); });
    es.addEventListener('event.update', (e) => { ingest(JSON.parse(e.data)); renderFeed(); });
    es.addEventListener('event.remove', (e) => { const { id } = JSON.parse(e.data); state.events.delete(id); state.markers.get(id)?.remove(); state.markers.delete(id); held.delete(id); renderFeed(); renderLegend(); updateCount(); });
    es.addEventListener('status', (e) => renderStatus(JSON.parse(e.data)));
  }

  function renderStatus(s) {
    state.lastStatus = s;
    // The top bar only speaks up when triage is degraded; normal operation is silent.
    const warn = $('#aiWarn');
    if (s.triage.mode === 'claude') warn.classList.add('hidden');
    else if (s.triage.mode === 'backoff') { warn.textContent = `AI paused · ${s.triage.label || 'API error'}`; warn.title = `${s.triage.reason}. Pins are placed by keywords meanwhile.`; warn.classList.remove('hidden'); }
    else { warn.textContent = s.hasKey ? 'AI key rejected' : 'AI off · keyword mode'; warn.title = `${s.triage.reason}. Set ANTHROPIC_API_KEY in .env and restart.`; warn.classList.remove('hidden'); }
  }

  // ---- Controls ----
  $('#window').onchange = (e) => {
    state.archive = e.target.value === 'archive';
    if (state.archive) { state.hours = Infinity; loadArchive(); return; }
    state.hours = Number(e.target.value);
    for (const [id, ev] of state.events) if (ev.archived) { state.events.delete(id); state.markers.get(id)?.remove(); state.markers.delete(id); }
    if (state.hours > 24) loadEvents().then(applyFilters); else applyFilters();
  };
  $('#minSev').oninput = (e) => { state.minSev = Number(e.target.value); $('#minSevVal').textContent = state.minSev; applyFilters(); };
  let st; $('#search').oninput = (e) => { clearTimeout(st); st = setTimeout(() => { state.search = e.target.value.trim(); if (state.archive) loadArchive(); else applyFilters(); }, state.archive ? 400 : 150); };
  $('#newBanner').onclick = () => { feedList.scrollTo({ top: 0, behavior: 'smooth' }); releaseHeld(); };
  feedList.addEventListener('scroll', () => { if (!isScrolled() && held.size) releaseHeld(); }, { passive: true });

  // ---- Ask the desk ----
  const con = $('#console'), conLog = $('#conLog'), conText = $('#conText'), conSend = $('#conSend');
  const history = [];
  let asking = false;
  // The console is behind a login (ADMIN_PASSWORD in .env) because every question spends tokens.
  let authState = null, pendingQ = null;
  async function checkAuth() { try { authState = await (await fetch('/api/me')).json(); } catch { authState = { enabled: false, authed: false }; } renderGate(); }
  const OAUTH_ICON = {
    google: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M21.6 12.2c0-.7-.1-1.4-.2-2H12v3.9h5.4a4.6 4.6 0 0 1-2 3v2.5h3.2c1.9-1.7 3-4.3 3-7.4z"/><path fill="#34A853" d="M12 22c2.7 0 5-.9 6.6-2.4l-3.2-2.5c-.9.6-2 1-3.4 1-2.6 0-4.8-1.8-5.6-4.1H3.1v2.6A10 10 0 0 0 12 22z"/><path fill="#FBBC05" d="M6.4 14a6 6 0 0 1 0-3.9V7.5H3.1a10 10 0 0 0 0 9z"/><path fill="#EA4335" d="M12 6c1.5 0 2.8.5 3.8 1.5l2.9-2.9A10 10 0 0 0 3.1 7.5L6.4 10C7.2 7.8 9.4 6 12 6z"/></svg>',
    github: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 1.8a10.2 10.2 0 0 0-3.2 19.9c.5.1.7-.2.7-.5v-1.9c-2.8.6-3.4-1.2-3.4-1.2-.5-1.2-1.1-1.5-1.1-1.5-.9-.6.1-.6.1-.6 1 .1 1.6 1 1.6 1 .9 1.6 2.4 1.1 3 .9.1-.7.4-1.1.6-1.4-2.3-.3-4.7-1.1-4.7-5a4 4 0 0 1 1-2.8c-.1-.2-.5-1.3.1-2.7 0 0 .9-.3 2.8 1a9.7 9.7 0 0 1 5.2 0c1.9-1.3 2.8-1 2.8-1 .6 1.4.2 2.5.1 2.7a4 4 0 0 1 1 2.8c0 3.9-2.4 4.7-4.7 5 .4.3.7.9.7 1.9v2.8c0 .3.2.6.7.5A10.2 10.2 0 0 0 12 1.8z"/></svg>',
  };
  const oauthButtons = (providers, next) => providers.map((p) => `<a class="btn oauth ${p}" href="/auth/${p}?next=${encodeURIComponent(next)}">${OAUTH_ICON[p] || ''}<span>Continue with ${p === 'google' ? 'Google' : 'GitHub'}</span></a>`).join('');
  function renderGate() {
    if (!authState) return;
    const gate = $('#conGate'), form = $('#conForm'), prov = authState.providers || [];
    $('#conOut').classList.toggle('hidden', !authState.authed);
    con.classList.toggle('gated', !authState.authed);
    if (authState.authed) {
      gate.classList.add('hidden'); form.classList.remove('hidden'); conText.focus();
      if (pendingQ) { const q = pendingQ; pendingQ = null; ask(q); }
    } else {
      gate.classList.remove('hidden'); form.classList.add('hidden');
      $('#gateOauth').innerHTML = oauthButtons(prov, '/#ask');
      $('#gateForm').classList.toggle('hidden', !authState.password);
      $('#gateOr').classList.toggle('hidden', !(prov.length && authState.password));
      $('#gateNote').textContent = authState.enabled ? (pendingQ ? 'Sign in to send that question.' : '') : 'Set ADMIN_PASSWORD or an OAuth client in .env and restart to enable Ask.';
      if (authState.password && !mq.matches) $('#gatePw').focus();
    }
  }
  $('#conOut').onclick = async () => { await fetch('/api/logout', { method: 'POST' }); authState = { ...authState, authed: false, user: null }; renderGate(); };
  // Coming back from an OAuth redirect lands on /#ask: open the console straight away.
  if (location.hash === '#ask') { history.replaceState(null, '', location.pathname); setTimeout(openConsole, 0); }
  $('#gateForm').onsubmit = async (e) => {
    e.preventDefault();
    const err = $('#gateErr'); err.textContent = '';
    const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: $('#gatePw').value }) });
    if (r.ok) { $('#gatePw').value = ''; authState = { enabled: true, authed: true }; renderGate(); }
    else { const j = await r.json().catch(() => ({})); err.textContent = j.error || 'Login failed'; }
  };
  function openConsole() { con.classList.remove('hidden'); $('#askBtn').classList.add('on'); updateConSub(); if (!authState) checkAuth(); else renderGate(); }
  function closeConsole() { con.classList.add('hidden'); $('#askBtn').classList.remove('on'); }
  function updateConSub() { $('#conSub').textContent = `${sorted().length} events · last ${state.hours}h`; }
  $('#askBtn').onclick = () => con.classList.contains('hidden') ? openConsole() : closeConsole();
  $('#conClose').onclick = closeConsole;
  $('#conClear').onclick = () => { history.length = 0; conLog.querySelectorAll('.msg').forEach((m) => m.remove()); conLog.querySelector('.con-intro')?.classList.remove('hidden'); $('#conClear').classList.add('hidden'); };
  $('#conClear').classList.add('hidden');
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) { e.preventDefault(); openConsole(); }
    if (e.key === 'Escape' && !con.classList.contains('hidden')) closeConsole();
  });
  conLog.addEventListener('click', (e) => { const b = e.target.closest('[data-q]'); if (b) ask(b.dataset.q); });
  conText.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#conForm').requestSubmit(); } });
  conText.addEventListener('input', () => { conText.style.height = 'auto'; conText.style.height = Math.min(140, conText.scrollHeight) + 'px'; });
  $('#conForm').onsubmit = (e) => { e.preventDefault(); const q = conText.value.trim(); if (q) { conText.value = ''; conText.style.height = 'auto'; ask(q); } };

  function addMsg(role, html) {
    conLog.querySelector('.con-intro')?.classList.add('hidden'); $('#conClear').classList.remove('hidden');
    const el = document.createElement('div'); el.className = `msg ${role}`; el.innerHTML = html;
    conLog.appendChild(el); conLog.scrollTop = conLog.scrollHeight; return el;
  }
  async function ask(q) {
    if (asking) return;
    asking = true; conSend.disabled = true;
    history.push({ role: 'user', content: q });
    addMsg('user', esc(q));
    const el = addMsg('assistant', `<div class="wait"><span class="cursor"></span>Reading ${sorted().length} events…</div>`);
    let text = '', trailer = null;
    try {
      const r = await fetch('/api/ask', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: history, hours: state.hours }) });
      if (r.status === 401) { authState = { enabled: true, authed: false }; pendingQ = q; el.remove(); history.pop(); asking = false; conSend.disabled = false; renderGate(); return; }
      if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
      const reader = r.body.getReader(), dec = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        text += dec.decode(value, { stream: true });
        // The server ends with a record separator and a JSON trailer (what the answer cost).
        const rs = text.indexOf('\u001e');
        if (rs >= 0) { try { trailer = JSON.parse(text.slice(rs + 1)); } catch { /* partial */ } text = text.slice(0, rs); }
        el.innerHTML = md(text) + '<span class="cursor"></span>';
        if (conLog.scrollHeight - conLog.scrollTop - conLog.clientHeight < 120) conLog.scrollTop = conLog.scrollHeight;
      }
      el.innerHTML = md(text) + answerFoot(trailer);
      el.querySelector('[data-copy]')?.addEventListener('click', (e) => { navigator.clipboard?.writeText(text).then(() => { e.target.textContent = 'copied'; setTimeout(() => { e.target.textContent = 'copy'; }, 1500); }); });
      history.push({ role: 'assistant', content: text });
    } catch (err) {
      el.innerHTML = md(text) + `<div class="err">Request failed: ${esc(err.message)}</div>`;
      history.pop();
    } finally { asking = false; conSend.disabled = false; conText.focus(); }
  }
  // Footer under an answer: model, tokens, estimated cost, time, copy.
  function answerFoot(t) {
    if (!t) return '';
    const name = String(t.model || '').replace('claude-', '').replace(/-(\d)-(\d)$/, ' $1.$2');
    const tok = (t.in || 0) + (t.read || 0) + (t.write || 0);
    const cost = t.cost == null ? '' : t.cost < 0.005 ? '<$0.01' : `$${t.cost.toFixed(2)}`;
    const cached = t.read ? ` (${Math.round(100 * t.read / tok)}% cached)` : '';
    return `<div class="foot"><span>${esc(name)}</span><span>${esc(fmt(tok))} in${cached} · ${esc(fmt(t.out || 0))} out${cost ? ` · ~${cost}` : ''}</span><span>${(t.ms / 1000).toFixed(1)} s</span><button class="link" data-copy>copy</button></div>`;
  }
  // Minimal, safe markdown: headers, bold, italics, inline code, bullet and numbered lists, paragraphs.
  function md(src) {
    const lines = esc(src).split('\n'); const out = []; let inList = null;
    const inline = (s) => s.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/(^|[\s(])\*([^*\n]+?)\*(?=[\s).,;:!?]|$)/g, '$1<i>$2</i>').replace(/`([^`]+)`/g, '<code>$1</code>');
    const close = () => { if (inList) { out.push(`</${inList}>`); inList = null; } };
    for (const raw of lines) {
      const l = raw.trimEnd();
      const li = l.match(/^\s*[-*•]\s+(.*)/), ol = l.match(/^\s*\d+[.)]\s+(.*)/);
      if (li || ol) { const tag = li ? 'ul' : 'ol'; if (inList !== tag) { close(); out.push(`<${tag}>`); inList = tag; } out.push(`<li>${inline((li || ol)[1])}</li>`); continue; }
      close();
      const h = l.match(/^(#{1,3})\s+(.*)/);
      if (h) { out.push(`<h4>${inline(h[2])}</h4>`); continue; }
      if (!l.trim()) continue;
      out.push(`<p>${inline(l)}</p>`);
    }
    close();
    return out.join('');
  }

  // ---- Helpers ----
  function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function ago(iso) { const d = (Date.now() - Date.parse(iso)) / 1000; if (d < 60) return 'just now'; if (d < 3600) return `${Math.floor(d / 60)}m ago`; if (d < 86400) return `${Math.floor(d / 3600)}h ago`; return `${Math.floor(d / 86400)}d ago`; }
  function fmt(n) { n = Number(n || 0); return n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n); }
  function placeStr(ev) { const parts = [ev.place, ev.country && ev.country !== ev.place ? ev.country : '']; const s = parts.filter(Boolean).join(', '); return s || (ev.precision === 'global' ? 'Global' : 'Location unknown'); }

  // Refresh relative times, freshness pulses, and time-window expiry every 30 s.
  setInterval(() => { for (const ev of state.events.values()) upsertMarker(ev); for (const el of feedList.children) el.dataset.v = ''; renderFeed(); if (!con.classList.contains('hidden')) updateConSub(); }, 30_000);

  loadEvents().then(connect).catch((e) => { console.error(e); connect(); }).then(openLinked);
  // Small surface for add-on modules (traffic.js).
  window.NewsMap = { map, $, esc, ls, fmt, ago, events: state.events, focusEvent, glyphSvg, isPhone: () => mq.matches, setSheet, lite, pinCount: () => state.markers.size, redrawPins: () => { pinRenderer._redrawBounds = null; pinRenderer._redraw(); }, askDesk: (q) => { openConsole(); if (authState?.authed) ask(q); else { pendingQ = q; renderGate(); } } };
})();
