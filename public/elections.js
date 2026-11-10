/* Elections layer: markers for elections happening now or soon (from /api/elections), with a popup that shows the
   status, the related headlines currently on the map, and a shortcut to ask the desk about it. */
(() => {
  const NM = window.NewsMap; if (!NM || !window.L) return;
  const { map, $, esc, ls, ago, events, focusEvent, askDesk, glyphSvg } = NM;
  const STATUS = { voting: ['Voting today', '#d6b74e'], counting: ['Counting', '#e8904a'], results: ['Results', '#74b26f'], upcoming: ['Upcoming', '#6b9ce3'] };
  const NEWS_RE = /election|vote|voting|voter|ballot|\bpolls?\b|midterm|turnout|results?\b|candidate|runoff|referendum|landslide|concede|exit poll|count(ing)?\b/i;
  let list = [], on = ls.get('nm.elections', 'on') !== 'off';
  const markers = new Map();
  const ballot = NM.legendIcon('ballot');

  const when = (e) => (e.status === 'voting' ? 'today' : e.days > 0 ? `in ${e.days} day${e.days === 1 ? '' : 's'}` : `${-e.days} day${e.days === -1 ? '' : 's'} ago`);
  const fmtDate = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  const iconFor = (e) => L.divIcon({ className: '', iconSize: [32, 32], iconAnchor: [16, 16], popupAnchor: [0, -12],
    html: `<div class="epin ${e.status} ${e.level}" style="--c:${STATUS[e.status][1]}" title="${esc(e.label)}"><span class="ring"></span><span class="disc">${ballot}</span></div>` });

  // Headlines on the map that look like coverage of this election: same country, election wording, last 10 days,
  // and for a sub-national race the jurisdiction's name.
  function related(e) {
    const cut = Date.now() - 10 * 86400_000, out = [];
    const jur = e.level === 'sub' && e.juris ? new RegExp(e.juris.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
    for (const ev of events.values()) {
      if (Date.parse(ev.lastUpdate) < cut) continue;
      const text = `${ev.headline} ${ev.summary || ''}`;
      const sameCountry = (e.iso && ev.countryCode === e.iso) || (e.country && (ev.country === e.country || new RegExp(`\\b${e.country.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text)));
      if (!sameCountry || !NEWS_RE.test(text)) continue;
      if (jur && !jur.test(text)) continue;
      out.push(ev);
    }
    return out.sort((a, b) => Date.parse(b.lastUpdate) - Date.parse(a.lastUpdate)).slice(0, 6);
  }
  function popupHtml(e) {
    const [label, color] = STATUS[e.status];
    const rounds = e.dates.length > 1 ? `<div class="meta">Rounds: ${e.dates.map(fmtDate).join(' · ')}</div>` : '';
    const rel = related(e);
    const relHtml = rel.length
      ? `<div class="rel"><div class="rel-h">On the map now</div>${rel.map((ev) => `<a href="#" data-ev="${esc(ev.id)}"><span class="t">${ago(ev.lastUpdate)}</span>${esc(ev.headline)}</a>`).join('')}</div>`
      : `<div class="rel"><div class="rel-h">On the map now</div><div class="none">No related headlines yet${e.status === 'upcoming' && e.days > 3 ? '' : ' · results are usually reported within hours'}.</div></div>`;
    return `<div class="pop epop" style="--c:${color}"><h3>${esc(e.label)}</h3>
      <div class="meta"><span class="badge st">${label}</span> ${esc(e.country)}${e.juris && e.juris !== e.country ? ` · ${esc(e.juris)}` : ''} · ${esc(e.type)}</div>
      <div class="meta">${fmtDate(e.date)} · ${when(e)}</div>${rounds}${relHtml}
      <div class="acts"><button class="btn primary sm" data-ask="${esc(e.label)}">Ask the desk</button>${e.article ? `<a class="btn sm" href="${esc(e.article)}" target="_blank" rel="noopener">Wikipedia ↗</a>` : ''}<a class="btn sm" href="${esc(e.wikidata)}" target="_blank" rel="noopener">Wikidata ↗</a></div></div>`;
  }
  // Delegated, in the capture phase: popup content is re-rendered on zoom and refresh (which would drop per-element
  // handlers), and Leaflet stops click propagation at the popup, so a bubbling listener would never see it.
  document.addEventListener('click', (x) => {
    const ask = x.target.closest('.epop [data-ask]'), link = x.target.closest('.epop [data-ev]');
    if (ask) { x.preventDefault(); askDesk(`What is the latest on the ${ask.dataset.ask}? Summarize what the map's sources are reporting, including any results, and say how confirmed it is.`); }
    else if (link) { x.preventDefault(); focusEvent(link.dataset.ev); }
  }, true);

  function visible(e) { return on && (e.level === 'national' || map.getZoom() >= 5); }
  function render() {
    const seen = new Set();
    for (const e of list) {
      seen.add(e.id);
      let m = markers.get(e.id);
      if (!visible(e)) { if (m) { m.remove(); markers.delete(e.id); } continue; }
      if (!m) {
        m = L.marker([e.lat, e.lon], { icon: iconFor(e), riseOnHover: true, zIndexOffset: e.status === 'voting' ? 900 : 300 }).addTo(map);
        m.bindPopup(() => popupHtml(list.find((x) => x.id === e.id) || e), { maxWidth: 380, autoPanPadding: [40, 60] });
        markers.set(e.id, m);
      } else { m.setIcon(iconFor(e)); }
    }
    for (const [id, m] of markers) if (!seen.has(id)) { m.remove(); markers.delete(id); }
    renderLegend();
  }
  let poll = null, request = null;
  function syncActivity() {
    if (!on) { clearInterval(poll); poll = null; request?.abort(); request = null; list = []; for (const m of markers.values()) m.remove(); markers.clear(); }
    else if (!poll) poll = setInterval(load, 10 * 60_000);
  }
  async function load() {
    syncActivity(); if (!on) { renderLegend(); return; }
    request?.abort(); const current = request = new AbortController();
    try { const r = await (await fetch('/api/elections', { signal: current.signal })).json(); if (!on || current !== request) return; list = r.elections || []; NM.electionsStatus = r.status; } catch { /* keep */ }
    render();
    // Refresh an open popup's content only on data refresh, not on every zoom (re-setting content makes Leaflet re-pan).
    for (const [id, m] of markers) if (m.isPopupOpen()) { const e = list.find((x) => x.id === id); if (e) m.setPopupContent(popupHtml(e)); }
  }
  function renderLegend() {
    const nat = list.filter((e) => e.level === 'national');
    const today = list.filter((e) => e.status === 'voting' || e.status === 'counting');
    const soon = today.length ? today : nat.filter((e) => e.status === 'upcoming').slice(0, 3);
    const rank = (e) => (e.level === 'national' ? 0 : 2) + (e.status === 'voting' ? 0 : 1);
    const pick = (today.length ? today.slice().sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label)) : soon).slice(0, 4);
    const n = list.length ? `${nat.length}${list.length > nat.length ? ` +${list.length - nat.length} local` : ''}` : (NM.electionsStatus?.lastError ? 'error' : '');
    $('#electionItems').innerHTML = `<div class="lg el ${on ? '' : 'off'}" style="--c:#6b9ce3" title="Elections in the next 60 days (Wikidata). Local races show from zoom 5."><i class="lgi">${ballot}</i><span class="lbl">Elections</span><span class="n">${n}</span></div>`
      + (on && pick.length ? `<div class="el-next">${pick.map((e) => `<div data-id="${e.id}" style="--c:${STATUS[e.status][1]}" title="${esc(e.label)}"><i></i><span>${esc(e.label.replace(/^\d{4}\s+/, ''))}</span><b>${e.status === 'voting' ? 'today' : e.status === 'counting' ? 'counting' : when(e)}</b></div>`).join('')}</div>` : '');
    $('#electionItems').querySelector('.lg').onclick = () => { on = !on; ls.set('nm.elections', on ? 'on' : 'off'); syncActivity(); render(); if (on) load(); };
    $('#electionItems').querySelectorAll('.el-next div').forEach((d) => d.onclick = () => {
      const e = list.find((x) => x.id === d.dataset.id); if (!e) return;
      map.flyTo([e.lat, e.lon], Math.max(map.getZoom(), e.level === 'sub' ? 6 : 4), { duration: .8 });
      setTimeout(() => markers.get(e.id)?.openPopup(), 850);
    });
  }
  map.on('zoomend', () => { if (on) render(); });
  load();
  NM.layerStatus ||= {}; Object.defineProperty(NM.layerStatus, 'elections', { enumerable: true, get: () => ({ enabled: on, markers: markers.size, items: list.length, timers: Number(!!poll) }) });
})();
