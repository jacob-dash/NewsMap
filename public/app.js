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

  // ---- Desktop layout: drag the feed's left edge to resize it (double-click resets to the fluid default) ----
  const resizer = $('#feedResizer');
  const feedW = { px: Number(ls.get('nm.feedW', '')) || 0 };
  function applyFeedW() {
    const root = document.documentElement.style;
    if (mq.matches || !feedW.px) root.removeProperty('--feed-w');
    else root.setProperty('--feed-w', Math.round(Math.min(Math.max(feedW.px, 280), innerWidth * 0.6)) + 'px');
  }
  let rdrag = null, rraf = 0;
  resizer.addEventListener('pointerdown', (e) => { rdrag = { x: e.clientX, w: $('#feed').offsetWidth }; resizer.classList.add('on'); document.body.classList.add('feed-resizing'); try { resizer.setPointerCapture(e.pointerId); } catch { /* synthetic events */ } });
  resizer.addEventListener('pointermove', (e) => {
    if (!rdrag) return;
    feedW.px = rdrag.w + (rdrag.x - e.clientX); applyFeedW();
    if (!rraf) rraf = requestAnimationFrame(() => { rraf = 0; map.invalidateSize({ pan: false }); });
  });
  const endResize = () => { if (!rdrag) return; rdrag = null; resizer.classList.remove('on'); document.body.classList.remove('feed-resizing'); ls.set('nm.feedW', String(Math.round(feedW.px))); map.invalidateSize(); fitMinZoom(); };
  resizer.addEventListener('pointerup', endResize); resizer.addEventListener('pointercancel', endResize);
  resizer.addEventListener('dblclick', () => { feedW.px = 0; ls.set('nm.feedW', ''); applyFeedW(); map.invalidateSize(); fitMinZoom(); });
  mq.addEventListener('change', applyFeedW);
  window.addEventListener('resize', applyFeedW);
  applyFeedW();

  // ---- Glyphs ----
  // Stroke icons on a 24x24 grid. Each event gets one from its wording (earthquake, drone, ship, protest...) and falls
  // back to its category, so the map reads at a glance instead of as coloured circles.
  // Filled silhouettes where the shape allows it (they survive 11 px far better than thin strokes); strokes only for
  // line-like symbols (waves, seismograph, spiral, crosshair).
  // Icons are from Lucide (lucide.dev, ISC licence): one consistent line set at 2 px, round caps. The same drawing is
  // used on the map pins (rasterised white on the category colour, slightly heavier stroke), in the feed, in toasts
  // and in the Layers panel, so a symbol means the same thing everywhere.
  const ICONS = {
    dot: '<circle cx="12" cy="12" r="3.5"/>',
    swords: '<polyline points="14.5 17.5 3 6 3 3 6 3 17.5 14.5"/><line x1="13" x2="19" y1="19" y2="13"/><line x1="16" x2="20" y1="16" y2="20"/><line x1="19" x2="21" y1="21" y2="19"/><polyline points="14.5 6.5 18 3 21 3 21 6 17.5 9.5"/><line x1="5" x2="9" y1="14" y2="18"/><line x1="7" x2="4" y1="17" y2="20"/><line x1="3" x2="5" y1="19" y2="21"/>',
    burst: '<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>',
    crosshair: '<circle cx="12" cy="12" r="10"/><line x1="22" x2="18" y1="12" y2="12"/><line x1="6" x2="2" y1="12" y2="12"/><line x1="12" x2="12" y1="6" y2="2"/><line x1="12" x2="12" y1="22" y2="18"/>',
    missile: '<path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/><path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/><path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0"/><path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/>',
    jet: '<path d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2z"/>',
    ship: '<path d="M12 10.189V14"/><path d="M12 2v3"/><path d="M19 13V7a2 2 0 0 0-2-2H7a2 2 0 0 0-2 2v6"/><path d="M19.38 20A11.6 11.6 0 0 0 21 14l-8.188-3.639a2 2 0 0 0-1.624 0L3 14a11.6 11.6 0 0 0 2.81 7.76"/><path d="M2 21c.6.5 1.2 1 2.5 1 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1s1.2 1 2.5 1c2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1"/>',
    bomb: '<circle cx="11" cy="13" r="9"/><path d="M14.35 4.65 16.3 2.7a2.41 2.41 0 0 1 3.4 0l1.6 1.6a2.4 2.4 0 0 1 0 3.4l-1.95 1.95"/><path d="m22 2-1.5 1.5"/>',
    waves: '<path d="M2 6c.6.5 1.2 1 2.5 1C7 7 7 5 9.5 5c2.6 0 2.4 2 5 2 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1"/><path d="M2 12c.6.5 1.2 1 2.5 1 2.5 0 2.5-2 5-2 2.6 0 2.4 2 5 2 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1"/><path d="M2 18c.6.5 1.2 1 2.5 1 2.5 0 2.5-2 5-2 2.6 0 2.4 2 5 2 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1"/>',
    quake: '<path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"/>',
    flame: '<path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/>',
    storm: '<path d="M21 4H3"/><path d="M18 8H6"/><path d="M19 12H9"/><path d="M16 16h-6"/><path d="M11 20H9"/>',
    warning: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
    megaphone: '<path d="m3 11 18-5v12L3 14v-3z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/>',
    building: '<line x1="3" x2="21" y1="22" y2="22"/><line x1="6" x2="6" y1="18" y2="11"/><line x1="10" x2="10" y1="18" y2="11"/><line x1="14" x2="14" y1="18" y2="11"/><line x1="18" x2="18" y1="18" y2="11"/><polygon points="12 2 20 7 4 7"/>',
    ballot: '<path d="m9 12 2 2 4-4"/><path d="M5 7c0-1.1.9-2 2-2h10a2 2 0 0 1 2 2v12H5V7Z"/><path d="M22 19H2"/>',
    shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>',
    gavel: '<path d="m14.5 12.5-8 8a2.119 2.119 0 1 1-3-3l8-8"/><path d="m16 16 6-6"/><path d="m8 8 6-6"/><path d="m9 7 8 8"/><path d="m21 11-8-8"/>',
    cross: '<path d="M11 2a2 2 0 0 0-2 2v5H4a2 2 0 0 0-2 2v2c0 1.1.9 2 2 2h5v5c0 1.1.9 2 2 2h2a2 2 0 0 0 2-2v-5h5a2 2 0 0 0 2-2v-2a2 2 0 0 0-2-2h-5V4a2 2 0 0 0-2-2h-2z"/>',
    virus: '<circle cx="12" cy="12" r="4"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2.1 2.1M16.9 16.9 19 19M19 5l-2.1 2.1M7.1 16.9 5 19"/>',
    chart: '<polyline points="22 7 13.5 15.5 8.5 10.5 2 17"/><polyline points="16 7 22 7 22 13"/>',
    train: '<path d="M8 3.1V7a4 4 0 0 0 8 0V3.1"/><path d="m9 15-1-1"/><path d="m15 15 1-1"/><path d="M9 19c-2.8 0-5-2.2-5-5v-4a8 8 0 0 1 16 0v4c0 2.8-2.2 5-5 5Z"/><path d="m8 19-2 3"/><path d="m16 19 2 3"/>',
    nuclear: '<path d="M12 12h.01"/><path d="M7.5 4.2c-.3-.5-.9-.7-1.3-.4C3.9 5.5 2.3 8.1 2 11c-.1.5.4 1 1 1h5c0-1.5.8-2.8 2-3.4-1.1-1.9-2-3.5-2.5-4.4z"/><path d="M21 12c.6 0 1-.4 1-1-.3-2.9-1.8-5.5-4.1-7.1-.4-.3-1.1-.2-1.3.3-.6.9-1.5 2.5-2.6 4.3 1.2.7 2 2 2 3.5h5z"/><path d="M7.5 19.8c-.3.5-.1 1.1.4 1.3 2.6 1.2 5.6 1.2 8.2 0 .5-.2.7-.8.4-1.3-.5-.9-1.4-2.5-2.5-4.3-1.2.7-2.8.7-4 0-1.1 1.8-2 3.4-2.5 4.3z"/>',
    music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
    nightlife: '<path d="M8 22h8"/><path d="M12 11v11"/><path d="m19 3-7 8-7-8Z"/>',
    radar: '<path d="M19.07 4.93A10 10 0 0 0 6.99 3.34"/><path d="M4 6h.01"/><path d="M2.29 9.62A10 10 0 1 0 21.31 8.35"/><path d="M16.24 7.76A6 6 0 1 0 8.23 16.67"/><path d="M12 18h.01"/><path d="M17.99 11.66A6 6 0 0 1 15.77 16.67"/><circle cx="12" cy="12" r="2"/><path d="m13.41 10.59 5.66-5.66"/>',
  };
  const CAT_ICON = { conflict: 'swords', terror: 'bomb', disaster: 'waves', accident: 'warning', unrest: 'megaphone', politics: 'building', security: 'shield', crime: 'gavel', health: 'cross', economy: 'chart', other: 'dot' };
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
  const glyphSvg = (k) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[k] || ICONS.dot}</svg>`;
  // Layer rows in the panel: categories by name, plus the other layers' symbols.
  const LAYER_ICON = { air: 'jet', mil: 'radar', sea: 'ship' };
  const legendIcon = (k) => glyphSvg(CAT_ICON[k] || LAYER_ICON[k] || k);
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
        const svg = icon.glyph.replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" ').replace('stroke-width="2"', 'stroke-width="2.75"').replaceAll('currentColor', '#fff');
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
      }
      if (sp.ready) ctx.drawImage(sp.canvas, p.x - r * .66, p.y - r * .66, r * 1.32, r * 1.32);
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
    return `<div class="pop"><button class="link share" data-share="${esc(ev.id)}" title="Copy a link to this event">link</button>${ev.sources.length + ev.updates.length >= 3 ? `<button class="link share" data-story="${esc(ev.id)}" title="Every report and update on this story, in order">timeline</button>` : ''}<h3>${esc(ev.headline)}</h3><div class="meta"><b>${esc(CAT_LABEL[ev.category] || ev.category)}</b> · sev ${ev.severity} · ${esc(placeStr(ev))} · ${ago(ev.lastUpdate)}${ev.status !== 'new' ? ` · <b>${ev.status}</b>` : ''}${ev.archived ? ' · <b>archived</b>' : ''}</div><p>${esc(ev.summary || '')}</p>${tnow ? `<div class="tnow">${tnow}</div>` : ''}${upds}<div class="src">${srcs}</div></div>`;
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
  function updateCount() { $('#feedMeta').textContent = String([...state.events.values()].filter((ev) => visible(ev) && inPlace(ev)).length); }

  // ---- Feed ----
  const feedList = $('#feedList');
  const sorted = () => [...state.events.values()].filter((ev) => visible(ev) && inPlace(ev)).sort((a, b) => Date.parse(b.lastUpdate) - Date.parse(a.lastUpdate));

  function itemHtml(ev) {
    const pips = [1, 2, 3, 4, 5].map((i) => `<i class="${i <= ev.severity ? 'on' : ''}"></i>`).join('');
    const badge = ev.status === 'confirmed' ? '<span class="badge confirmed">confirmed</span>' : ev.status === 'developing' ? '<span class="badge developing">developing</span>' : '';
    const nopin = ev.lat == null ? '<span class="badge nopin">no pin</span>' : '';
    const archived = ev.archived ? `<span class="badge archived" title="From the archive">${esc(String(ev.firstSeen).slice(0, 10))}</span>` : '';
    const n = ev.sourceCount || 1;
    const kinds = new Set(ev.sources.map((s) => s.kind).filter(Boolean));
    const official = kinds.has('government') || kinds.has('military') ? `<span class="badge official" title="${esc([...new Set(ev.sources.filter((s) => s.kind && s.kind !== 'state-media').map((s) => `${s.name} (${s.country || ''})`))].join(', '))}">official</span>` : kinds.has('state-media') ? `<span class="badge state" title="${esc([...new Set(ev.sources.filter((s) => s.kind === 'state-media').map((s) => `${s.name} (${s.country || ''})`))].join(', '))}">state media</span>` : '';
    return `<div class="h">${esc(ev.headline)}</div><div class="m"><span class="cat"><i class="gl">${glyph(ev)}</i>${esc(CAT_LABEL[ev.category] || ev.category)}</span><span class="sevpips">${pips}</span><span>${ago(ev.lastUpdate)}</span><span class="dotsep">·</span><span>${esc(placeStr(ev))}</span><span class="dotsep">·</span><span>${n} source${n === 1 ? '' : 's'}</span>${badge}${official}${nopin}${archived}</div><div class="s">${esc(ev.summary || '')}${ev.sources[0] ? ` <a href="${esc(ev.sources[0].url)}" target="_blank" rel="noopener">${esc(ev.sources[0].name)} ↗</a>` : ''}</div>`;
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
      const v = `${ev.lastUpdate}|${ev.headline}|${ev.sourceCount}|${ev.status}`;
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
    $('#legendItems').innerHTML = CATS.map((c) => `<div class="lg ${state.cats.has(c) ? '' : 'off'}" data-cat="${c}" style="--c:${color(c)}" title="${CAT_LABEL[c]}: click to toggle, shift-click to show only this"><i class="lgi">${legendIcon(c)}</i><span class="lbl">${CAT_LABEL[c]}</span><span class="n">${counts[c] || ''}</span></div>`).join('');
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

  // ---- Toasts / title ----
  function toast(ev) {
    const el = document.createElement('div'); el.className = 'toast'; el.style.setProperty('--c', color(ev.category));
    el.innerHTML = `<div class="t"><i class="gl">${glyph(ev)}</i>${esc(CAT_LABEL[ev.category])} · sev ${ev.severity} · ${esc(placeStr(ev))}</div>${esc(ev.headline)}`;
    el.onclick = () => { focusEvent(ev.id); el.remove(); };
    $('#toast').prepend(el); setTimeout(() => el.remove(), 9000);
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
      if (ev.severity >= 3) toast(ev);
      if (isScrolled()) { held.add(ev.id); $('#newCount').textContent = held.size; $('#newBanner').classList.remove('hidden'); }
      else setTimeout(() => feedList.querySelector(`[data-id="${CSS.escape(ev.id)}"]`)?.classList.add('new'), 0);
    }
  }

  // ---- Staying live ----
  // The page keeps itself current, so it never needs a manual refresh: the stream is reopened when it dies or goes
  // quiet (sleep, a server restart), what was missed is fetched again, and a new build of the page or an expired
  // gateway check reloads the page by itself.
  function reloadOnce() {
    try { if (Date.now() - Number(sessionStorage.getItem('nm.reloadAt') || 0) < 60_000) return false; sessionStorage.setItem('nm.reloadAt', String(Date.now())); } catch { /* reload anyway */ }
    location.reload(); return true;
  }
  // An HTML answer where JSON was expected is the gateway asking for its browser check again. Only a page load can
  // pass it, and only when the server itself is up (the health check is let through), or the reload would strand
  // the window on an error page.
  let gatewayCheck = 0;
  async function gatewayBlocked() {
    if (Date.now() - gatewayCheck < 15_000) return; gatewayCheck = Date.now();
    try { const r = await fetch('/api/health', { cache: 'no-store' }); const j = await r.json(); if (typeof j.uptimeSec === 'number') reloadOnce(); } catch { /* server down: keep retrying quietly */ }
  }
  async function getJSON(url) {
    const r = await fetch(url, { cache: 'no-store' });
    if (/text\/html/i.test(r.headers.get('content-type') || '')) { gatewayBlocked(); throw new Error('not JSON'); }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }
  function dropEvent(id) { state.events.delete(id); state.markers.get(id)?.remove(); state.markers.delete(id); held.delete(id); }

  async function loadEvents({ prune = false } = {}) {
    const j = await getJSON(`/api/events?hours=${Math.max(state.hours, 24)}`);
    const seen = new Set();
    for (const ev of j.events) { seen.add(ev.id); ingest(ev); }
    // After a gap, events the server dropped meanwhile go too.
    if (prune) for (const [id, ev] of state.events) if (!ev.archived && !seen.has(id)) dropEvent(id);
    renderFeed(); renderLegend(); if (prune) updateCount();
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

  let es = null, lastBeat = Date.now(), retryMs = 2000, retryTimer = 0, needSync = false, syncing = false, syncTimer = 0, build = null, staleBuild = false;
  // Catch up after a gap: the events, then the sign-in state, then the add-on modules (they listen for nm:live).
  // Keeps trying until it works; a gateway check in the way is noticed by getJSON, which reloads the page.
  function resync() {
    clearTimeout(syncTimer); if (syncing) return; syncing = true;
    loadEvents({ prune: !state.archive }).then(() => { syncing = false; if (authState) checkAuth(); document.dispatchEvent(new CustomEvent('nm:live')); })
      .catch(() => { syncing = false; syncTimer = setTimeout(resync, 5000); });
  }
  function connect() {
    clearTimeout(retryTimer); es?.close();
    const mine = es = new EventSource('/api/stream'); lastBeat = Date.now();
    const on = (type, fn) => mine.addEventListener(type, (e) => { lastBeat = Date.now(); fn(JSON.parse(e.data)); });
    mine.onopen = () => { retryMs = 2000; lastBeat = Date.now(); $('#liveDot').classList.add('hidden'); if (needSync) { needSync = false; resync(); } };
    mine.onerror = () => {
      if (mine !== es) return;
      $('#liveDot').classList.remove('hidden'); needSync = true;
      // The browser retries a dropped stream by itself, but gives up for good on an error answer (a restart behind the gateway).
      if (mine.readyState === EventSource.CLOSED) { clearTimeout(retryTimer); retryTimer = setTimeout(() => { connect(); resync(); }, retryMs); retryMs = Math.min(retryMs * 1.7, 30_000); }
    };
    on('event.new', (ev) => { ingest(ev, { announce: true }); renderFeed(); renderLegend(); });
    on('event.update', (ev) => { ingest(ev); renderFeed(); });
    on('event.remove', ({ id }) => { dropEvent(id); renderFeed(); renderLegend(); updateCount(); });
    on('status', (s) => { renderStatus(s); if (s.build) { if (build === null) build = s.build; else if (s.build !== build) staleBuild = true; } });
  }
  // The server sends a status line every 5 s. Silence means the connection died without saying so (sleep, a network change).
  setInterval(() => { if (es && Date.now() - lastBeat > 40_000) { needSync = true; connect(); } }, 10_000);
  // A newer page is on the server: load it once nothing is open or being typed.
  const idle = () => !document.querySelector('.an-modal:not(.hidden)') && con.classList.contains('hidden') && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
  setInterval(() => { if (staleBuild && idle()) reloadOnce(); }, 4000);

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
  const gateCaptcha = window.NewsCaptcha($('#gateForm'));
  async function checkAuth() { try { authState = await (await fetch('/api/me')).json(); } catch { authState = { enabled: false, authed: false }; } renderGate(); }
  const OAUTH_ICON = {
    google: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M21.6 12.2c0-.7-.1-1.4-.2-2H12v3.9h5.4a4.6 4.6 0 0 1-2 3v2.5h3.2c1.9-1.7 3-4.3 3-7.4z"/><path fill="#34A853" d="M12 22c2.7 0 5-.9 6.6-2.4l-3.2-2.5c-.9.6-2 1-3.4 1-2.6 0-4.8-1.8-5.6-4.1H3.1v2.6A10 10 0 0 0 12 22z"/><path fill="#FBBC05" d="M6.4 14a6 6 0 0 1 0-3.9V7.5H3.1a10 10 0 0 0 0 9z"/><path fill="#EA4335" d="M12 6c1.5 0 2.8.5 3.8 1.5l2.9-2.9A10 10 0 0 0 3.1 7.5L6.4 10C7.2 7.8 9.4 6 12 6z"/></svg>',
    github: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 1.8a10.2 10.2 0 0 0-3.2 19.9c.5.1.7-.2.7-.5v-1.9c-2.8.6-3.4-1.2-3.4-1.2-.5-1.2-1.1-1.5-1.1-1.5-.9-.6.1-.6.1-.6 1 .1 1.6 1 1.6 1 .9 1.6 2.4 1.1 3 .9.1-.7.4-1.1.6-1.4-2.3-.3-4.7-1.1-4.7-5a4 4 0 0 1 1-2.8c-.1-.2-.5-1.3.1-2.7 0 0 .9-.3 2.8 1a9.7 9.7 0 0 1 5.2 0c1.9-1.3 2.8-1 2.8-1 .6 1.4.2 2.5.1 2.7a4 4 0 0 1 1 2.8c0 3.9-2.4 4.7-4.7 5 .4.3.7.9.7 1.9v2.8c0 .3.2.6.7.5A10.2 10.2 0 0 0 12 1.8z"/></svg>',
  };
  const oauthButtons = (providers, next) => providers.map((p) => `<a class="btn oauth ${p}" href="/auth/${p}?next=${encodeURIComponent(next)}">${OAUTH_ICON[p] || ''}<span>Continue with ${p === 'google' ? 'Google' : 'GitHub'}</span></a>`).join('');
  function renderGate() {
    if (!authState) return;
    document.dispatchEvent(new CustomEvent('nm:auth', { detail: { authed: Boolean(authState.authed) } }));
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
      if (authState.password) gateCaptcha.ensure();
      $('#gateOr').classList.toggle('hidden', !(prov.length && authState.password));
      $('#gateNote').textContent = authState.enabled ? (pendingQ ? 'Sign in to send that question.' : '') : 'Set ADMIN_PASSWORD or an OAuth client in .env and restart to enable Ask.';
      if (authState.password && !mq.matches) $('#gatePw').focus();
    }
  }
  $('#conOut').onclick = async () => {
    try {
      const r = await fetch('/api/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (!r.ok) throw new Error('Sign-out failed');
      authState = { ...authState, authed: false, user: null }; renderGate();
    } catch { $('#conSub').textContent = 'Could not sign out. Please try again.'; }
  };
  // Coming back from an OAuth redirect lands on /#ask: open the console straight away.
  if (location.hash === '#ask') { history.replaceState(null, '', location.pathname); setTimeout(openConsole, 0); }
  $('#gateForm').onsubmit = async (e) => {
    e.preventDefault();
    const err = $('#gateErr'); err.textContent = '';
    const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: $('#gatePw').value, ...gateCaptcha.value() }) });
    if (r.ok) { $('#gatePw').value = ''; authState = { enabled: true, authed: true }; renderGate(); }
    else { const j = await r.json().catch(() => ({})); err.textContent = j.error || 'Login failed'; await gateCaptcha.refresh(); }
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
      if (r.status === 401) { authState = null; pendingQ = q; el.remove(); history.pop(); asking = false; conSend.disabled = false; await checkAuth(); return; }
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


  // ---- Saved places: a named map view; while one is active the feed lists only what happened inside it ----
  let places = []; try { places = JSON.parse(ls.get('nm.places', '[]')) || []; } catch { places = []; }
  state.place = places.find((p) => p.name === ls.get('nm.place', '')) || null;
  function inPlace(ev) {
    const p = state.place; if (!p) return true;
    if (ev.precision === 'global' || !Number.isFinite(ev.lat) || !Number.isFinite(ev.lon)) return false;
    const [w, s, e, n] = p.bbox;
    return ev.lat >= s && ev.lat <= n && (w <= e ? ev.lon >= w && ev.lon <= e : ev.lon >= w || ev.lon <= e);
  }
  const placeBtn = $('#placeBtn'), placeMenu = $('#placeMenu');
  function renderPlaces() {
    placeBtn.classList.toggle('on', Boolean(state.place)); $('#placeName').textContent = state.place ? state.place.name : '';
    placeMenu.innerHTML = `${state.place ? '<div class="row" data-place="-1"><span>Everywhere</span></div>' : ''}${places.map((p, i) => `<div class="row${state.place?.name === p.name ? ' on' : ''}" data-place="${i}"><span>${esc(p.name)}</span><button class="link" type="button" data-del="${i}">remove</button></div>`).join('') || '<div class="note">Move the map to a region, name it, and its feed is one click away.</div>'}
      <form id="placeForm" autocomplete="off"><input id="placeInput" placeholder="Name this view" maxlength="40" required /><button class="btn sm" type="submit">Save</button></form>`;
  }
  function setPlace(p, { fly = true } = {}) {
    state.place = p; ls.set('nm.place', p ? p.name : '');
    if (p && fly) map.fitBounds([[p.bbox[1], p.bbox[0]], [p.bbox[3], p.bbox[2]]]);
    renderPlaces(); feedList.scrollTop = 0; renderFeed();
  }
  const savePlaces = () => ls.set('nm.places', JSON.stringify(places));
  placeBtn.onclick = (e) => { e.stopPropagation(); placeMenu.classList.toggle('hidden'); if (!placeMenu.classList.contains('hidden')) renderPlaces(); };
  placeMenu.addEventListener('click', (e) => {
    e.stopPropagation();
    const del = e.target.closest('[data-del]');
    if (del) { const [gone] = places.splice(Number(del.dataset.del), 1); savePlaces(); if (state.place?.name === gone?.name) setPlace(null); else renderPlaces(); return; }
    const row = e.target.closest('[data-place]'); if (!row) return;
    setPlace(Number(row.dataset.place) < 0 ? null : places[Number(row.dataset.place)]); placeMenu.classList.add('hidden');
  });
  placeMenu.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = $('#placeInput').value.trim().slice(0, 40); if (!name) return;
    const b = map.getBounds(), clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const p = { name, bbox: [clamp(b.getWest(), -180, 180), clamp(b.getSouth(), -90, 90), clamp(b.getEast(), -180, 180), clamp(b.getNorth(), -90, 90)].map((v) => Math.round(v * 1000) / 1000) };
    places = places.filter((x) => x.name !== name).concat(p).slice(-30); savePlaces();
    setPlace(p, { fly: false }); placeMenu.classList.add('hidden');
  });
  document.addEventListener('click', () => placeMenu.classList.add('hidden'));
  renderPlaces();

  // ---- Morning brief: one short summary a day, written by the server (see server/digest.js) ----
  const brief = $('#brief'), briefBtn = $('#briefBtn');
  let digest = null, briefOpen = false, briefNote = '';
  function renderBrief() {
    const d = digest?.digest;
    briefBtn.classList.toggle('hidden', !digest?.enabled && !d);
    briefBtn.classList.toggle('on', briefOpen);
    brief.classList.toggle('hidden', !briefOpen);
    if (!briefOpen) return;
    const when = d ? new Date(d.at).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' }) : '';
    brief.innerHTML = `<div class="brief-h"><b>Morning brief</b><span>${d ? `${esc(when)} · ${d.events} events` : ''}</span><button class="link" type="button" id="briefRefresh" title="Write a new brief now (signed-in only)">refresh</button><button class="icon xs" type="button" id="briefClose" aria-label="Close"><svg viewBox="0 0 24 24"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg></button></div>
      <div class="brief-b">${d ? md(d.text) : `<p>The first brief is written after ${String(digest?.hour ?? 7).padStart(2, '0')}:00.</p>`}${briefNote ? `<p class="err">${esc(briefNote)}</p>` : ''}</div>`;
    $('#briefClose').onclick = () => { briefOpen = false; if (d) ls.set('nm.briefSeen', d.at); renderBrief(); };
    $('#briefRefresh').onclick = async (e) => {
      e.target.disabled = true; e.target.textContent = 'writing…'; briefNote = '';
      try { const r = await fetch('/api/digest/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); const j = await r.json().catch(() => ({})); if (r.ok) digest = j; else briefNote = r.status === 401 ? 'Sign in to write a new brief.' : j.error || 'Could not write a brief.'; }
      catch { briefNote = 'Could not reach the server.'; }
      renderBrief();
    };
  }
  async function loadDigest() {
    try { const r = await fetch('/api/digest'); if (!r.ok) return; digest = await r.json(); } catch { return; }
    if (digest.digest && ls.get('nm.briefSeen', '') !== digest.digest.at && Date.now() - Date.parse(digest.digest.at) < 18 * 3600_000) briefOpen = true; // a new brief opens itself once
    renderBrief();
  }
  briefBtn.onclick = () => { briefOpen = !briefOpen; if (!briefOpen && digest?.digest) ls.set('nm.briefSeen', digest.digest.at); renderBrief(); };
  loadDigest(); setInterval(loadDigest, 30 * 60_000);

  // ---- Story timeline: every report and update on one event, oldest first ----
  const storyModal = $('#storyModal'), storyCard = $('#storyCard');
  function closeStory() { storyModal.classList.add('hidden'); storyCard.innerHTML = ''; }
  function openStory(id) {
    const ev = state.events.get(id); if (!ev) return;
    const rows = [...ev.sources.map((src) => ({ ts: src.ts, src })), ...ev.updates.map((upd) => ({ ts: upd.ts, upd }))].filter((r) => r.ts && !Number.isNaN(Date.parse(r.ts))).sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
    const when = (iso) => new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    let lastDay = '';
    const body = rows.map((r) => {
      const day = new Date(r.ts).toDateString(), head = day !== lastDay ? `<div class="tl-day">${esc(new Date(r.ts).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' }))}</div>` : ''; lastDay = day;
      const time = `<time title="${esc(when(r.ts))}">${esc(new Date(r.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}</time>`;
      if (r.upd) return `${head}<div class="tl-row upd">${time}<div><b>${esc(r.upd.headline)}</b>${r.upd.summary ? `<p>${esc(r.upd.summary)}</p>` : ''}<span class="by">update · ${esc(r.upd.source || '')}</span></div></div>`;
      const title = esc(r.src.titleEn || r.src.title || r.src.name);
      return `${head}<div class="tl-row">${time}<div>${r.src.url ? `<a href="${esc(r.src.url)}" target="_blank" rel="noopener">${title}</a>` : `<span>${title}</span>`}<span class="by">${r.src.kind ? `${esc(r.src.kind === 'state-media' ? 'state media' : r.src.kind)} · ` : ''}${esc(r.src.name)}</span></div></div>`;
    }).join('');
    storyCard.style.setProperty('--c', color(ev.category));
    storyCard.innerHTML = `<button class="icon close" id="storyClose" aria-label="Close"><svg viewBox="0 0 24 24"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg></button>
      <div class="bd"><h3>${esc(ev.headline)}</h3><div class="sub">${esc(CAT_LABEL[ev.category] || ev.category)} · ${esc(placeStr(ev))} · first reported ${rows.length ? esc(when(rows[0].ts)) : ''} · ${ev.sourceCount} source${ev.sourceCount === 1 ? '' : 's'}${ev.updates.length ? ` · ${ev.updates.length} update${ev.updates.length === 1 ? '' : 's'}` : ''}</div>
      ${ev.summary ? `<p class="desc">${esc(ev.summary)}</p>` : ''}<div class="tl">${body}</div></div>`;
    $('#storyClose').onclick = closeStory;
    storyModal.classList.remove('hidden');
  }
  document.addEventListener('click', (e) => { const b = e.target.closest('[data-story]'); if (b) openStory(b.dataset.story); });
  storyModal.addEventListener('click', (e) => { if (e.target === storyModal) closeStory(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !storyModal.classList.contains('hidden')) { e.stopPropagation(); closeStory(); } }, true);

  loadEvents().catch((e) => { console.error(e); resync(); }).then(connect).then(openLinked);
  // Small surface for add-on modules (traffic.js).
  window.NewsMap = { map, $, esc, ls, fmt, ago, events: state.events, focusEvent, glyphSvg, legendIcon, isPhone: () => mq.matches, setSheet, lite, pinCount: () => state.markers.size, redrawPins: () => { pinRenderer._redrawBounds = null; pinRenderer._redraw(); }, askDesk: (q) => { openConsole(); if (authState?.authed) ask(q); else { pendingQ = q; renderGate(); } } };
})();
