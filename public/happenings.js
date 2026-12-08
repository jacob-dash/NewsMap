/* Happenings layer: what is on today (concerts, nightlife, sports, theatre, festivals...). Zoomed out, one bubble per
   city sized by how much is going on; zoomed in, a pin per venue. Data from /api/happenings (Ticketmaster + Wikidata,
   no Claude tokens). */
(() => {
  const NM = window.NewsMap; if (!NM || !window.L) return;
  const { map, $, esc, safeUrl, ls } = NM;
  const KINDS = {
    music: ['Music', '#d97757'],
    nightlife: ['Bars & clubs', '#c76bd1'],
    sports: ['Sports', '#74b26f'],
    arts: ['Arts & theatre', '#e8b04a'],
    film: ['Film', '#6b9ce3'],
    festival: ['Festivals', '#58b5a4'],
    fair: ['Fairs & expos', '#b8a26a'],
    conference: ['Conferences', '#9a8ad8'],
    attraction: ['Attractions', '#7fa7b8'],
    other: ['Other', '#8a847a'],
  };
  const svg = (k) => NM.glyphSvg(k === 'other' || !KINDS[k] ? 'dot' : k);
  const col = (k) => (KINDS[k] || KINDS.other)[1];
  const lbl = (k) => (KINDS[k] || KINDS.other)[0];

  let on = ls.get('nm.happenings', 'on') !== 'off';
  let off = new Set(JSON.parse(ls.get('nm.hkoff', '[]')));
  let data = null, mode = null, timer = null, bars = null; // bars: worldwide "bars & clubs" cities for the legend box
  const markers = new Map();
  const layer = L.layerGroup().addTo(map);

  // ---- Time helpers (venue-local wall clock for Ticketmaster, dates for multi-day things) ----
  const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const dayName = (ymd) => new Date(`${ymd}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short' });
  const monthDay = (iso) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  function when(e, short = false) {
    if (e.local) {
      const [d, t] = e.local.split('T'); const tod = today();
      const day = d === tod ? '' : d === nextDay(tod) ? 'tomorrow' : dayName(d);
      return short ? `${day ? day.slice(0, 3) + ' ' : ''}${t}` : `${day ? day + ' · ' : 'today · '}${t}`;
    }
    if (e.end) return `${monthDay(e.start)} – ${monthDay(e.end)}`;
    return monthDay(e.start);
  }
  const nextDay = (ymd) => { const d = new Date(`${ymd}T12:00:00`); d.setDate(d.getDate() + 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const over = (e) => !e.local && !e.end ? false : e.end ? Date.parse(e.end) + 86400_000 < Date.now() : Date.parse(e.start) + 2 * 3600_000 < Date.now();
  const cityName = (c) => c.city ? `${c.city}${c.cc ? `, ${c.cc}` : ''}` : (c.country || c.cc || 'Somewhere');

  // ---- Icons ----
  // Bubble size follows the count, smaller when zoomed out (a continent view would otherwise be all bubbles).
  const sizeBucket = () => { const z = map.getZoom(); return z <= 3 ? 0 : z <= 5 ? 1 : 2; };
  const cityIcon = (c) => {
    const top = Object.entries(c.kinds).sort((a, b) => b[1] - a[1])[0]?.[0] || 'other';
    const b = sizeBucket(), base = [20, 23, 26][b], grow = [4, 5, 6][b];
    const d = Math.round(base + Math.min(5 * grow, grow * Math.log2(Math.max(1, c.n))));
    return L.divIcon({ className: '', iconSize: [d + 8, d + 8], iconAnchor: [(d + 8) / 2, (d + 8) / 2], popupAnchor: [0, -d / 2],
      html: `<div class="hcity" style="--c:${col(top)};width:${d + 8}px;height:${d + 8}px" title="${esc(cityName(c))}: ${c.n} today"><span class="bub" style="width:${d}px;height:${d}px">${c.n}</span></div>` });
  };
  const eventIcon = (e) => L.divIcon({ className: '', iconSize: [26, 26], iconAnchor: [13, 13], popupAnchor: [0, -10],
    html: `<div class="hpin ${over(e) ? 'over' : ''}" style="--c:${col(e.kind)}" title="${esc(e.nameEn || e.name)}"><span class="disc">${svg(e.kind)}</span></div>` });

  // ---- Popups ----
  const row = (e) => `<div><span class="t">${esc(when(e, true))}</span><span><span class="n"><i style="--k:${col(e.kind)}"></i>${esc(e.nameEn || e.name)}</span><span class="v">${esc([e.venue, e.genre].filter(Boolean).join(' · '))}</span></span></div>`;
  function cityPopup(c, full) {
    const kinds = Object.entries(c.kinds).sort((a, b) => b[1] - a[1]).map(([k, n]) => `<span style="--c:${col(k)}">${lbl(k)} ${n}</span>`).join('');
    const list = full ? full.events : c.top;
    return `<div class="pop hpop" data-key="${esc(c.key)}"><h3>${esc(cityName(c))}</h3><div class="meta"><b>${c.n} happening${c.n === 1 ? '' : 's'}</b> today and tonight</div>
      <div class="hk">${kinds}</div><div class="hl">${list.map(row).join('')}</div>
      ${!full && c.n > c.top.length ? `<button class="link" data-hall="${esc(c.key)}" style="margin-top:8px">Show all ${c.n}</button>` : full && full.total > full.events.length ? `<div class="meta" style="margin-top:6px">First ${full.events.length} of ${full.total}</div>` : ''}
      <div class="acts"><button class="btn sm" data-hzoom="${c.lat},${c.lon}">Venues</button></div></div>`;
  }
  function eventPopup(e) {
    const c = { city: e.city, country: e.country, cc: e.cc };
    const link = e.src === 'tm' ? 'Tickets' : e.src === 'ra' ? 'Resident Advisor' : 'Wikipedia';
    return `<div class="pop hpop" style="--c:${col(e.kind)}"><h3>${esc(e.nameEn || e.name)}</h3>
      <div class="meta"><span class="badge st" style="color:var(--c);border-color:color-mix(in srgb,var(--c) 45%,transparent)">${lbl(e.kind)}</span>${e.genre ? ` ${esc(e.genre)}` : ''}</div>
      ${e.artists ? `<div class="meta">${esc(e.artists)}</div>` : ''}
      <div class="meta">${esc([e.venue, cityName(c)].filter(Boolean).join(' · '))}${e.approx ? ' <span class="dim">· approx. location</span>' : ''}</div>
      <div class="meta"><b>${esc(when(e))}</b>${e.price ? ` · ${esc(e.price)}` : ''}${e.going ? ` · ${e.going} going` : ''}${over(e) ? ' · started' : ''}</div>
      ${e.url ? `<div class="acts"><a class="btn sm" href="${safeUrl(e.url)}" target="_blank" rel="noopener">${link} ↗</a></div>` : ''}</div>`;
  }
  document.addEventListener('click', async (x) => {
    const zoom = x.target.closest('.hpop [data-hzoom]'), all = x.target.closest('.hpop [data-hall]');
    if (zoom) { x.preventDefault(); const [lat, lon] = zoom.dataset.hzoom.split(',').map(Number); map.closePopup(); map.flyTo([lat, lon], Math.max(10, map.getZoom()), { duration: .8 }); }
    else if (all) {
      x.preventDefault();
      const key = all.dataset.hall, m = markers.get(`c:${key}`), c = data?.cities?.find((y) => y.key === key); if (!m || !c) return;
      try { const full = await (await fetch(`/api/happenings/city?key=${encodeURIComponent(key)}&kinds=${kindsParam()}`)).json(); m.setPopupContent(cityPopup(c, full)); } catch { /* keep */ }
    }
  }, true);

  // ---- Data ----
  const kindsParam = () => (off.size ? Object.keys(KINDS).filter((k) => !off.has(k)).join(',') : '');
  const bboxParam = () => { const b = map.getBounds().pad(0.3); return [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()].map((v) => v.toFixed(3)).join(','); };
  let poll = null, barPoll = null, request = null, barRequest = null;
  const active = () => on && Object.keys(KINDS).some(k => !off.has(k));
  function syncActivity() {
    if (!active()) {
      clearTimeout(timer); clearInterval(poll); poll = null;
      request?.abort(); request = null; data = null; mode = null; clear();
      if (map.hasLayer(layer)) map.removeLayer(layer);
    } else { if (!map.hasLayer(layer)) layer.addTo(map); if (!poll) poll = setInterval(() => { if (!document.hidden) load(); }, 5 * 60_000); }
    if (!on || off.has('nightlife')) { clearInterval(barPoll); barPoll = null; barRequest?.abort(); barRequest = null; bars = null; }
    else if (!barPoll) barPoll = setInterval(() => { if (!document.hidden) loadBars(); }, 5 * 60_000);
  }
  async function load() {
    syncActivity();
    if (!active()) { renderLegend(); return; }
    request?.abort(); const current = request = new AbortController();
    try { const next = await (await fetch(`/api/happenings?bbox=${bboxParam()}&zoom=${map.getZoom().toFixed(2)}&kinds=${kindsParam()}`, { signal: current.signal })).json(); if (!active() || current !== request) return; data = next; } catch { return; }
    render();
  }
  async function loadBars() {
    syncActivity(); if (!on || off.has('nightlife')) return;
    barRequest?.abort(); const current = barRequest = new AbortController();
    try { const next = await (await fetch('/api/happenings?bbox=-180,-85,180,85&zoom=2&kinds=nightlife', { signal: current.signal })).json(); if (!on || off.has('nightlife') || current !== barRequest) return; bars = next; } catch { return; }
    renderLegend();
  }
  function flyToCity(c) {
    map.closePopup();
    // Open the bubble only once the flight has landed: a popup's auto-pan would cut the animation short.
    const open = (tries) => { const m = markers.get(`c:${c.key}`); if (m) m.openPopup(); else if (tries > 0) setTimeout(() => open(tries - 1), 400); };
    map.once('moveend', () => setTimeout(() => open(8), 500));
    map.flyTo([c.lat, c.lon], Math.max(Math.min(map.getZoom(), 8), 7), { duration: .9 });
  }
  function clear() { for (const m of markers.values()) m.remove(); markers.clear(); }
  // Zoomed out, keep one bubble per patch of screen (the busiest city wins) so Europe is readable at zoom 3; the
  // dropped cities come back as you zoom in. At the widest zooms single-event cities are left out altogether.
  function thinCities(cities) {
    const z = map.getZoom(); if (z >= 7) return cities;
    const cell = z <= 3 ? 48 : z <= 4 ? 40 : 34, min = z <= 3 ? 2 : 1, keep = new Map();
    for (const c of cities) {
      if (c.n < min) continue;
      const p = map.latLngToContainerPoint([c.lat, c.lon]); const k = `${Math.floor(p.x / cell)},${Math.floor(p.y / cell)}`;
      const cur = keep.get(k); if (!cur || c.n > cur.n) keep.set(k, c);
    }
    return [...keep.values()];
  }
  function render() {
    if (!on) { clear(); return; }
    if (!data) return;
    if (data.mode !== mode) { clear(); mode = data.mode; }
    const seen = new Set();
    if (mode === 'cities') {
      const b = sizeBucket();
      for (const c of thinCities(data.cities)) {
        const id = `c:${c.key}`; seen.add(id);
        let m = markers.get(id);
        if (!m) { m = L.marker([c.lat, c.lon], { icon: cityIcon(c), zIndexOffset: 200 }).addTo(layer); m.bindPopup(() => cityPopup(data.cities.find((y) => y.key === c.key) || c), { maxWidth: 380, autoPanPadding: [40, 60] }); markers.set(id, m); }
        else { m.setLatLng([c.lat, c.lon]); if (m.options.n !== c.n || m.options.b !== b) m.setIcon(cityIcon(c)); }
        m.options.n = c.n; m.options.b = b;
      }
    } else {
      for (const e of data.events) {
        seen.add(e.id);
        let m = markers.get(e.id);
        if (!m) { m = L.marker([e.lat, e.lon], { icon: eventIcon(e), riseOnHover: true, zIndexOffset: 150 }).addTo(layer); m.bindPopup(() => eventPopup(data.events.find((y) => y.id === e.id) || e), { maxWidth: 360, autoPanPadding: [40, 60] }); markers.set(e.id, m); }
      }
    }
    for (const [id, m] of markers) if (!seen.has(id)) { m.remove(); markers.delete(id); }
    renderLegend();
  }

  // ---- Legend ----
  function renderLegend() {
    const st = data?.status, n = st ? st.count : 0;
    const count = !on ? '' : st ? `${n >= 1000 ? (n / 1000).toFixed(1) + 'k' : n} today` : '';
    const sub = Object.keys(KINDS).filter((k) => k !== 'nightlife').map((k) => `<span class="${off.has(k) ? 'off' : ''}" data-k="${k}" title="Toggle ${lbl(k)}"><i style="background:${col(k)}"></i>${lbl(k)}</span>`).join('');
    const note = !on ? '' : st && !st.tm.enabled ? 'Club nights and festivals only. Add a free <code>TICKETMASTER_API_KEY</code> for concerts, sports and theatre.' : st?.tm.lastError ? `Ticketmaster: ${esc(st.tm.lastError)}` : data?.mode === 'cities' ? 'Bubbles are cities; zoom in for venues.' : '';
    $('#happeningItems').innerHTML = `<div class="lg hp ${on ? '' : 'off'}" style="--c:#d97757" title="Concerts, sports, theatre, festivals happening today (Ticketmaster + Wikidata)"><i class="lgi">${NM.legendIcon('music')}</i><span class="lbl">Happenings</span><span class="n">${count}</span></div>`
      + (on ? `<div class="hp-sub">${sub}</div>${note ? `<div id="happeningNote">${note}</div>` : ''}` : '');
    $('#happeningItems').querySelector('.lg').onclick = () => { on = !on; ls.set('nm.happenings', on ? 'on' : 'off'); load(); loadBars(); };
    $('#happeningItems').querySelectorAll('.hp-sub span').forEach((s) => s.onclick = () => { const k = s.dataset.k; off.has(k) ? off.delete(k) : off.add(k); ls.set('nm.hkoff', JSON.stringify([...off])); clear(); data = null; load(); });
    renderBars();
  }
  // Bars & clubs: its own box. Only venues with something on tonight (club nights from Resident Advisor, anything
  // Ticketmaster lists at a bar, pub or club), at every zoom, with the busiest cities right now.
  function renderBars() {
    const barsOn = on && !off.has('nightlife');
    const total = bars?.total || 0, top = (bars?.cities || []).slice(0, 4);
    const count = !on ? '' : bars ? `${total >= 1000 ? (total / 1000).toFixed(1) + 'k' : total} tonight` : '';
    const list = barsOn && top.length ? `<div class="el-next">${top.map((c) => `<div data-key="${esc(c.key)}" style="--c:${col('nightlife')}" title="${esc(cityName(c))}: ${c.n} bars & clubs with something on"><i></i><span>${esc(cityName(c))}</span><b>${c.n}</b></div>`).join('')}</div>` : '';
    const note = !barsOn ? '' : bars && !total ? 'Nothing listed at bars or clubs right now (listings come from Resident Advisor and Ticketmaster).' : '';
    $('#barItems').innerHTML = `<div class="lg bc ${barsOn ? '' : 'off'}" style="--c:${col('nightlife')}" title="Bars, pubs and clubs with something on tonight. Club nights from Resident Advisor; anything Ticketmaster lists at a bar or club."><i class="lgi">${NM.legendIcon('nightlife')}</i><span class="lbl">Bars &amp; clubs</span><span class="n">${count}</span></div>${list}${note ? `<div class="hp-note">${note}</div>` : ''}`;
    $('#barItems').querySelector('.lg').onclick = () => {
      if (!on) { on = true; ls.set('nm.happenings', 'on'); off.delete('nightlife'); } else off.has('nightlife') ? off.delete('nightlife') : off.add('nightlife');
      ls.set('nm.hkoff', JSON.stringify([...off])); clear(); data = null; load(); loadBars();
    };
    $('#barItems').querySelectorAll('.el-next div').forEach((d) => d.onclick = () => { const c = bars.cities.find((x) => x.key === d.dataset.key); if (c) flyToCity(c); });
  }

  map.on('moveend', () => { if (!active()) return; clearTimeout(timer); timer = setTimeout(load, 350); });
  renderLegend();
  load();
  loadBars();
  NM.happeningsNear = () => data; // reserved for event popups
  NM.layerStatus ||= {}; Object.defineProperty(NM.layerStatus, 'happenings', { enumerable: true, get: () => ({ enabled: active(), attached: map.hasLayer(layer), markers: markers.size, retainedData: !!data || !!bars, timers: Number(!!poll) + Number(!!barPoll) }) });
})();
