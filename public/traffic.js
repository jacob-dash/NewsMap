/* Traffic overlay: civil flights, military aircraft and ships drawn on a canvas above the map. Data: /api/traffic.
   Positions are dead-reckoned between polls (speed x heading since the last fix) so motion is continuous instead of
   jumping every poll. */
(() => {
  const NM = window.NewsMap; if (!NM || !window.L) return;
  const { map, $, esc, ls, fmt, ago } = NM;
  const KINDS = ['air', 'mil', 'sea'];
  const LABEL = { air: 'Flights', mil: 'Military', sea: 'Ships' };
  const COLOR = { air: '#8fb3d9', mil: '#e3a94d', sea: '#5fc0aa' };
  const SEA_COLOR = { cargo: '#5fc0aa', tanker: '#d9975b', passenger: '#b48ee0', military: '#e86060', fishing: '#9ab87a', tug: '#8c98a6', hsc: '#7fcbe0', pleasure: '#c9b7e8', special: '#8c98a6', other: '#6b8a86' };
  const SEA_LEGEND = ['cargo', 'tanker', 'passenger', 'military', 'fishing', 'other'];
  // Item layouts (compact arrays from the server)
  const IDX = { air: { age: 8, turn: 9 }, mil: { age: 10, turn: 11 }, sea: { age: 8 } };
  const on = new Set((JSON.parse(ls.get('nm.traffic', 'null')) || KINDS).filter((k) => KINDS.includes(k)));
  const data = { air: [], mil: [], sea: [] };
  let status = null, pts = [], hover = null, fetchedAt = 0, trail = null;

  // ---- Dead reckoning ----
  const CAP = { air: 1200, mil: 600, sea: 1800 }; // seconds of extrapolation allowed per kind
  function posOf(kind, it) {
    const age = (it[IDX[kind].age] || 0) + (Date.now() - fetchedAt) / 1000;
    const kmh = kind === 'sea' ? (it[4] || 0) * 1.852 : (it[5] || 0);
    const s = Math.min(age, CAP[kind]);
    if (!(kmh > 1) || s <= 0) return [it[1], it[2]];
    const d = (kmh * s) / 3600, br = (it[3] || 0) * Math.PI / 180;
    const lat = it[1] + (d * Math.cos(br)) / 111.2;
    const lon = it[2] + (d * Math.sin(br)) / (111.2 * Math.max(0.05, Math.cos(it[1] * Math.PI / 180)));
    return [lat, lon];
  }

  // ---- Canvas layer ----
  const PLANE = [[0, -6], [1.2, -2], [6, 1], [6, 2.2], [1.2, .8], [.8, 4.2], [2.6, 5.4], [2.6, 6.2], [0, 5.6], [-2.6, 6.2], [-2.6, 5.4], [-.8, 4.2], [-1.2, .8], [-6, 2.2], [-6, 1], [-1.2, -2]];
  const SHIP = [[0, -5], [2.2, -1.5], [2.2, 4.5], [-2.2, 4.5], [-2.2, -1.5]];
  const WARSHIP = [[0, -7], [2.4, -2], [2.4, 5], [0, 6], [-2.4, 5], [-2.4, -2]];
  const poly = (ctx, path) => { ctx.beginPath(); path.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.closePath(); };
  const wrap = (lon, cx) => lon + 360 * Math.round((cx - lon) / 360);
  let mapMoving = false, zooming = false;
  map.on('movestart zoomstart', () => { mapMoving = true; });
  map.on('moveend zoomend', () => { mapMoving = false; });
  map.on('zoomstart', () => { zooming = true; }); map.on('zoomend', () => { zooming = false; });
  // The canvas is larger than the map by this share of its size on every side, and data is fetched for a wider box
  // still. Dragging then brings in traffic that is already drawn, instead of an empty strip that fills in afterwards.
  const PAD = NM.lite ? .2 : .35, FETCH_PAD = PAD + .3;
  const Layer = L.Layer.extend({
    // The canvas lives in the overlay pane, so Leaflet drags it with the map. Everything is drawn in the canvas's own
    // coordinate space (layer point minus the canvas origin), which does not change during a drag; drawing in container
    // coordinates mid-drag is what made glyphs shift and snap back. Zoom animations scale the canvas like an image overlay.
    onAdd(m) {
      this._c = L.DomUtil.create('canvas', 'traffic-canvas leaflet-zoom-animated'); this._ctx = this._c.getContext('2d');
      m.getPanes().overlayPane.appendChild(this._c);
      m.on('moveend zoomend resize viewreset', this.scheduleReset, this); m.on('zoomanim', this._zoomAnim, this); m.on('move', this._dragged, this); this.reset();
    },
    onRemove(m) { cancelAnimationFrame(this._resetFrame); this._resetFrame = null; this._c.remove(); m.off('moveend zoomend resize viewreset', this.scheduleReset, this); m.off('zoomanim', this._zoomAnim, this); m.off('move', this._dragged, this); },
    // A long drag can outrun the margin: once half of it is used up, move the canvas under the view and redraw.
    _dragged() {
      if (zooming || !this._pad) return;
      const off = map.containerPointToLayerPoint(this._pad.multiplyBy(-1)).subtract(this._origin);
      if (Math.abs(off.x) > this._pad.x / 2 || Math.abs(off.y) > this._pad.y / 2) this.reset(true);
    },
    _zoomAnim(e) {
      const scale = map.getZoomScale(e.zoom), offset = map._latLngToNewLayerPoint(this._topLeft, e.zoom, e.center);
      L.DomUtil.setTransform(this._c, offset, scale);
    },
    scheduleReset() { if (!this._resetFrame) this._resetFrame = requestAnimationFrame(() => { this._resetFrame = null; if (this._map) this.reset(); }); },
    reset(force) {
      const view = map.getSize(), pad = this._pad = L.point(Math.round(view.x * PAD), Math.round(view.y * PAD)), size = this._size = view.add(pad.multiplyBy(2));
      const dpr = Math.min(window.devicePixelRatio || 1, NM.lite ? 1 : 1.5); // the canvas is bigger than the screen now, so a little less dense
      this._origin = map.containerPointToLayerPoint(pad.multiplyBy(-1)); this._topLeft = map.containerPointToLatLng(pad.multiplyBy(-1));
      L.DomUtil.setPosition(this._c, this._origin);
      if (this._c.width !== Math.round(size.x * dpr)) this._c.width = Math.round(size.x * dpr); if (this._c.height !== Math.round(size.y * dpr)) this._c.height = Math.round(size.y * dpr); this._c.style.width = `${size.x}px`; this._c.style.height = `${size.y}px`;
      this._ctx.setTransform(dpr, 0, 0, dpr, 0, 0); this.draw(force === true);
    },
    // Point in canvas space for a mouse event (valid mid-drag, unlike containerPoint).
    canvasPoint(e) { return e.layerPoint.subtract(this._origin); },
    draw(force) {
      if (!this._map || !on.size) { pts = []; return; }
      if (mapMoving && !force) return;
      const ctx = this._ctx, size = this._size, z = map.getZoom(), cx = map.getCenter().lng, o = this._origin;
      const toPt = (lat, lon) => map.latLngToLayerPoint([lat, lon]).subtract(o);
      ctx.clearRect(0, 0, size.x, size.y); pts = [];
      const glyph = z >= 5, sc = z >= 8 ? 1 : z >= 6 ? .85 : .7;
      for (const kind of KINDS) {
        if (!on.has(kind)) continue;
        ctx.fillStyle = COLOR[kind];
        ctx.globalAlpha = kind === 'air' ? (glyph ? .85 : .55) : kind === 'sea' ? (glyph ? .9 : .65) : 1;
        for (const it of data[kind]) {
          const [lat, lon0] = posOf(kind, it); const lon = wrap(lon0, cx);
          const p = toPt(lat, lon);
          if (p.x < -12 || p.y < -12 || p.x > size.x + 12 || p.y > size.y + 12) continue;
          pts.push({ x: p.x, y: p.y, kind, it, lat, lon });
          const tc = kind === 'sea' ? it[6] : null;
          if (tc) ctx.fillStyle = SEA_COLOR[tc] || SEA_COLOR.other;
          if (!glyph) { const s = kind === 'mil' || tc === 'military' ? 3 : 2; ctx.fillRect(p.x - s / 2, p.y - s / 2, s, s); continue; }
          ctx.save(); ctx.translate(p.x, p.y);
          if (kind === 'sea') {
            if (tc === 'military') { ctx.rotate(it[3] * Math.PI / 180); ctx.scale(sc * 1.2, sc * 1.2); poly(ctx, WARSHIP); ctx.fill(); ctx.strokeStyle = 'rgba(255,255,255,.75)'; ctx.lineWidth = .9; ctx.stroke(); }
            else if (it[4] < .5) { ctx.beginPath(); ctx.arc(0, 0, 1.9 * sc, 0, Math.PI * 2); ctx.fill(); }
            else { ctx.rotate(it[3] * Math.PI / 180); ctx.scale(sc, sc); poly(ctx, SHIP); ctx.fill(); }
          } else {
            const turn = it[IDX[kind].turn];
            ctx.rotate(it[3] * Math.PI / 180); ctx.scale(sc * (kind === 'mil' ? 1.15 : 1), sc * (kind === 'mil' ? 1.15 : 1)); poly(ctx, PLANE); ctx.fill();
            if (kind === 'mil') { ctx.strokeStyle = 'rgba(0,0,0,.55)'; ctx.lineWidth = .9; ctx.stroke(); }
            if (turn) { ctx.rotate(-it[3] * Math.PI / 180); ctx.strokeStyle = 'rgba(255,255,255,.8)'; ctx.lineWidth = 1; ctx.beginPath(); ctx.arc(0, 0, 8.5, 0, Math.PI * 2); ctx.stroke(); }
          }
          ctx.restore();
        }
      }
      ctx.globalAlpha = 1;
      if (trail?.points?.length) {
        const q = trail.at; ctx.strokeStyle = trail.color; ctx.lineWidth = 1.5; ctx.globalAlpha = .8; ctx.beginPath();
        trail.points.forEach(([, la, lo], i) => { const p = toPt(la, wrap(lo, cx)); i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y); });
        if (q) { const p = toPt(q[0], wrap(q[1], cx)); ctx.lineTo(p.x, p.y); }
        ctx.stroke(); ctx.globalAlpha = 1;
      }
      if (hover) { ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.2; ctx.beginPath(); ctx.arc(hover.x, hover.y, 8, 0, Math.PI * 2); ctx.stroke(); }
    },
  });
  const layer = new Layer();
  NM.trafficDraw = () => layer.draw(); NM.trafficCount = () => pts.length; // for diag.js (?perf=1)
  function syncLayer() {
    if (on.size && !map.hasLayer(layer)) layer.addTo(map);
    else if (!on.size && map.hasLayer(layer)) { map.removeLayer(layer); pts = []; hover = null; trail = null; }
  }

  // ---- Data ----
  const limitFor = (z) => (NM.lite ? (z <= 3 ? 3000 : z <= 5 ? 4500 : 6000) : (z <= 3 ? 6000 : z <= 5 ? 9000 : 12000));
  let loading = false, request = null, poll = null, motion = null, mt = null, got = null; // got: the box and zoom of the data in hand
  function syncActivity() {
    syncLayer();
    if (hover && !on.has(hover.kind)) { hover = null; trail = null; tip.classList.add('hidden'); }
    if (pinned && !on.has(pinned.kind)) { pinned = null; trail = null; map.closePopup(); }
    for (const key of tracks.keys()) if (!on.has(key.split(':')[0])) tracks.delete(key);
    if (on.size < KINDS.length) near.clear();
    clearTimeout(mt);
    if (!on.size) {
      request?.abort(); request = null; loading = false;
      clearInterval(poll); clearInterval(motion); poll = motion = null;
      for (const k of KINDS) data[k] = [];
      tracks.clear(); near.clear(); clearTimeout(trailTimer); pinned = hover = trail = null;
      tip.classList.add('hidden'); map.getContainer().style.cursor = '';
    } else {
      // A tab nobody is looking at does not fetch thousands of positions every 20 s; it catches up when shown again.
      if (!poll) poll = setInterval(() => { if (!document.hidden) load(); }, 20_000);
      if (!motion) motion = setInterval(() => { if (!document.hidden && !mapMoving) layer.draw(); }, NM.lite ? 2000 : 1000);
    }
  }
  async function load(urgent) {
    syncActivity();
    const kinds = [...on].filter((k) => !status || status[k]?.enabled !== false);
    if (!kinds.length) { for (const k of KINDS) data[k] = []; got = null; layer.draw(); renderLegend(); return; }
    // A request for a view the map has since left is dropped for the new one; a routine poll waits its turn.
    if (loading) { if (!urgent) return; request?.abort(); }
    loading = true; const current = request = new AbortController();
    const b = map.getBounds().pad(FETCH_PAD), z = map.getZoom();
    const q = new URLSearchParams({ bbox: [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()].map((v) => v.toFixed(3)).join(','), kinds: kinds.join(','), limit: limitFor(z), z });
    try {
      const r = await (await fetch(`/api/traffic?${q}`, { signal: current.signal })).json();
      if (request !== current || !on.size) return;
      for (const k of KINDS) data[k] = on.has(k) ? r[k] || [] : [];
      status = r.status; fetchedAt = Date.now(); got = { box: b, z, kinds: kinds.join(',') };
    } catch { /* keep the last frame */ }
    if (request === current) { loading = false; layer.draw(); renderLegend(); }
  }
  // After a move the data in hand is redrawn at once. A new fetch is only needed when the view has left the box that
  // data covers or the zoom changed; otherwise the regular poll is soon enough.
  map.on('moveend', () => {
    if (!on.size) return; clearTimeout(mt);
    const covered = got && got.z === map.getZoom() && got.kinds === [...on].filter((k) => !status || status[k]?.enabled !== false).join(',') && got.box.contains(map.getBounds().pad(PAD));
    if (!covered) mt = setTimeout(() => load(true), 120);
  });

  document.addEventListener('visibilitychange', () => { if (!document.hidden && on.size && Date.now() - fetchedAt > 20_000) load(); });

  // ---- Legend ----
  function renderLegend() {
    const rows = KINDS.map((k) => {
      const f = status?.[k], na = f && f.enabled === false;
      const n = na ? 'no key' : f?.lastOk ? fmt(f.count) : f?.lastError ? 'error' : '';
      const title = na ? 'Add a free AISSTREAM_API_KEY to .env to show ships' : f?.lastError ? f.lastError : f?.lastOk ? `${fmt(f.count)} tracked worldwide · ${f.source} · updated ${ago(f.lastOk)}${k === 'air' && f.turning ? ` · ${f.turning} turned 60°+ en route (white ring)` : ''}` : '';
      let sub = '';
      if (k === 'sea' && on.has('sea') && !na && data.sea.length) {
        const c = {}; for (const it of data.sea) c[it[6]] = (c[it[6]] || 0) + 1;
        sub = `<div class="tl-sub">${SEA_LEGEND.map((cl) => `<span title="${cl} ships in view"><i style="background:${SEA_COLOR[cl]}"></i>${cl}${c[cl] ? ` ${c[cl]}` : ''}</span>`).join('')}</div>`;
      }
      return `<div class="lg tl ${na ? 'na' : on.has(k) ? '' : 'off'}" data-kind="${k}" style="--c:${COLOR[k]}" title="${esc(title)}"><i class="lgi">${NM.legendIcon(k)}</i><span class="lbl">${LABEL[k]}</span><span class="n">${n}</span></div>${sub}`;
    }).join('');
    $('#trafficItems').innerHTML = rows;
  }
  $('#trafficItems').addEventListener('click', (e) => {
    const el = e.target.closest('.lg'); if (!el || el.classList.contains('na')) return;
    const k = el.dataset.kind; on.has(k) ? on.delete(k) : on.add(k);
    ls.set('nm.traffic', JSON.stringify([...on])); if (!on.has(k)) data[k] = []; renderLegend(); layer.draw(); load(true);
  });

  // ---- Hover, trails, click ----
  const tip = $('#ttip');
  const nearest = (p, r = 9) => { let best = null, bd = r * r; for (const q of pts) { const d = (q.x - p.x) ** 2 + (q.y - p.y) ** 2; if (d < bd) { bd = d; best = q; } } return best; };
  const altStr = (m) => (m == null ? '' : `${Math.round(m * 3.281 / 100) * 100} ft`);
  function describe(q) {
    const it = q.it;
    if (q.kind === 'sea') return { title: it[5] || `MMSI ${it[0]}`, tag: it[6], color: SEA_COLOR[it[6]] || SEA_COLOR.other, lines: [`${it[4]} kn · course ${it[3]}°${it[7] ? ` · to ${it[7]}` : ''}`, `MMSI ${it[0]}`] };
    const turn = it[IDX[q.kind].turn];
    const move = [altStr(it[4]), it[5] != null ? `${it[5]} km/h` : '', `hdg ${it[3]}°`].filter(Boolean).join(' · ') + (turn ? ` · turned ${turn}° in the last 20 min` : '');
    if (q.kind === 'mil') return { title: it[6] || it[8] || it[0], tag: 'military', color: COLOR.mil, lines: [[it[7], it[9]].filter(Boolean).join(' · ') || 'type unknown', move, `${it[8] ? `${it[8]} · ` : ''}${it[0]}`] };
    return { title: it[6] || it[0], tag: it[7], color: COLOR.air, lines: [move] };
  }
  const tracks = new Map();
  let trailTimer = null;
  function showTrail(q) {
    clearTimeout(trailTimer);
    if (!q) { if (trail) { trail = null; layer.draw(); } return; }
    const key = `${q.kind}:${q.it[0]}`;
    const c = tracks.get(key);
    const apply = (pts2) => { trail = { key, points: pts2, at: [q.lat, q.lon], color: describe(q).color }; layer.draw(); };
    if (c && Date.now() - c.ts < 30_000) return apply(c.points);
    trailTimer = setTimeout(() => fetch(`/api/traffic/track?kind=${q.kind}&id=${encodeURIComponent(q.it[0])}`).then((r) => r.json()).then((t) => { tracks.set(key, { points: t.points, ts: Date.now() }); if (tracks.size > 200) tracks.delete(tracks.keys().next().value); if (hover?.it === q.it || pinned?.it === q.it) apply(t.points); }).catch(() => {}), 200);
  }
  let raf = null, pinned = null;
  map.on('mousemove', (e) => {
    if (mapMoving || !on.size || !map.hasLayer(layer) || map.dragging?.moving()) return;
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = null;
      const q = nearest(layer.canvasPoint(e));
      if (q !== hover) { hover = q; map.getContainer().style.cursor = q ? 'pointer' : ''; if (!pinned) showTrail(q); layer.draw(); }
      if (!q) { tip.classList.add('hidden'); return; }
      const d = describe(q);
      tip.innerHTML = `<b>${esc(d.title)}</b><span class="k">${esc(d.tag)}</span><br>${esc(d.lines[0])}${q.kind !== 'sea' && d.lines.length > 1 && q.kind === 'mil' ? `<br>${esc(d.lines[1])}` : ''}`;
      tip.style.left = `${e.containerPoint.x}px`; tip.style.top = `${e.containerPoint.y}px`; tip.classList.remove('hidden');
    });
  });
  map.on('mouseout', () => { tip.classList.add('hidden'); if (hover) { hover = null; if (!pinned) showTrail(null); layer.draw(); } });
  map.on('click', (e) => {
    if (!on.size || !map.hasLayer(layer)) return;
    const q = nearest(layer.canvasPoint(e), 10); if (!q) return;
    const d = describe(q); pinned = q; showTrail(q);
    L.popup({ className: 'tpop', maxWidth: 280, autoPanPadding: [40, 60] }).setLatLng([q.lat, q.lon])
      .setContent(`<div class="pop"><h3>${esc(d.title)} <span class="k" style="--c:${d.color}">${esc(d.tag)}</span></h3>${d.lines.map((l) => `<div class="meta">${esc(l)}</div>`).join('')}</div>`).openOn(map);
  });
  map.on('popupclose', () => { if (pinned) { pinned = null; showTrail(hover); } });

  // ---- Traffic near an event (used by event popups in app.js) ----
  const near = new Map();
  NM.trafficNow = (lat, lon, onReady) => {
    if (!on.size || lat == null || lon == null || status?.enabled === false) return '';
    const key = `${lat.toFixed(2)},${lon.toFixed(2)}`;
    const c = near.get(key);
    if (c && Date.now() - c.ts < 60_000) return c.txt;
    if (!c?.pending) {
      near.set(key, { pending: true, ts: 0, txt: c?.txt || '' });
      fetch(`/api/traffic/near?lat=${lat}&lon=${lon}&km=150`).then((r) => r.json()).then((n) => {
        const seaOn = status?.sea?.enabled !== false;
        const txt = `Within ${n.km} km now: <b>${n.air}</b> flights${n.turning ? ` (<b>${n.turning}</b> turned)` : ''} · <b>${n.mil}</b> military${seaOn ? ` · <b>${n.sea}</b> ships under way` : ''}`;
        near.set(key, { txt, ts: Date.now() }); if (near.size > 300) near.delete(near.keys().next().value); onReady?.();
      }).catch(() => near.delete(key));
    }
    return c?.txt || '';
  };

  load();
  NM.layerStatus ||= {}; Object.defineProperty(NM.layerStatus, 'traffic', { enumerable: true, get: () => ({ enabled: [...on], attached: map.hasLayer(layer), items: KINDS.reduce((n,k) => n + data[k].length, 0), hitTargets: pts.length, timers: Number(!!poll) + Number(!!motion) }) });
})();
