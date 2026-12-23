/* NewsMap front-end: Leaflet dark map + SSE live feed. No build step. */
(() => {
  const CATS = ['conflict', 'terror', 'disaster', 'accident', 'unrest', 'politics', 'security', 'crime', 'health', 'economy', 'other'];
  const CAT_LABEL = { conflict: 'Conflict', terror: 'Terror', disaster: 'Disaster', accident: 'Accident', unrest: 'Unrest', politics: 'Politics', security: 'Security', crime: 'Crime', health: 'Health', economy: 'Economy', other: 'Other' };
  const palette = new Map();
  const color = (c) => { const key = CATS.includes(c) ? c : 'other'; if (!palette.has(key)) palette.set(key, getComputedStyle(document.documentElement).getPropertyValue(`--${key}`).trim()); return palette.get(key); };
  const $ = (s) => document.querySelector(s);
  const ls = { get: (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch { return d; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} } };

  const state = {
    events: new Map(), markers: new Map(), activeId: null, hours: 24, minSev: Math.min(5, Math.max(1, Number(ls.get('nm.minSev', '3')) || 3)), search: '', archive: false,
    cats: new Set(JSON.parse(ls.get('nm.cats', 'null')) || CATS), unseen: 0, lastStatus: null,
  };

  // ---- Map ----
  // Attribution is shown in the small © badge (bottom-left) instead of Leaflet's bar.
  const map = L.map('map', { zoomControl: true, worldCopyJump: true, minZoom: 1, zoomSnap: 1, zoomAnimation: false, fadeAnimation: false, markerZoomAnimation: false, attributionControl: false, maxBounds: [[-85, -1e4], [85, 1e4]], maxBoundsViscosity: 1 }).setView([25, 15], 3);
  // A small local overview stays visible while detailed network tiles arrive after a jump.
  const overviewPane = map.createPane('worldOverview');
  overviewPane.style.zIndex = '150'; overviewPane.style.pointerEvents = 'none';
  L.imageOverlay('/map/world-dark.jpg', [[-85.05112878, -180], [85.05112878, 180]], { pane: 'worldOverview', interactive: false }).addTo(map);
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

  // ---- Phone layout: the feed is a bottom sheet (min / peek / full) ----
  // Portrait phones and tablets, and any very narrow window. A phone held sideways keeps the side panel: a sheet would
  // leave the map a strip. Keep in step with the matching @media rule in style.css.
  const mq = matchMedia('(max-width: 900px) and (orientation: portrait), (max-width: 560px)');
  const feedEl = $('#feed'), mapEl = $('#map');
  const sheet = { mode: ls.get('nm.sheet', 'peek') };
  const MODES = ['min', 'peek', 'full'];
  if (!MODES.includes(sheet.mode)) sheet.mode = 'peek';
  let sheetTimer = 0;
  function applySheet() {
    document.body.classList.toggle('sheet-full', mq.matches && sheet.mode === 'full');
    document.body.classList.toggle('sheet-min', mq.matches && sheet.mode === 'min');
    clearTimeout(sheetTimer);
    sheetTimer = setTimeout(() => { map.invalidateSize(); fitMinZoom(); }, 330);
  }
  function setSheet(mode) { sheet.mode = mode; ls.set('nm.sheet', mode); applySheet(); }
  // List-only mode (phones, off by default): the feed fills the screen, the map is hidden, and picking a headline opens
  // its summary in place instead of flying the map there. The toggle sits just left of the schedule button, which
  // schedule.js adds later, so it is placed once every script has run.
  const listOnly = { on: ls.get('nm.listOnly', 'off') === 'on' };
  const listBtn = document.createElement('button');
  listBtn.id = 'listOnlyBtn'; listBtn.type = 'button'; listBtn.className = 'icon xs list-toggle';
  listBtn.title = 'List only: show just the live feed, full screen'; listBtn.setAttribute('aria-label', 'List only');
  listBtn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1.2"/><circle cx="4.5" cy="12" r="1.2"/><circle cx="4.5" cy="18" r="1.2"/></svg>';
  const isListOnly = () => listOnly.on && mq.matches;
  function applyListOnly() {
    document.body.classList.toggle('list-only', isListOnly());
    listBtn.classList.toggle('on', listOnly.on); listBtn.setAttribute('aria-pressed', String(listOnly.on));
    if (!isListOnly()) { clearTimeout(sheetTimer); sheetTimer = setTimeout(() => { map.invalidateSize(); fitMinZoom(); }, 60); }
  }
  listBtn.addEventListener('click', () => { listOnly.on = !listOnly.on; ls.set('nm.listOnly', listOnly.on ? 'on' : 'off'); applyListOnly(); });
  addEventListener('DOMContentLoaded', () => { const acts = $('.feed-acts'), sched = $('#mapScheduleBtn'); if (sched) sched.before(listBtn); else acts?.prepend(listBtn); });
  mq.addEventListener('change', applyListOnly);
  applyListOnly();
  // Snap heights in px, read from the CSS so the two never drift apart.
  function sheetHeights() {
    const probe = document.createElement('div');
    probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;width:0';
    document.body.appendChild(probe);
    const out = {};
    for (const m of MODES) { probe.style.height = `var(--sheet-h-${m})`; out[m] = probe.offsetHeight; }
    probe.remove();
    return out;
  }
  // Drag the sheet by its handle or its header rows: it follows the finger, then settles on the nearest height, or on
  // the next one in the direction of a quick flick. A tap on the handle steps through the heights.
  const handle = $('#sheetHandle');
  const DRAG_ZONES = '#sheetHandle, .panel-tools, .feed-head';
  const INTERACTIVE = 'input, select, textarea, button:not(#sheetHandle), a, label, .place-menu';
  let drag = null;
  function dragStart(e, fromList) {
    if (!mq.matches || isListOnly() || drag || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const h = sheetHeights();
    drag = { id: e.pointerId, el: e.target, y0: e.clientY, h0: feedEl.offsetHeight, h, live: false, fromList, samples: [{ y: e.clientY, t: e.timeStamp }] };
  }
  function dragMove(e) {
    if (!drag || e.pointerId !== drag.id) return;
    const dy = e.clientY - drag.y0;
    if (!drag.live) {
      if (Math.abs(dy) < 6) return;
      drag.live = true;
      document.body.classList.add('sheet-dragging');
      mapEl.style.bottom = `${drag.h0}px`; // hold the map still underneath; it resizes once, when the sheet settles
      try { drag.el?.setPointerCapture?.(e.pointerId); } catch { /* synthetic events */ }
    }
    const lo = drag.h.min, hi = drag.h.full;
    let hpx = drag.h0 - dy;
    if (hpx > hi) hpx = hi + (hpx - hi) * 0.25; else if (hpx < lo) hpx = lo - (lo - hpx) * 0.25; // rubber band
    document.body.style.setProperty('--sheet-h', `${Math.round(hpx)}px`);
    drag.samples.push({ y: e.clientY, t: e.timeStamp });
    if (drag.samples.length > 5) drag.samples.shift();
  }
  function dragEnd(e, cancelled) {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag; drag = null;
    if (!d.live) { if (!cancelled && !d.fromList && e.target.closest?.('#sheetHandle')) setSheet(sheet.mode === 'min' ? 'peek' : sheet.mode === 'peek' ? 'full' : 'peek'); return; }
    const first = d.samples[0], last = d.samples[d.samples.length - 1];
    const v = (last.y - first.y) / Math.max(1, last.t - first.t); // px per ms, positive = downwards
    const hNow = d.h0 - (e.clientY - d.y0);
    let target;
    if (Math.abs(v) > 0.45) {
      const idx = MODES.indexOf(sheet.mode);
      const byH = MODES.reduce((best, m) => (Math.abs(d.h[m] - hNow) < Math.abs(d.h[best] - hNow) ? m : best), 'peek');
      const from = Math.abs(d.h[byH] - hNow) < 40 ? MODES.indexOf(byH) : idx;
      target = MODES[Math.min(2, Math.max(0, from + (v < 0 ? 1 : -1)))];
    } else {
      target = MODES.reduce((best, m) => (Math.abs(d.h[m] - hNow) < Math.abs(d.h[best] - hNow) ? m : best), 'peek');
    }
    document.body.classList.remove('sheet-dragging');
    document.body.style.removeProperty('--sheet-h');
    mapEl.style.removeProperty('bottom');
    setSheet(target);
  }
  feedEl.addEventListener('pointerdown', (e) => { const z = e.target.closest(DRAG_ZONES); if (z && (z === handle || !e.target.closest(INTERACTIVE))) dragStart(e, false); });
  window.addEventListener('pointermove', dragMove, { passive: true });
  window.addEventListener('pointerup', (e) => dragEnd(e, false));
  window.addEventListener('pointercancel', (e) => dragEnd(e, true));
  // Pulling down on the list once it is scrolled to the top lowers the sheet, as native sheets do.
  const feedListEl = $('#feedList');
  let pull = null;
  feedListEl.addEventListener('touchstart', (e) => { if (mq.matches && !isListOnly() && e.touches.length === 1 && feedListEl.scrollTop <= 0) pull = { y: e.touches[0].clientY, id: e.touches[0].identifier, on: false }; else pull = null; }, { passive: true });
  feedListEl.addEventListener('touchmove', (e) => {
    if (!pull) return;
    const t = [...e.touches].find((x) => x.identifier === pull.id); if (!t) return;
    const dy = t.clientY - pull.y;
    if (!pull.on) {
      if (dy < -4 || feedListEl.scrollTop > 0) { pull = null; return; } // scrolling the list up: leave it alone
      if (dy < 8) return;
      pull.on = true;
      dragStart({ pointerId: 'pull', clientY: pull.y, timeStamp: e.timeStamp, pointerType: 'touch', button: 0 }, true);
    }
    e.preventDefault();
    dragMove({ pointerId: 'pull', clientY: t.clientY, timeStamp: e.timeStamp, target: feedListEl });
  }, { passive: false });
  const endPull = (e, cancelled) => {
    if (!pull) return;
    const on = pull.on, id = pull.id; pull = null;
    if (!on) return;
    const t = [...e.changedTouches].find((x) => x.identifier === id);
    dragEnd({ pointerId: 'pull', clientY: t ? t.clientY : 0, timeStamp: e.timeStamp, target: feedListEl }, cancelled);
  };
  feedListEl.addEventListener('touchend', (e) => endPull(e, false));
  feedListEl.addEventListener('touchcancel', (e) => endPull(e, true));
  // Typing in the search box needs the list in view.
  $('#search').addEventListener('focus', () => { if (mq.matches && sheet.mode === 'min') setSheet('peek'); });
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
  // A shared 24px outline set, with simplified geometry for small map badges. Some paths are adapted from
  // Lucide (lucide.dev, ISC licence). Map, feed, notifications and layer controls use the same symbols.
  const ICONS = {
    dot: '<circle cx="12" cy="12" r="3.5"/>',
    swords: '<path d="m14 15 6-6V4h-5L9 10M10 15 4 9V4h5l6 6M3 15l6 6m6 0 6-6M6 18l-3 3m15-3 3 3"/>',
    burst: '<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>',
    crosshair: '<circle cx="12" cy="12" r="6.5"/><path d="M12 3v4m0 10v4M3 12h4m10 0h4"/><circle cx="12" cy="12" r="1" fill="currentColor" stroke="none"/>',
    missile: '<path d="m9 11 7-7 5-1-1 5-7 7-4-4ZM9 11H5l-2 4h6m4 0v6l4-2v-4M4 20l3-3"/>',
    jet: '<path d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2z"/>',
    ship: '<path d="M7 11V6h10v5M12 3v3m0 5v6M4 14l8-3 8 3-2 5H6l-2-5ZM3 21h18"/>',
    bomb: '<circle cx="10" cy="14" r="7"/><path d="m15 9 2-2-2-2-2 2m4-2 2-2m0 4h2M17 3V1"/>',
    waves: '<path d="M3 7c3-4 6 4 9 0s6 4 9 0M3 12c3-4 6 4 9 0s6 4 9 0M3 17c3-4 6 4 9 0s6 4 9 0"/>',
    quake: '<path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"/>',
    flame: '<path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/>',
    storm: '<path d="M21 4H3"/><path d="M18 8H6"/><path d="M19 12H9"/><path d="M16 16h-6"/><path d="M11 20H9"/>',
    warning: '<path d="m10.3 4-8 14a2 2 0 0 0 1.7 3h16a2 2 0 0 0 1.7-3l-8-14a2 2 0 0 0-3.4 0ZM12 9v4"/><circle cx="12" cy="17" r="1" fill="currentColor" stroke="none"/>',
    megaphone: '<path d="m3 11 18-5v12L3 14v-3z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/>',
    building: '<path d="m3 8 9-5 9 5H3Zm3 4v6m6-6v6m6-6v6M3 21h18"/>',
    ballot: '<path d="m9 12 2 2 4-4"/><path d="M5 7c0-1.1.9-2 2-2h10a2 2 0 0 1 2 2v12H5V7Z"/><path d="M22 19H2"/>',
    shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>',
    gavel: '<path d="m14.5 12.5-8 8a2.119 2.119 0 1 1-3-3l8-8"/><path d="m16 16 6-6"/><path d="m8 8 6-6"/><path d="m9 7 8 8"/><path d="m21 11-8-8"/>',
    cross: '<path d="M9 3h6v6h6v6h-6v6H9v-6H3V9h6V3Z"/>',
    virus: '<circle cx="12" cy="12" r="4"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2.1 2.1M16.9 16.9 19 19M19 5l-2.1 2.1M7.1 16.9 5 19"/>',
    chart: '<polyline points="22 7 13.5 15.5 8.5 10.5 2 17"/><polyline points="16 7 22 7 22 13"/>',
    train: '<rect x="5" y="3" width="14" height="15" rx="4"/><path d="M5 10h14m-9-7v7M8 18l-2 3m10-3 2 3M8 14h1m6 0h1"/>',
    nuclear: '<path d="M12 12h.01"/><path d="M7.5 4.2c-.3-.5-.9-.7-1.3-.4C3.9 5.5 2.3 8.1 2 11c-.1.5.4 1 1 1h5c0-1.5.8-2.8 2-3.4-1.1-1.9-2-3.5-2.5-4.4z"/><path d="M21 12c.6 0 1-.4 1-1-.3-2.9-1.8-5.5-4.1-7.1-.4-.3-1.1-.2-1.3.3-.6.9-1.5 2.5-2.6 4.3 1.2.7 2 2 2 3.5h5z"/><path d="M7.5 19.8c-.3.5-.1 1.1.4 1.3 2.6 1.2 5.6 1.2 8.2 0 .5-.2.7-.8.4-1.3-.5-.9-1.4-2.5-2.5-4.3-1.2.7-2.8.7-4 0-1.1 1.8-2 3.4-2.5 4.3z"/>',
    music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
    nightlife: '<path d="M8 22h8"/><path d="M12 11v11"/><path d="m19 3-7 8-7-8Z"/>',
    sports: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c-5 5-5 13 0 18m0-18c5 5 5 13 0 18"/>',
    arts: '<path d="M4 5h16v4a3 3 0 0 0 0 6v4H4v-4a3 3 0 0 0 0-6V5ZM9 5v2m0 4v2m0 4v2"/>',
    film: '<rect x="3" y="7" width="18" height="14" rx="2"/><path d="m3 7 17-4M7 6l2 3m4-4 2 3M3 12h18"/>',
    festival: '<path d="m3 20 9-17 9 17H3Zm6 0 3-7 3 7"/>',
    fair: '<path d="m3 10 2-6h14l2 6M3 10v3h18v-3M5 13v8h14v-8m-9 8v-5h4v5"/>',
    conference: '<rect x="3" y="3" width="18" height="13" rx="2"/><path d="M8 21l4-5 4 5M7 8h10m-10 4h6"/>',
    attraction: '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9L12 3Z"/>',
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
  const glyphSvg = (k) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[k] || ICONS.dot}</svg>`;
  // Layer rows in the panel: categories by name, plus the other layers' symbols.
  const LAYER_ICON = { air: 'jet', mil: 'radar', sea: 'ship' };
  const legendIcon = (k) => glyphSvg(CAT_ICON[k] || LAYER_ICON[k] || k);
  const glyph = (ev) => glyphSvg(iconKey(ev));

  // Pin diameter: severity sets the size, corroboration adds a little; zoomed out to a continent the pins shrink so
  // a busy region reads as a cluster rather than one blob.
  const zoomScale = () => { const z = map.getZoom(); return z <= 3 ? .72 : z <= 4 ? .84 : 1; };
  const sizeFor = (ev) => Math.round((18 + ev.severity * 1.6 + Math.min(2, (ev.sourceCount || 1) - 1)) * zoomScale());
  let lastScale = zoomScale();
  map.on('zoomend', () => { const s = zoomScale(); if (s !== lastScale) { lastScale = s; for (const ev of state.events.values()) upsertMarker(ev); } });
  const isFresh = (ev) => Date.now() - Date.parse(ev.firstSeen) < 15 * 60_000 || Date.now() - Date.parse(ev.lastUpdate) < 5 * 60_000;

  // News pins share one canvas rather than hundreds of animated DOM/SVG trees.
  const sprites = new Map(), SPRITE_PX = 64;
  const badgePath = (ctx, x, y, size, radius) => { ctx.beginPath(); ctx.roundRect(x, y, size, size, radius); };
  const pinRenderer = new (L.Canvas.extend({
    _updateNewsPin(layer) {
      if (!this._drawing || layer._empty()) return;
      const ctx = this._ctx, p = layer._point, icon = layer.options.icon, r = layer._radius;
      if (!icon) return;
      const x = p.x - r, y = p.y - r, size = r * 2, corner = size * .28;
      ctx.save();
      badgePath(ctx, x, y, size, corner);
      ctx.fillStyle = '#1c2027'; ctx.fill();
      ctx.globalAlpha = .13; ctx.fillStyle = icon.color; ctx.fill(); ctx.globalAlpha = 1;
      // A dark keyline separates overlapping badges; the fine category edge keeps each one legible.
      ctx.lineWidth = 3; ctx.strokeStyle = '#1c2027'; ctx.stroke();
      ctx.lineWidth = 1; ctx.globalAlpha = .7; ctx.strokeStyle = icon.color; ctx.stroke(); ctx.globalAlpha = 1;
      if (icon.active) {
        badgePath(ctx, x - 2.5, y - 2.5, size + 5, corner + 2.5);
        ctx.lineWidth = 1.5; ctx.strokeStyle = '#f1f5f9'; ctx.stroke();
      }
      // Glyphs are rasterised once into a small offscreen canvas: drawing an SVG <img> straight onto a canvas makes
      // Firefox re-rasterise the SVG on every call, which is most of the redraw cost there.
      const spriteKey = icon.color + icon.glyph;
      let sp = sprites.get(spriteKey);
      if (!sp) {
        sp = { ready: false, canvas: null }; sprites.set(spriteKey, sp);
        const img = new Image();
        img.onload = () => {
          const c = document.createElement('canvas'); c.width = c.height = SPRITE_PX;
          c.getContext('2d').drawImage(img, 0, 0, SPRITE_PX, SPRITE_PX); sp.canvas = c; sp.ready = true;
          if (!this._spriteFrame) this._spriteFrame = requestAnimationFrame(() => { this._spriteFrame = null; if (this._map) { this._redrawBounds = null; this._redraw(); } });
        };
        const svg = icon.glyph.replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" ').replaceAll('currentColor', icon.color);
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
      }
      if (sp.ready) ctx.drawImage(sp.canvas, p.x - r * .72, p.y - r * .72, r * 1.44, r * 1.44);
      // Recent updates get a small status dot, avoiding another ring in dense areas.
      if (icon.fresh) {
        ctx.beginPath(); ctx.arc(x + size - 1, y + 1, 2.2, 0, Math.PI * 2);
        ctx.fillStyle = icon.color; ctx.fill(); ctx.strokeStyle = '#1c2027'; ctx.lineWidth = 1.5; ctx.stroke();
      }
      ctx.restore();
    }
  }))({ padding: .25 });
  const NewsPin = L.CircleMarker.extend({
    // Include the square corners in hit testing and the selection frame in redraw bounds.
    _containsPoint(p) { const r = this._radius + this._clickTolerance(); return Math.abs(p.x - this._point.x) <= r && Math.abs(p.y - this._point.y) <= r; },
    _updateBounds() { const p = this._point, r = this._radius + 5; this._pxBounds = new L.Bounds([p.x - r, p.y - r], [p.x + r, p.y + r]); },
    _updatePath() { this._renderer._updateNewsPin(this); },
    setIcon(icon) { this.options.icon = icon; return this.setRadius(icon.size / 2); },
    setZIndexOffset(z) { if (this._newsZ !== z) { this._newsZ = z; if (this.options.icon?.active) this.bringToFront(); } return this; }
  });
  function iconFor(ev) {
    return { color: color(ev.category), size: sizeFor(ev), glyph: glyph(ev), fresh: isFresh(ev), active: state.activeId === ev.id };
  }

  function popupHtml(ev) {
    const srcs = ev.sources.slice().sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts)).slice(0, 8)
      .map((s) => `<a href="${safeUrl(s.url)}" target="_blank" rel="noopener"${s.titleEn ? ` title="${esc(s.title)}"` : ''}>${s.kind ? `<i class="src-kind ${s.kind}">${s.kind === 'state-media' ? 'state' : s.kind}</i> ` : ''}${esc(s.name)} · ${esc(s.titleEn || s.title)}</a>`).join('');
    const upds = ev.updates.slice(-4).reverse().map((u) => `<div class="upd"><span class="t">${ago(u.ts)} · ${esc(u.source)}</span><br>${esc(u.headline)}</div>`).join('');
    // Live traffic near the event (traffic.js fills this in asynchronously and re-renders the popup when ready).
    const tnow = ev.precision !== 'global' && window.NewsMap?.trafficNow ? window.NewsMap.trafficNow(ev.lat, ev.lon, () => { const m = state.markers.get(ev.id); if (m?.isPopupOpen()) m.setPopupContent(popupHtml(state.events.get(ev.id) || ev)); }) : '';
    return `<div class="pop"><button class="link share" data-share="${esc(ev.id)}" title="Copy a link to this event">link</button>${ev.partial || ev.sources.length + ev.updates.length >= 3 ? `<button class="link share" data-story="${esc(ev.id)}" title="Every report and update on this story, in order">timeline</button>` : ''}<button class="link share" data-similar="${esc(ev.id)}" title="Events like this one in the archive">similar</button><h3>${esc(ev.headline)}</h3><div class="meta"><b>${esc(CAT_LABEL[ev.category] || ev.category)}</b> · sev ${ev.severity} · ${esc(placeStr(ev))} · ${ago(ev.lastUpdate)}${ev.status !== 'new' ? ` · <b>${ev.status}</b>` : ''}${ev.archived ? ' · <b>archived</b>' : ''}</div>${ev.followsUp ? `<div class="meta">Follow-up to: ${esc(ev.followsUp.headline || 'an earlier story')}</div>` : ''}<p>${esc(ev.summary || '')}</p>${tnow ? `<div class="tnow">${tnow}</div>` : ''}${upds}<div class="src">${srcs}</div></div>`;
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
    // The filter box (public/filter.js): comma-separated alternatives, matched on the text and the hidden tags.
    if (state.search && !state.archive && !window.NewsFilter.matches(ev, window.NewsFilter.terms(state.search))) return false;
    return true;
  }
  function applyFilters() { for (const ev of state.events.values()) upsertMarker(ev); renderFeed(); renderLegend(); updateCount(); }
  function updateCount() { $('#feedMeta').textContent = String([...state.events.values()].filter((ev) => visible(ev) && inPlace(ev)).length); }

  // ---- Feed ----
  const feedList = $('#feedList');
  const sorted = () => [...state.events.values()].filter((ev) => visible(ev) && inPlace(ev)).sort((a, b) => (state.archive && state.search ? a.rank - b.rank : 0) || Date.parse(b.lastUpdate) - Date.parse(a.lastUpdate));

  function itemHtml(ev) {
    const pips = [1, 2, 3, 4, 5].map((i) => `<i class="${i <= ev.severity ? 'on' : ''}"></i>`).join('');
    const badge = ev.status === 'confirmed' ? '<span class="badge confirmed">confirmed</span>' : ev.status === 'developing' ? '<span class="badge developing">developing</span>' : '';
    const nopin = ev.lat == null ? '<span class="badge nopin">no pin</span>' : '';
    const archived = (ev.followsUp ? `<span class="badge followup" title="${esc(`Follow-up to an earlier story: ${ev.followsUp.headline || ''}`)}">follow-up</span>` : '') + (ev.archived ? `<span class="badge archived" title="From the archive">${esc(String(ev.firstSeen).slice(0, 10))}</span>` : '');
    const n = ev.sourceCount || 1;
    const kinds = new Set(ev.sources.map((s) => s.kind).filter(Boolean));
    const official = kinds.has('government') || kinds.has('military') ? `<span class="badge official" title="${esc([...new Set(ev.sources.filter((s) => s.kind && s.kind !== 'state-media').map((s) => `${s.name} (${s.country || ''})`))].join(', '))}">official</span>` : kinds.has('state-media') ? `<span class="badge state" title="${esc([...new Set(ev.sources.filter((s) => s.kind === 'state-media').map((s) => `${s.name} (${s.country || ''})`))].join(', '))}">state media</span>` : '';
    return `<div class="h">${esc(ev.headline)}</div><div class="m"><span class="cat"><i class="gl">${glyph(ev)}</i>${esc(CAT_LABEL[ev.category] || ev.category)}</span><span class="sevpips">${pips}</span><span>${ago(ev.lastUpdate)}</span><span class="dotsep">·</span><span>${esc(placeStr(ev))}</span><span class="dotsep">·</span><span>${n} source${n === 1 ? '' : 's'}</span>${badge}${official}${nopin}${archived}</div><div class="s">${esc(ev.summary || '')}${ev.sources[0] ? ` <a href="${safeUrl(ev.sources[0].url)}" target="_blank" rel="noopener">${esc(ev.sources[0].name)} ↗</a>` : ''}</div>`;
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
    const all = sorted(), list = held.size ? all.filter((ev) => !held.has(ev.id)) : all;
    $('#feedMeta').textContent = String(all.length); // the same number updateCount() gives, without a second pass
    if (!list.length) { feedList.innerHTML = `<div class="empty">${state.archive ? (state.search ? 'Nothing in the archive matches.' : 'The archive is empty so far: events move there after 72 hours.') : `Nothing yet. ${state.events.size ? 'Try widening the filters.' : 'Feeds are being polled; first items usually land within a minute.'}`}</div>`; return; }
    const existing = new Map([...feedList.children].map((el) => [el.dataset.id, el]));
    const keep = new Set(list.map(ev => ev.id));
    for (const el of [...feedList.children]) if (!keep.has(el.dataset.id)) el.remove();
    let cursor = feedList.firstElementChild;
    for (const ev of list) {
      let el = existing.get(ev.id);
      if (!el) { el = document.createElement('div'); el.className = 'item'; el.dataset.id = ev.id; el.addEventListener('click', () => focusEvent(ev.id)); }
      // Everything the row shows, the "5m ago" text included: a row is rebuilt when one of these changes and at no
      // other time, so the 30-second tick below no longer rebuilds every row in the list.
      const v = `${ago(ev.lastUpdate)}|${ev.lastUpdate}|${ev.lastSeen}|${ev.headline}|${ev.category}|${ev.severity}|${ev.status}|${ev.sourceCount}|${ev.sources.length}|${ev.place}|${ev.country}|${ev.precision}|${ev.lat == null}|${ev.archived}`;
      if (el.dataset.v !== v) { el.innerHTML = itemHtml(ev); el.dataset.v = v; }
      el.style.setProperty('--c', color(ev.category));
      el.classList.toggle('active', ev.id === state.activeId);
      if (el !== cursor) feedList.insertBefore(el, cursor);
      cursor = el.nextElementSibling;
    }
  }

  // Updates to events already listed arrive in bursts (one per translated source title); the list is redrawn once
  // per frame for all of them, and not at all while the tab is hidden.
  let feedFrame = 0;
  function renderFeedSoon() { if (!feedFrame) feedFrame = requestAnimationFrame(() => { feedFrame = 0; renderFeed(); }); }

  function focusEvent(id) {
    const ev = state.events.get(id); if (!ev) return;
    // List only: open (or, tapped again, close) the summary in the list; the map stays hidden.
    if (isListOnly()) { setActive(state.activeId === id ? null : id, { scroll: true }); return; }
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
    if (scroll && id) feedList.querySelector(`[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
  // Clicking empty map (markers don't bubble clicks to the map) drops the current selection; Leaflet closes the popup itself.
  map.on('click', () => { if (state.activeId != null) setActive(null); });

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
  legend.classList.toggle('collapsed', ls.get('nm.legend') === 'collapsed' || (ls.get('nm.legend') == null && (mq.matches || matchMedia('(max-height: 520px)').matches))); // phones (either way up) start collapsed
  $('#legendToggle').onclick = () => { legend.classList.toggle('collapsed'); ls.set('nm.legend', legend.classList.contains('collapsed') ? 'collapsed' : 'open'); };

  // ---- Toasts / title ----
  // Shared by news and anime alerts: slides in, drains a thin life bar, then fades and collapses so the rest slide up.
  function hideToast(el) {
    if (!el?.isConnected || el.classList.contains('out')) return;
    clearTimeout(el._life);
    el.style.height = `${el.offsetHeight}px`; void el.offsetHeight; // fix the height so it can collapse to 0
    el.classList.add('out');
    let done = false; const gone = () => { if (!done) { done = true; el.remove(); } };
    el.addEventListener('transitionend', (e) => { if (e.propertyName === 'height') gone(); });
    setTimeout(gone, 600);
  }
  function showToast({ html, color: c, life = 9000, kind = '', onClick }) {
    const box = $('#toast'), el = document.createElement('div');
    el.className = 'toast'; el.dataset.kind = kind; el.style.setProperty('--c', c); el.style.setProperty('--life', `${life}ms`);
    el.innerHTML = html;
    el.onclick = () => { onClick?.(); hideToast(el); };
    // Leaves when its life bar (::after) runs out, so hovering holds it; the timer is only a backstop.
    el.addEventListener('animationend', (e) => { if (e.animationName === 'toastlife') hideToast(el); });
    box.prepend(el); el._life = setTimeout(() => hideToast(el), life * 3);
    const live = [...box.children].filter((t) => !t.classList.contains('out'));
    live.slice(4).forEach(hideToast);
    return el;
  }
  function clearToasts(kind) { $('#toast').querySelectorAll(kind ? `.toast[data-kind="${kind}"]` : '.toast').forEach(hideToast); }
  function toast(ev) {
    if (document.body.classList.contains('anime')) return; // no news pop-ups over the anime calendar
    showToast({
      kind: 'news', color: color(ev.category),
      html: `<div class="t"><i class="gl">${glyph(ev)}</i>${esc(CAT_LABEL[ev.category])} · sev ${ev.severity} · ${esc(placeStr(ev))}</div>${esc(ev.headline)}`,
      onClick: () => focusEvent(ev.id),
    });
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
    if (await serverAnswers()) reloadOnce(); // server down: keep retrying quietly
  }
  async function serverAnswers() {
    try { const r = await fetch('/api/health', { cache: 'no-store', signal: timeout(8000) }); const j = await r.json(); return typeof j.ok === 'boolean'; } catch { return false; }
  }
  // A request that never answers would leave resync() waiting for good (it runs one at a time), and with it the only
  // way the page notices it needs a reload. So every one of them gives up after a while.
  const timeout = (ms) => (AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined);
  async function getJSON(url) {
    // no-cache, not no-store: the browser revalidates, so an unchanged event list comes back as a 304 with no body.
    const r = await fetch(url, { cache: 'no-cache', signal: timeout(30_000) });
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
    for (const [id, ev] of state.events) if (ev.archived) dropEvent(id);
    feedList.innerHTML = '<div class="empty">Searching the archive…</div>';
    let j;
    try { const r = await fetch(`/api/archive?q=${encodeURIComponent(state.search)}&limit=300`); j = await r.json(); if (!r.ok || !Array.isArray(j.events)) throw new Error(j.error || `HTTP ${r.status}`); }
    catch { if (seq === archiveSeq) feedList.innerHTML = '<div class="empty">The archive could not be searched just now. Try again in a moment.</div>'; return; } // it used to stay on "Searching" for good
    if (seq !== archiveSeq) return;
    j.events.forEach((ev, i) => { ev.archived = true; ev.rank = i; if (!state.events.has(ev.id)) ingest(ev); }); // rank: the server puts the best matches first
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

  let es = null, lastBeat = Date.now(), retryMs = 500, retryTimer = 0, offlineTimer = 0, fails = 0, needSync = false, syncing = false, syncTimer = 0, build = null, staleBuild = false, downSince = 0, upSince = 0;
  // Catch up after a gap: the events, then the sign-in state, then the add-on modules (they listen for nm:live).
  // Keeps trying until it works; a gateway check in the way is noticed by getJSON, which reloads the page.
  // Tells the signed-in add-ons (notes, firewall, desktop, vault) whether the session still holds. A failed check
  // changes nothing: being offline is not being signed out.
  async function announceAuth() {
    try { const r = await fetch('/api/me', { signal: timeout(15_000) }); if (!r.ok) return; const s = await r.json(); document.dispatchEvent(new CustomEvent('nm:auth', { detail: { authed: Boolean(s.authed) } })); } catch { /* offline */ }
  }
  function resync() {
    clearTimeout(syncTimer); if (syncing) return; syncing = true;
    loadEvents({ prune: !state.archive }).then(() => { syncing = false; announceAuth(); document.dispatchEvent(new CustomEvent('nm:live')); })
      .catch(() => { syncing = false; syncTimer = setTimeout(resync, 5000); });
  }
  // A stream that drops is reopened at once and what was missed is fetched again, so a short drop needs no notice.
  // The "offline" chip is for a stream that has stayed down for several seconds.
  function streamDown() {
    needSync = true; if (!downSince) { downSince = Date.now(); upSince = 0; report(); }
    if (!offlineTimer && $('#liveDot').classList.contains('hidden')) offlineTimer = setTimeout(() => { offlineTimer = 0; $('#liveDot').classList.remove('hidden'); }, 6000);
  }
  function streamUp() { clearTimeout(offlineTimer); offlineTimer = 0; fails = 0; retryMs = 500; lastBeat = Date.now(); $('#liveDot').classList.add('hidden'); if (downSince) { downSince = 0; upSince = Date.now(); report(); } }
  // The desktop shell (desktop/src-tauri) watches from outside: it reloads the window when the page says the stream has
  // been down too long, or when the page stops reporting at all (a wedged page cannot reload itself). In a browser
  // there is no shell and this does nothing.
  const shell = window.__TAURI__?.core;
  function report() { shell?.invoke('live_state', { up: !downSince }).catch(() => {}); }
  if (shell) { report(); setInterval(report, 15_000); }
  function connect() {
    clearTimeout(retryTimer); es?.close();
    const mine = es = new EventSource('/api/stream'); lastBeat = Date.now();
    const on = (type, fn) => mine.addEventListener(type, (e) => { lastBeat = Date.now(); fn(JSON.parse(e.data)); });
    mine.onopen = () => { if (mine !== es) return; streamUp(); if (needSync) { needSync = false; resync(); } };
    mine.onerror = () => {
      if (mine !== es) return;
      streamDown();
      // Reopened here, not by the browser: it waits seconds before its own retry, and gives up for good on an error
      // answer (a restart behind the gateway, too many streams). Half a second at first, then slower while it keeps failing.
      mine.close();
      retryTimer = setTimeout(connect, retryMs); retryMs = Math.min(retryMs * 1.7, 15_000);
      // Still failing: ask for the events as well. That request notices a gateway check in the way and reloads the page.
      if (++fails >= 2) resync();
    };
    on('event.new', (ev) => { ingest(ev, { announce: true }); renderFeed(); renderLegend(); });
    on('event.update', (ev) => { ingest(ev); renderFeedSoon(); });
    on('event.remove', ({ id }) => { dropEvent(id); renderFeed(); renderLegend(); updateCount(); });
    on('status', (s) => { renderStatus(s); if (s.build) { if (build === null) build = s.build; else if (s.build !== build) staleBuild = true; } });
  }
  // The server sends a status line every 5 s. Silence means the connection died without saying so (sleep, a network change).
  setInterval(() => { if (es && Date.now() - lastBeat > 20_000) { streamDown(); connect(); } }, 5000);
  // Back from sleep, a hidden tab or a network change: do not wait for the timer above.
  const wake = () => { if (es && Date.now() - lastBeat > 12_000) { streamDown(); connect(); } };
  window.addEventListener('online', wake);
  window.addEventListener('pageshow', wake);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) wake(); });
  // A newer page is on the server: load it once nothing is open or being typed.
  const idle = () => !document.querySelector('.an-modal:not(.hidden)') && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
  setInterval(() => { if (staleBuild && idle()) reloadOnce(); }, 4000);
  // The reconnects above have not brought the stream back, but the server answers: do what a refresh by hand did.
  // Only while the page is on screen and nothing is open or being typed. If a reload does not help, the next one waits
  // longer (45 s, 90 s, 3 min ... up to 15 min); a stream that stays up for 2 minutes resets that.
  let healing = false;
  const healStep = () => { try { return Number(sessionStorage.getItem('nm.healStep') || 0); } catch { return 0; } };
  const setHealStep = (n) => { try { sessionStorage.setItem('nm.healStep', String(n)); } catch { /* private mode */ } };
  setInterval(async () => {
    if (upSince && Date.now() - upSince > 120_000 && healStep()) setHealStep(0);
    const step = healStep();
    if (healing || !downSince || document.hidden || !idle() || Date.now() - downSince < Math.min(45_000 * 2 ** step, 900_000)) return;
    healing = true;
    try { if (await serverAnswers() && downSince && idle()) { setHealStep(step + 1); reloadOnce(); } } finally { healing = false; }
  }, 5000);

  function renderStatus(s) {
    state.lastStatus = s;
    // The top bar only speaks up when triage is degraded; normal operation is silent.
    const warn = $('#aiWarn');
    if (s.triage.mode === 'claude') warn.classList.add('hidden');
    else if (s.triage.mode === 'backoff') { warn.textContent = `AI paused · ${s.triage.label || 'API error'}`; warn.title = 'Pins are placed by keywords meanwhile.'; warn.classList.remove('hidden'); }
    else { warn.textContent = 'AI off · keyword mode'; warn.title = 'Pins are placed by keywords until the AI service is back. The admin page says why.'; warn.classList.remove('hidden'); }
  }

  // ---- Controls ----
  $('#window').onchange = (e) => {
    state.archive = e.target.value === 'archive';
    if (state.archive) { state.hours = Infinity; loadArchive(); return; }
    state.hours = Number(e.target.value);
    for (const [id, ev] of state.events) if (ev.archived) dropEvent(id);
    if (state.hours > 24) loadEvents().then(applyFilters); else applyFilters();
  };
  $('#minSev').value = state.minSev; $('#minSevVal').textContent = state.minSev;
  $('#minSev').oninput = (e) => { state.minSev = Number(e.target.value); $('#minSevVal').textContent = state.minSev; ls.set('nm.minSev', String(state.minSev)); applyFilters(); };
  document.addEventListener('click', (e) => {
    const ev = state.events.get(e.target.closest('[data-similar]')?.dataset.similar); if (!ev) return;
    state.search = $('#search').value = ev.headline.replace(/,/g, ' ').slice(0, 200); // a comma would mean "or"
    $('#window').value = 'archive'; $('#window').onchange({ target: $('#window') });
  });
  let st; $('#search').oninput = (e) => { clearTimeout(st); st = setTimeout(() => { state.search = e.target.value.trim(); if (state.archive) loadArchive(); else applyFilters(); }, state.archive ? 400 : 150); };
  $('#newBanner').onclick = () => { feedList.scrollTo({ top: 0, behavior: 'smooth' }); releaseHeld(); };
  feedList.addEventListener('scroll', () => { if (!isScrolled() && held.size) releaseHeld(); }, { passive: true });

  // Minimal, safe markdown for the morning brief: headers, bold, italics, inline code, bullet and numbered lists, paragraphs.
  function md(src) {
    const lines = esc(src).split('\n'); const out = []; let inList = null;
    const inline = (s) => s.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/(^|[\s(])\*([^*\n]+?)\*(?=[\s).,;:!?]|$)/g, '$1<i>$2</i>').replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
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
  // For an href or src filled from third-party data (feeds, AniList, Wikidata): only http(s) addresses, escaped for an
  // attribute. Anything else (javascript:, data:, vbscript:) becomes "#", even where the CSP would block it.
  function safeUrl(s) { try { const u = new URL(String(s ?? ''), location.href); return /^https?:$/.test(u.protocol) ? esc(u.href) : '#'; } catch { return '#'; } }
  function ago(iso) { const d = (Date.now() - Date.parse(iso)) / 1000; if (d < 60) return 'just now'; if (d < 3600) return `${Math.floor(d / 60)}m ago`; if (d < 86400) return `${Math.floor(d / 3600)}h ago`; return `${Math.floor(d / 86400)}d ago`; }
  function fmt(n) { n = Number(n || 0); return n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n); }
  function placeStr(ev) { const parts = [ev.place, ev.country && ev.country !== ev.place ? ev.country : '']; const s = parts.filter(Boolean).join(', '); return s || (ev.precision === 'global' ? 'Global' : 'Location unknown'); }

  // Refresh relative times, freshness pulses, and time-window expiry every 30 s.
  const refreshAll = () => { for (const ev of state.events.values()) upsertMarker(ev); renderFeed(); };
  setInterval(() => { if (!document.hidden) refreshAll(); }, 30_000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshAll(); });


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
  let digest = null, briefOpen = false, briefNote = '', briefBusy = false, briefLoaded = 0, briefDrawn = null;
  function renderBrief() {
    const d = digest?.digest;
    briefBtn.classList.toggle('hidden', !digest?.enabled && !d);
    briefBtn.classList.toggle('on', briefOpen);
    brief.classList.toggle('hidden', !briefOpen);
    if (!briefOpen) { briefDrawn = null; return; }
    // The timer below re-reads the brief while the panel is open: an unchanged one is left as drawn, so the
    // reader's place in it (scroll, selection) is not thrown away every few minutes.
    const drawn = `${d?.at}|${digest?.hour}|${digest?.autoHours}|${briefNote}|${briefBusy}`;
    if (drawn === briefDrawn) return;
    briefDrawn = drawn;
    const when = d ? new Date(d.at).toLocaleString(undefined, { weekday: 'long', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
    const title = `Write a new brief now (signed-in only)${digest?.autoHours ? `. While this panel is open and you are signed in, a brief older than ${digest.autoHours} h is rewritten by itself` : ''}`;
    brief.innerHTML = `<div class="brief-h"><b>Morning brief</b><span>${d ? `${esc(when)} · ${d.events} events` : ''}</span><button class="link" type="button" id="briefRefresh" title="${esc(title)}"${briefBusy ? ' disabled' : ''}>${briefBusy ? 'writing…' : 'refresh'}</button><button class="icon xs" type="button" id="briefClose" aria-label="Close"><svg viewBox="0 0 24 24"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg></button></div>
      <div class="brief-b">${d ? md(d.text) : `<p>The first brief is written after ${String(digest?.hour ?? 7).padStart(2, '0')}:00.</p>`}${briefNote ? `<p class="err">${esc(briefNote)}</p>` : ''}</div>`;
    $('#briefClose').onclick = () => { briefOpen = false; if (d) ls.set('nm.briefSeen', d.at); renderBrief(); };
    $('#briefRefresh').onclick = () => writeBrief(false);
  }
  // Ask the server for a newly written brief. By hand it always writes one; from the timer ({ auto: true }) the
  // server writes one only when the brief has grown old, and a failure is left for the next tick, not shown.
  async function writeBrief(auto) {
    if (briefBusy) return;
    briefBusy = true; if (!auto) briefNote = ''; renderBrief();
    try {
      const r = await fetch('/api/digest/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: auto ? '{"auto":true}' : '{}' }); const j = await r.json().catch(() => ({}));
      if (r.ok) { digest = j; briefNote = ''; } else if (!auto) briefNote = r.status === 401 ? 'Sign in to write a new brief.' : j.error || 'Could not write a brief.';
    } catch { if (!auto) briefNote = 'Could not reach the server.'; }
    briefBusy = false; renderBrief();
  }
  async function loadDigest() {
    try { const r = await fetch('/api/digest'); if (!r.ok) return; const j = await r.json(); if (briefBusy) return; digest = j; briefLoaded = Date.now(); } catch { return; }
    // A new brief opens itself once; one the timer wrote for an open panel elsewhere does not.
    if (digest.digest && !digest.digest.auto && ls.get('nm.briefSeen', '') !== digest.digest.at && Date.now() - Date.parse(digest.digest.at) < 18 * 3600_000) briefOpen = true;
    renderBrief();
  }
  // One timer, made once here (never in renderBrief, which runs on every change). A closed panel keeps the old
  // half-hourly look for a new brief. An open one, in a tab that is showing, re-reads the brief every five minutes
  // (a small cached GET) and, for the signed-in owner, asks for a rewrite once it is older than the server's
  // autoHours; the server decides, so several open pages still cost one model call.
  const BRIEF_OPEN_MS = 5 * 60_000, BRIEF_CLOSED_MS = 30 * 60_000;
  async function briefTick() {
    if (document.hidden || briefBusy || Date.now() - briefLoaded < (briefOpen ? BRIEF_OPEN_MS : BRIEF_CLOSED_MS) - 5000) return;
    await loadDigest();
    const d = digest?.digest;
    if (briefOpen && authed && d && digest.autoHours && Date.now() - Date.parse(d.at) >= digest.autoHours * 3600_000) await writeBrief(true);
  }
  briefBtn.onclick = () => { briefOpen = !briefOpen; if (!briefOpen && digest?.digest) ls.set('nm.briefSeen', digest.digest.at); renderBrief(); if (briefOpen) briefTick(); };
  loadDigest(); setInterval(briefTick, 60_000);
  document.addEventListener('visibilitychange', briefTick); // a tab shown again catches up at once

  // ---- Story timeline: every report and update on one event, oldest first ----
  const storyModal = $('#storyModal'), storyCard = $('#storyCard');
  function closeStory() { storyModal.classList.add('hidden'); storyCard.innerHTML = ''; delete storyCard.dataset.id; }
  function openStory(id) {
    const ev = state.events.get(id); if (!ev) return;
    showStory(ev);
    // The feed carries only an event's newest reports; the timeline shows all of them.
    if (ev.partial) getJSON(`/api/events/${encodeURIComponent(id)}`).then((j) => { if (j.event && storyCard.dataset.id === id) showStory(j.event); }).catch(() => { /* keep the short one */ });
  }
  function showStory(ev) {
    storyCard.dataset.id = ev.id;
    const rows = [...ev.sources.map((src) => ({ ts: src.ts, src })), ...ev.updates.map((upd) => ({ ts: upd.ts, upd }))].filter((r) => r.ts && !Number.isNaN(Date.parse(r.ts))).sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
    const when = (iso) => new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    let lastDay = '';
    const body = rows.map((r) => {
      const day = new Date(r.ts).toDateString(), head = day !== lastDay ? `<div class="tl-day">${esc(new Date(r.ts).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' }))}</div>` : ''; lastDay = day;
      const time = `<time title="${esc(when(r.ts))}">${esc(new Date(r.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}</time>`;
      if (r.upd) return `${head}<div class="tl-row upd">${time}<div><b>${esc(r.upd.headline)}</b>${r.upd.summary ? `<p>${esc(r.upd.summary)}</p>` : ''}<span class="by">update · ${esc(r.upd.source || '')}</span></div></div>`;
      const title = esc(r.src.titleEn || r.src.title || r.src.name);
      return `${head}<div class="tl-row">${time}<div>${r.src.url ? `<a href="${safeUrl(r.src.url)}" target="_blank" rel="noopener">${title}</a>` : `<span>${title}</span>`}<span class="by">${r.src.kind ? `${esc(r.src.kind === 'state-media' ? 'state media' : r.src.kind)} · ` : ''}${esc(r.src.name)}</span></div></div>`;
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
  // The shared surface for the add-on scripts loaded after this one (traffic, anime, schedule, clipboard and the rest).
  // /api/me once for every script that needs it at load (five used to ask separately); a failed ask is tried again next time.
  let meOnce = null;
  // Signed in or not, as last seen (false until the first answer). body.signed-in shows the owner-only controls.
  let authed = false;
  const setAuthed = (on) => { authed = Boolean(on); document.body.classList.toggle('signed-in', authed); };
  const me = () => (meOnce ||= fetch('/api/me').then((r) => r.json()).then((s) => { setAuthed(s.authed); return s; }).catch((e) => { meOnce = null; throw e; }));
  document.addEventListener('nm:auth', (e) => setAuthed(e.detail?.authed), true);
  me().catch(() => {});
  // fetch for the private add-ons (clipboard, notes, desktop). On this PC they want this boot's key, which comes as a
  // cookie with every page load; a page opened before NewsMap made the key asks for it once (server/local-key.js).
  let keyAsk = null;
  async function privateFetch(url, opts) {
    const r = await fetch(url, opts);
    if (r.status !== 401) return r;
    const j = await r.clone().json().catch(() => null);
    if (!j?.localKey) return r;
    keyAsk ||= fetch('/api/local-session', { cache: 'no-store' }).then((k) => k.ok).catch(() => false).finally(() => { setTimeout(() => { keyAsk = null; }, 30_000); });
    return (await keyAsk) ? fetch(url, opts) : r;
  }
  window.NewsMap = { map, $, esc, showToast, clearToasts, safeUrl, me, privateFetch, authed: () => authed, ls, fmt, ago, events: state.events, focusEvent, glyphSvg, legendIcon, isPhone: () => mq.matches, setSheet, lite, pinCount: () => state.markers.size, redrawPins: () => { pinRenderer._redrawBounds = null; pinRenderer._redraw(); } };
})();
