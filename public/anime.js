/* Anime calendar: the week's airing schedule from AniList, a detail card per show, and the connected AniList account's
   own list (progress and status edited in place). Opened with the map mark at the top of the panel or /#anime; the
   news map keeps running underneath. Data from /api/anime/*, no Claude tokens. */
(() => {
  const NM = window.NewsMap; if (!NM) return;
  const { $, esc, safeUrl, ls } = NM;
  const root = $('#anime'); if (!root) return;
  const STATUS = { CURRENT: ['Watching', '#7fbf8f'], REPEATING: ['Rewatching', '#7fbf8f'], PLANNING: ['Planning', '#6b9ce3'], COMPLETED: ['Completed', '#9a8ad8'], PAUSED: ['Paused', '#d9a657'], DROPPED: ['Dropped', '#e06c6c'] };
  const LIST_ORDER = ['CURRENT', 'PLANNING', 'COMPLETED', 'PAUSED', 'DROPPED', 'REPEATING'];
  const state = {
    open: false, tab: ['calendar', 'list', 'season', 'stats', 'figures', 'board'].includes(ls.get('nm.animeTab', 'calendar')) ? ls.get('nm.animeTab', 'calendar') : 'calendar', q: '', onlyMine: ls.get('nm.animeMine') === 'on',
    listStatus: ls.get('nm.animeList', 'CURRENT'), sched: null, schedAt: 0, lists: null, account: null, mine: new Map(), busy: new Set(), detail: null,
  };
  const cal = $('#animeCal'), list = $('#animeList'), modal = $('#animeModal'), card = $('#animeCard'), foot = $('#animeFoot'), drop = $('#animeDrop'), searchBox = $('#animeSearch'), nowBar = $('#animeNow');
  const views = { calendar: cal, list, season: $('#animeSeason'), stats: $('#animeStats'), figures: $('#animeFigures'), board: $('#animeBoard') };
  // Replace a view's markup only when it changed, so a timer tick does not reset its scroll position.
  const put = (el, html) => { if (el._html !== html) { el.innerHTML = html; el._html = html; } };

  // ---- Time ----
  const dayKey = (ts) => { const d = new Date(ts * 1000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const hhmm = (ts) => new Date(ts * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const dayLabel = (d, i) => (i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : d.toLocaleDateString(undefined, { weekday: 'long' }));
  const monthDay = (d) => d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  function countdown(ts, duration) {
    const s = ts - Date.now() / 1000;
    if (s < 0 && -s < (duration || 24) * 60) return 'airing now';
    if (s < 0) { const m = -s; return `aired ${m < 3600 ? `${Math.floor(m / 60)}m` : m < 86400 ? `${Math.floor(m / 3600)}h` : `${Math.floor(m / 86400)}d`} ago`; }
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    return `in ${d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${Math.max(1, m)}m`}`;
  }
  const epLabel = (ep, total) => `Ep ${ep}${total ? `/${total}` : ''}`;

  // ---- Open / close ----
  // The calendar is for signed-in visitors only: the mark does nothing for anyone else.
  function setOpen(on) {
    if (on && !NM.authed()) return;
    state.open = on;
    root.classList.toggle('hidden', !on);
    document.body.classList.toggle('anime', on);
    ls.set('nm.mode', on ? 'anime' : 'news');
    if (on) {
      NM.clearToasts('news'); // news pop-ups already showing leave when the calendar opens
      if (location.hash !== '#anime') history.replaceState(null, '', `${location.pathname}#anime`);
      if (Date.now() - state.schedAt > 5 * 60_000) loadSchedule(); else render();
      if (!state.lists) loadLists();
      loadNow();
    } else {
      if (location.hash === '#anime') history.replaceState(null, '', location.pathname);
      closeDetail();
      setTimeout(() => NM.map.invalidateSize(), 50);
    }
  }
  // Shift-click: admin. (Ctrl-click anywhere, this mark included, is the status page: statusview.js.)
  const modClick = (e) => { if (e.shiftKey) { location.href = '/admin'; return true; } return false; };
  $('#brandBtn').onclick = (e) => { if (!modClick(e)) setOpen(true); };
  $('#animeBack').onclick = (e) => { if (!modClick(e)) setOpen(false); };
  document.addEventListener('keydown', (e) => {
    if (!state.open) return;
    if (e.key === 'Escape') { if (document.querySelector('#notesModal:not(.hidden), #fwModal:not(.hidden), #boardModal:not(.hidden)')) return; e.stopPropagation(); if (!modal.classList.contains('hidden')) closeDetail(); else if (!drop.classList.contains('hidden')) hideDrop(); else if (document.activeElement === searchBox && searchBox.value) { searchBox.value = ''; state.q = ''; render(); } else setOpen(false); }
    if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) { e.preventDefault(); e.stopPropagation(); searchBox.focus(); }
  }, true);

  // ---- Data ----
  async function loadSchedule() {
    if (!state.sched) cal.innerHTML = '<div class="an-empty">Loading this week’s schedule…</div>';
    try {
      const j = await (await fetch('/api/anime/schedule')).json();
      state.sched = j; state.schedAt = Date.now(); state.account = j.account; scheduleAlerts();
      const mfc = root.querySelector('.an-mfc'); if (mfc) { mfc.classList.toggle('hidden', !j.mfc); if (j.mfc) mfc.href = `https://myfigurecollection.net/profile/${encodeURIComponent(j.mfc)}`; }
    } catch (e) { if (!state.sched) cal.innerHTML = `<div class="an-empty">Could not load the schedule: ${esc(e.message)}</div>`; return; }
    render();
  }
  async function loadLists(force = false) {
    if (state.account && !state.account.connected) { state.lists = []; rebuildMine(); render(); return; }
    try {
      const response = await fetch(`/api/anime/list${force ? '?refresh=1' : ''}`);
      if (!response.ok) throw new Error('Sign in to load your list');
      const j = await response.json();
      state.lists = j.lists || []; state.listsVer = j.version ?? null; // the server's write count this list is from (see loadNow)
    } catch { state.lists = state.lists || []; }
    rebuildMine(); render();
  }
  function rebuildMine() {
    state.mine = new Map();
    for (const l of state.lists || []) for (const e of l.entries) if (!state.mine.has(e.id) || l.status === e.status) state.mine.set(e.id, e);
    scheduleAlerts();
  }
  async function save(mediaId, patch) {
    state.busy.add(mediaId); renderBusy();
    try {
      const r = await fetch('/api/anime/entry', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mediaId, ...patch }) });
      const j = await r.json(); if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      const cur = state.mine.get(mediaId) || { id: mediaId, progress: 0 };
      state.mine.set(mediaId, { ...cur, entryId: j.id, status: j.status, progress: j.progress });
      await loadLists(true);
    } catch (e) { note(`AniList refused: ${e.message}`); }
    finally { state.busy.delete(mediaId); render(); }
  }
  async function remove(mediaId) {
    const e = state.mine.get(mediaId); if (!e?.entryId) return;
    state.busy.add(mediaId); renderBusy();
    try {
      const r = await fetch(`/api/anime/entry/${e.entryId}`, { method: 'DELETE' }); const j = await r.json(); if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      state.mine.delete(mediaId); await loadLists(true);
    } catch (err) { note(`AniList refused: ${err.message}`); }
    finally { state.busy.delete(mediaId); render(); }
  }
  let noteT; function note(msg) { foot.dataset.note = msg; renderFoot(); clearTimeout(noteT); noteT = setTimeout(() => { delete foot.dataset.note; renderFoot(); }, 6000); }

  // ---- Rendering ----
  const matches = (m) => !state.q || `${m.title} ${m.romaji} ${m.native} ${m.studio || ''} ${(m.genres || []).join(' ')}`.toLowerCase().includes(state.q);
  const tag = (mediaId) => { const e = state.mine.get(mediaId); return e && STATUS[e.status] ? `<span class="st">${STATUS[e.status][0]}</span>` : ''; };
  const col = (mediaId) => { const e = state.mine.get(mediaId); return e && STATUS[e.status] ? STATUS[e.status][1] : ''; };
  // tick: the 30 s countdown refresh, which leaves an open detail card alone (rewriting it closed a status menu in use).
  function render({ tick = false } = {}) {
    for (const b of $('#animeTabs').children) b.classList.toggle('on', b.dataset.tab === state.tab);
    for (const [name, el] of Object.entries(views)) el.classList.toggle('hidden', state.tab !== name);
    ({ calendar: renderCal, list: renderList, season: renderSeason, stats: renderStats, figures: renderFigures, board: () => NM.board?.show() })[state.tab]();
    renderAcct(); renderFoot(); if (!tick) renderDetail();
  }
  // One day's episodes with back-to-back episodes of the same show (a marathon) folded into one run, kept where
  // the show first appears in the day.
  function epRuns(items) {
    const shows = new Map();
    items.forEach((it, at) => { if (!shows.has(it.id)) shows.set(it.id, []); shows.get(it.id).push({ it, at }); });
    const runs = [];
    for (const eps of shows.values()) {
      eps.sort((a, b) => a.it.episode - b.it.episode || a.at - b.at);
      let run = null;
      for (const { it, at } of eps) {
        if (run && it.episode === run.items[run.items.length - 1].episode + 1) { run.items.push(it); run.at = Math.min(run.at, at); }
        else runs.push(run = { at, items: [it] });
      }
    }
    return runs.sort((a, b) => a.at - b.at).map((r) => r.items);
  }
  function renderCal() {
    if (!state.sched) return;
    const items = state.sched.items.filter((i) => matches(i) && (!state.onlyMine || state.mine.has(i.id)));
    const now = new Date(); now.setHours(0, 0, 0, 0);
    const days = [];
    for (let i = 0; i < 7; i++) { const d = new Date(now.getTime() + i * 86400_000 + 3600_000); d.setHours(0, 0, 0, 0); days.push({ d, key: dayKey(d.getTime() / 1000), i, items: [] }); }
    const byKey = new Map(days.map((d) => [d.key, d]));
    for (const it of items) byKey.get(dayKey(it.airingAt))?.items.push(it);
    const nowS = Date.now() / 1000;
    const over = (it) => it.airingAt < nowS - (it.duration || 24) * 60;
    const row = (run) => {
      // A run of several episodes stands in for the one that is on now or up next (the last one once all have aired).
      const first = run[0], last = run[run.length - 1], it = run.find((e) => !over(e)) || last;
      const eps = run.length > 1 ? `Eps ${first.episode}–${last.episode}${it.episodes ? `/${it.episodes}` : ''}` : epLabel(it.episode, it.episodes);
      const from = hhmm(first.airingAt), to = hhmm(last.airingAt);
      return `
      <div class="an-ep${over(last) ? ' aired' : ''}${state.mine.has(it.id) ? ' mine' : ''}" data-id="${it.id}" data-sid="${it.scheduleId}" style="--c:${esc(col(it.id) || it.color || '')}">
        <img src="${safeUrl(it.cover)}" alt="" loading="lazy" /><div class="i"><div class="t">${esc(it.title)}</div><div class="m"><b>${eps}</b><span>${from === to ? from : `${from}–${to}`}</span><span class="cd">${countdown(it.airingAt, it.duration)}</span>${tag(it.id)}</div></div></div>`;
    };
    cal.innerHTML = days.map((day) => { const runs = epRuns(day.items); return `<div class="an-day${day.i === 0 ? ' today' : ''}"><div class="an-dayh">${dayLabel(day.d, day.i)} <span class="d">${monthDay(day.d)}</span><span class="n">${runs.length || ''}</span></div><div class="an-dayl">${runs.length ? runs.map(row).join('')
      : `<div class="an-empty">${state.q || state.onlyMine ? 'Nothing matches' : 'Nothing scheduled'}</div>`}</div></div>`; }).join('');
    if (!state.sched.items.length) cal.innerHTML = `<div class="an-empty">${state.sched.error ? `AniList could not be reached: ${esc(state.sched.error)}` : 'The schedule is being fetched; try again in a moment.'}</div>`;
  }
  function renderList() {
    if (state.account?.loginRequired) { list.innerHTML = '<div class="an-gate">Sign in to view your private AniList list.<br><a class="btn primary" href="/admin">Sign in</a></div>'; return; }
    if (!state.account) { list.innerHTML = ''; return; }
    if (!state.account.connected) {
      list.innerHTML = `<div class="an-gate">${state.account.configured ? `<b>Your AniList list</b><br>Connect your AniList account to see your watching and planning lists here, mark episodes watched from the calendar and change a show's status.${state.account.expired ? '<br><br>The previous connection has expired.' : ''}<br><a class="btn primary" href="/auth/anilist">Connect AniList</a>` : `<b>AniList is not set up</b><br>Create a client at anilist.co/settings/developer with redirect URL <code>${esc(state.account.redirectUri)}</code>, put its ID and secret in <code>.env</code> as <code>ANILIST_CLIENT_ID</code> / <code>ANILIST_CLIENT_SECRET</code>, and restart.`}</div>`;
      return;
    }
    if (!state.lists) { list.innerHTML = '<div class="an-empty">Loading your list…</div>'; return; }
    const groups = new Map(LIST_ORDER.map((s) => [s, []]));
    const seen = new Set();
    for (const l of state.lists) for (const e of l.entries) { const k = `${e.status}:${e.id}`; if (seen.has(k) || !groups.has(e.status)) continue; seen.add(k); groups.get(e.status).push(e); }
    if (!groups.get(state.listStatus)?.length && groups.get('CURRENT')?.length) state.listStatus = 'CURRENT';
    const entries = (groups.get(state.listStatus) || []).filter(matches);
    if (state.listStatus === 'CURRENT' || state.listStatus === 'REPEATING') entries.sort((a, b) => (b.next?.at ? 1 : 0) - (a.next?.at ? 1 : 0) || (a.next?.at || 0) - (b.next?.at || 0) || b.updatedAt - a.updatedAt);
    else entries.sort((a, b) => b.updatedAt - a.updatedAt);
    list.innerHTML = `<div class="an-lstabs">${LIST_ORDER.map((s) => `<button data-status="${s}" class="${s === state.listStatus ? 'on' : ''}">${STATUS[s][0]}<span class="n">${groups.get(s).length}</span></button>`).join('')}</div>
      <div class="an-grid">${entries.length ? entries.map((e) => {
        const pct = e.episodes ? Math.min(100, Math.round(100 * e.progress / e.episodes)) : 0;
        const next = e.next ? `<span class="cd">${epLabel(e.next.episode, e.episodes)} ${countdown(e.next.at)}</span>` : '';
        return `<div class="an-card-s" data-id="${e.id}" style="--c:${esc(STATUS[e.status]?.[1] || e.color || '')}"><img src="${safeUrl(e.cover)}" alt="" loading="lazy" /><div class="i"><div class="t">${esc(e.title)}</div>${next ? `<div class="m">${next}</div>` : ''}<div class="m"><span>${e.format ? esc(e.format.replace('_', ' ')) : ''}${e.score ? ` · ★ ${e.score}` : ''}</span>${stepper(e)}</div>${e.episodes ? `<div class="an-bar"><i style="width:${pct}%"></i></div>` : ''}</div></div>`;
      }).join('') : `<div class="an-empty">${state.q ? 'Nothing matches.' : 'This list is empty.'}</div>`}</div>`;
  }
  function stepper(e) {
    const busy = state.busy.has(e.id), max = e.episodes || 9999;
    return `<span class="an-prog" data-id="${e.id}"><button data-d="-1" ${busy || e.progress <= 0 ? 'disabled' : ''} title="One episode back">−</button><span>${e.progress}${e.episodes ? ` / ${e.episodes}` : ''}</span><button data-d="1" ${busy || e.progress >= max ? 'disabled' : ''} title="Watched one more">+</button></span>`;
  }
  function renderBusy() { for (const el of root.querySelectorAll('.an-prog')) if (state.busy.has(Number(el.dataset.id))) for (const b of el.querySelectorAll('button')) b.disabled = true; }
  function renderAcct() { mineBtn.classList.toggle('hidden', !state.account?.connected); }
  function renderFoot() {
    const s = state.sched, a = state.account;
    const who = a?.connected && a.user ? `<span class="acct"><a href="${safeUrl(a.user.url)}" target="_blank" rel="noopener" title="Open your AniList profile">${esc(a.user.name)}</a> · <button class="link" id="animeDisconnect">disconnect</button></span>` : a?.configured ? '<span class="acct"><a href="/auth/anilist">connect AniList</a></span>' : '';
    foot.innerHTML = foot.dataset.note ? `<span class="err">${esc(foot.dataset.note)}</span>${who}` : s ? `<span>${s.items.length} episodes this week · times are local</span><span>schedule from AniList${s.fetchedAt ? `, ${NM.ago(s.fetchedAt)}` : ''}${s.stale ? ' · <span class="warn">stale</span>' : ''}</span>${who}` : who;
    const d = $('#animeDisconnect'); if (d) d.onclick = async () => { await fetch('/api/anime/disconnect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); state.lists = null; state.mine = new Map(); await loadSchedule(); state.lists = []; render(); };
  }

  // ---- Season: a whole season's lineup, next season first, with one click to put a show straight under Watching (no
  //      confirm step, the owner's call). Shows on the list look like the calendar's rows: status colour, bar, tag. ----
  const SEASONS = ['WINTER', 'SPRING', 'SUMMER', 'FALL'];
  const seasonData = new Map(), seasonIndex = new Map(); // "FALL-2026" -> { items } | { loading } | { error }; media id -> item
  let seasonOff = 1;
  function seasonAt(off) { const d = new Date(), i = Math.floor(d.getMonth() / 3) + off; return { season: SEASONS[((i % 4) + 4) % 4], year: d.getFullYear() + Math.floor(i / 4) }; }
  async function loadSeason(s, key) {
    seasonData.set(key, { loading: true });
    try {
      const r = await fetch(`/api/anime/season?season=${s.season}&year=${s.year}`); const j = await r.json();
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      seasonData.set(key, { items: j.items || [] }); for (const m of j.items || []) seasonIndex.set(m.id, m);
    } catch (e) { seasonData.set(key, { error: e.message, at: Date.now() }); }
    if (state.tab === 'season') render();
  }
  function renderSeason() {
    const s = seasonAt(seasonOff), key = `${s.season}-${s.year}`; let d = seasonData.get(key);
    if (!d || (d.error && Date.now() - d.at > 60_000)) { loadSeason(s, key); d = { loading: true }; }
    const items = (d.items || []).filter((m) => matches(m) && (!state.onlyMine || state.mine.has(m.id)));
    const label = `${s.season[0]}${s.season.slice(1).toLowerCase()} ${s.year}`, connected = state.account?.connected;
    const arrow = (dir, path) => `<button class="icon xs" type="button" data-soff="${dir}" aria-label="${dir < 0 ? 'Previous' : 'Next'} season"><svg viewBox="0 0 24 24"><path d="${path}"/></svg></button>`;
    put(views.season, `<div class="an-snav">${arrow(-1, 'M15 6l-6 6 6 6')}<b>${label}</b>${arrow(1, 'M9 6l6 6-6 6')}<span class="n">${d.items ? `${items.length} title${items.length === 1 ? '' : 's'}${seasonOff === 0 ? ' · this season' : seasonOff === 1 ? ' · next season' : ''}` : ''}</span></div>
      <div class="an-grid">${d.loading ? '<div class="an-empty">Loading the lineup…</div>' : d.error ? `<div class="an-empty">AniList could not be reached: ${esc(d.error)}</div>` : items.length ? items.map((m) => {
        const facts = [m.format?.replace('_', ' '), m.episodes ? `${m.episodes} ep` : '', m.score ? `★ ${m.score}%` : '', m.studio].filter(Boolean).join(' · ');
        return `<div class="an-card-s${state.mine.has(m.id) ? ' mine' : ''}" data-id="${m.id}" style="--c:${esc(col(m.id) || m.color || '')}"><img src="${safeUrl(m.cover)}" alt="" loading="lazy" /><div class="i"><div class="t">${esc(m.title)}</div><div class="m"><span>${esc(facts)}</span></div><div class="m g">${esc((m.genres || []).slice(0, 3).join(', '))}</div><div class="m">${m.next ? `<span class="cd">${epLabel(m.next.episode, m.episodes)} ${countdown(m.next.at)}</span>` : '<span></span>'}${tag(m.id) || (connected ? `<button class="btn sm an-watch" type="button" data-watch="${m.id}" style="--c:${STATUS.CURRENT[1]}" title="Add to Watching" ${state.busy.has(m.id) ? 'disabled' : ''}>+ Watch</button>` : '')}</div></div></div>`;
      }).join('') : `<div class="an-empty">${state.q || state.onlyMine ? 'Nothing matches.' : 'Nothing announced for this season yet.'}</div>`}</div>`);
  }

  // ---- Stats: totals and the last twelve weeks, from the account's AniList activity ----
  let stats = null, statsAt = 0, statsErr = null, statsLoading = false;
  async function loadStats() {
    if (statsLoading) return; statsLoading = true;
    try { const r = await fetch('/api/anime/stats'); const j = await r.json(); if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`); stats = j; statsErr = null; }
    catch (e) { statsErr = e.message; }
    statsAt = Date.now(); statsLoading = false;
    if (state.tab === 'stats') render();
  }
  const gate = (el) => {
    if (state.account?.loginRequired) { put(el, '<div class="an-gate">Sign in to see this.<br><a class="btn primary" href="/admin">Sign in</a></div>'); return true; }
    return false;
  };
  function renderStats() {
    const el = views.stats;
    if (gate(el)) return;
    if (!state.account) { put(el, ''); return; }
    if (!state.account.connected) { put(el, '<div class="an-gate"><b>Watch history</b><br>Connect your AniList account to see how much you watch.<br><a class="btn primary" href="/auth/anilist">Connect AniList</a></div>'); return; }
    if (Date.now() - statsAt > 10 * 60_000) loadStats();
    if (!stats) { put(el, `<div class="an-empty">${statsErr ? `AniList could not be reached: ${esc(statsErr)}` : 'Loading your history…'}</div>`); return; }
    const t = stats.totals, weeks = stats.weeks, max = Math.max(1, ...weeks.map((w) => w.episodes)), cur = weeks[weeks.length - 1] || { episodes: 0, minutes: 0 };
    const total12 = weeks.reduce((n, w) => n + w.episodes, 0), hours = (min) => (min >= 600 ? Math.round(min / 60) : Math.round(min / 6) / 10);
    const tile = (v, k) => `<div class="an-tile"><b>${v}</b><span>${k}</span></div>`;
    const wk = (ms) => new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    // ISO 8601 week: Monday to Sunday (the server's buckets), numbered by the year its Thursday falls in, so week 1 is the one holding 4 January.
    const iso = (ms) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + 3 - ((d.getDay() + 6) % 7)); const y = d.getFullYear(); return { year: y, week: Math.floor(Math.round((d - new Date(y, 0, 1)) / 864e5) / 7) + 1 }; };
    const wkName = (ms) => { const w = iso(ms); return `${w.year} Week ${w.week}`; };
    const wkSpan = (ms) => { const e = new Date(ms); e.setDate(e.getDate() + 6); return `${wk(ms)} to ${wk(e.getTime())}`; };
    put(el, `<div class="an-tiles">${tile(cur.episodes, `episodes this week (${cur.start ? wkName(cur.start) : 'no data'}) · ${hours(cur.minutes)} h`)}${tile(Math.round(total12 / weeks.length * 10) / 10, 'episodes a week, 12-week average')}${tile(NM.fmt(t.episodes), 'episodes in total')}${tile(`${(t.minutes / 1440).toFixed(1)} d`, 'time watched')}${tile(t.titles, 'titles')}${t.meanScore ? tile(t.meanScore, 'mean score') : ''}</div>
      <div class="an-sec"><h4>Episodes per week <small>ISO weeks, Monday to Sunday</small></h4><div class="an-bars">${weeks.map((w, i) => `<div class="b${i === weeks.length - 1 ? ' now' : ''}" title="${esc(wkName(w.start))} (${esc(wkSpan(w.start))}): ${w.episodes} episode${w.episodes === 1 ? '' : 's'}, ${hours(w.minutes)} h"><em>${w.episodes || ''}</em><i style="height:${Math.round(100 * w.episodes / max)}%"></i><span><b>${iso(w.start).year} <br><u>Week&nbsp;</u>${iso(w.start).week}</b><small>${esc(wk(w.start))}</small></span></div>`).join('')}</div></div>
      <div class="an-sec"><h4>Recent</h4><div class="an-acts">${stats.recent.length ? stats.recent.map((a) => `<div class="an-act" data-id="${a.id}"><img src="${safeUrl(a.cover)}" alt="" loading="lazy" /><div><b>${esc(a.title)}</b><span>${esc(a.status)}${a.progress ? ` ${esc(a.progress)}` : ''} · ${NM.ago(new Date(a.at).toISOString())}</span></div></div>`).join('') : '<div class="an-empty">No activity on AniList yet.</div>'}</div></div>`);
  }

  // ---- Figures: the collection read from a MyFigureCollection profile (the username is set on the admin page) ----
  let figs = null, figsErr = null, figsLoading = false, figsPolled = 0, figsAt = 0, figFilter = ls.get('nm.figFilter', 'owned');
  async function loadFigures() {
    if (figsLoading) return; figsLoading = true;
    try { const r = await fetch('/api/figures'); const j = await r.json(); if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`); figs = j; figsErr = null; }
    catch (e) { figsErr = e.message; }
    figsLoading = false; figsAt = Date.now(); if (state.tab === 'figures') render();
  }
  // MFC titles read "Series - Character - 1/7 - Version (Maker)": the character is the name, the rest is detail.
  function figParts(title) {
    const maker = title.match(/\(([^()]+)\)\s*$/), parts = title.replace(/\s*\([^()]+\)\s*$/, '').split(' - ').map((p) => p.trim()).filter(Boolean);
    if (parts.length < 2) return { name: parts[0] || title, series: '', version: '', maker: maker?.[1] || '' };
    const rest = parts.slice(2).filter((p) => !/^1\/\d+$/.test(p));
    return { name: parts[1], series: parts[0], version: rest.join(' · '), maker: maker?.[1] || '' };
  }
  function renderFigures() {
    const el = views.figures;
    if (gate(el)) return;
    if (figs && Date.now() - figsAt > 10 * 60_000) loadFigures();
    if (!figs) { if (!figsErr) loadFigures(); put(el, `<div class="an-empty">${figsErr ? `Could not load your figures: ${esc(figsErr)}` : 'Loading…'}</div>`); return; }
    if (figs.refreshing && Date.now() - figsPolled > 8000) { figsPolled = Date.now(); setTimeout(loadFigures, 8000); } // a read is in progress: look again shortly
    if (!figs.fetchedAt) {
      put(el, `<div class="an-gate"><b>Figures</b><br>${figs.refreshing ? `Reading ${esc(figs.user)}'s collection from MyFigureCollection. This takes about half a minute.` : figs.user ? `${figs.error ? `The last read of ${esc(figs.user)}'s profile failed: ${esc(figs.error)}.` : `${esc(figs.user)}'s collection has not been read yet.`}<br><a class="btn primary" href="/admin#integrations">Open the admin page</a>` : 'Set your MyFigureCollection username on the admin page and your collection appears here.<br><a class="btn primary" href="/admin#integrations">Open the admin page</a>'}</div>`);
      return;
    }
    if (!['owned', 'ordered', 'wished'].includes(figFilter) || (!figs.counts[figFilter] && figs.counts.owned)) figFilter = figs.counts[figFilter] ? figFilter : 'owned';
    const today = new Date(), thisMonth = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`;
    const items = figs.items.filter((f) => f.status === figFilter && (!state.q || f.title.toLowerCase().includes(state.q)));
    // Not out yet: by month, soonest first. Everything else: by release year, newest first. No date: last.
    const coming = new Map(), years = new Map(), undated = [];
    for (const f of items) {
      if (!f.release) undated.push(f);
      else if (f.release.slice(0, 7) >= thisMonth.slice(0, Math.min(7, f.release.length))) { const k = f.release.slice(0, 7); if (!coming.has(k)) coming.set(k, []); coming.get(k).push(f); }
      else { const k = f.release.slice(0, 4); if (!years.has(k)) years.set(k, []); years.get(k).push(f); }
    }
    const monthLabel = (k) => (k.length === 4 ? k : new Date(Number(k.slice(0, 4)), Number(k.slice(5, 7)) - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' }));
    const when = (r) => (r.length >= 7 ? new Date(Number(r.slice(0, 4)), Number(r.slice(5, 7)) - 1, 1).toLocaleDateString(undefined, { month: 'short', year: 'numeric' }) : r);
    // Prices: as published (mostly yen), with a conversion to the display currency when rates are known.
    const cur = figs.currency || 'USD', rates = figs.rates;
    const cash = (amount, currency) => { try { return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: amount >= 100 ? 0 : 2 }).format(amount); } catch { return `${amount} ${currency}`; } };
    const conv = (m) => (m && rates?.[m.currency] && rates[cur] ? m.amount / rates[m.currency] * rates[cur] : null);
    const priced = (m) => { if (!m) return ''; const c = m.currency !== cur ? conv(m) : null; return `${cash(m.amount, m.currency)}${c != null ? ` ≈ ${cash(c, cur)}` : ''}`; };
    const cardOf = (f) => {
      const p = figParts(f.title), sub = [p.series, p.version].filter(Boolean).join(' · '), meta = [f.scale, p.maker, f.release ? when(f.release) : ''].filter(Boolean).join(' · ');
      const price = f.retail ? `<span class="p" title="Retail price of the ${f.releases > 1 ? `latest of ${f.releases} releases` : 'release'}${f.retail.kind ? ` (${esc(f.retail.kind)})` : ''}">${esc(priced(f.retail))}${f.resale ? `<i class="${f.resale.stock ? '' : 'gone'}" title="Pre-owned: ${esc(f.resale.shops.map((s) => `${s.shop} ${cash(s.amount, f.resale.currency)}${s.stock ? '' : ' (sold out)'}`).join(', '))}${f.resale.buy ? `. AmiAmi buys it back for ${esc(priced({ amount: f.resale.buy, currency: f.resale.currency }))}` : ''}">Pre-owned ${esc(cash(conv(f.resale) ?? f.resale.amount, conv(f.resale) != null ? cur : f.resale.currency))}</i>` : f.offer ? `<i title="Current price at ${esc(f.offer.shop)}${f.offer.state ? `, ${esc(f.offer.state)}` : ''}">${esc(f.offer.shop)} ${esc(priced(f.offer))}</i>` : ''}</span>` : '';
      return `<a class="an-fig" href="https://myfigurecollection.net/item/${esc(f.id)}" target="_blank" rel="noopener" title="${esc(f.title)}">${f.image ? `<img src="${safeUrl(f.image)}" alt="" loading="lazy" />` : '<span class="ph"></span>'}<span class="t">${esc(p.name)}</span><span class="s">${esc(sub)}</span><span class="m">${esc(meta)}</span>${price}</a>`;
    };
    const sum = (list, key = 'retail') => { let total = 0, n = 0; for (const f of list) { const m = f[key], v = m ? (m.currency === cur ? m.amount : conv(m)) : null; if (v != null) { total += v; n++; } } return n ? { total, n } : null; };
    const section = (label, list, cls = '') => { const t = sum(list); return `<h4 class="an-fhead ${cls}">${esc(label)}<span class="n">${list.length}</span>${t ? `<span class="v">${esc(cash(t.total, cur))}</span>` : ''}</h4>${list.map(cardOf).join('')}`; };
    const all = sum(items), shops = sum(items, 'offer'), used = sum(items, 'resale'), back = sum(items.filter((f) => f.resale?.buy).map((f) => ({ b: { amount: f.resale.buy, currency: f.resale.currency } })), 'b');
    const byTitle = (a, b) => b.release.localeCompare(a.release) || a.title.localeCompare(b.title);
    const chip = (k, label) => `<button type="button" data-ffilter="${k}" class="${figFilter === k ? 'on' : ''}" ${figs.counts[k] ? '' : 'disabled'}>${label}<span class="n">${figs.counts[k]}</span></button>`;
    put(el, `<div class="an-lstabs">${chip('owned', 'Owned')}${chip('ordered', 'Ordered')}${chip('wished', 'Wished')}<span class="an-fmeta">${all ? `<b title="Retail price of the latest release of each figure, converted to ${esc(cur)}. Not resale value.">${esc(cash(all.total, cur))}</b> at retail${all.n < items.length ? ` (${all.n} of ${items.length} priced)` : ''} · ` : ''}${used ? `<b class="ok" title="Cheapest pre-owned price across AmiAmi, Suruga-ya and Mandarake for the ${used.n} figures they list. Sold-out listings count at their last price.${back ? ` AmiAmi would buy back the ones it lists for about ${esc(cash(back.total, cur))}.` : ''}">${esc(cash(used.total, cur))}</b> pre-owned (${used.n} found) · ` : shops ? `<b class="ok" title="What partner shops listed on MyFigureCollection ask today, for the ${shops.n} figures they have in stock.">${esc(cash(shops.total, cur))}</b> in shops now (${shops.n} listed) · ` : ''}${figs.refreshing ? 'reading the profile…' : `updated ${NM.ago(figs.fetchedAt)}`}${figs.error ? ' · <span class="warn">last read failed</span>' : ''}</span></div>
      <div class="an-figs">${items.length ? `${[...coming].sort(([a], [b]) => a.localeCompare(b)).map(([k, list]) => section(monthLabel(k), list.sort((a, b) => a.release.localeCompare(b.release)), 'soon')).join('')}${[...years].sort(([a], [b]) => b.localeCompare(a)).map(([k, list]) => section(k, list.sort(byTitle))).join('')}${undated.length ? section('No release date', undated.sort((a, b) => a.title.localeCompare(b.title))) : ''}` : `<div class="an-empty">${state.q ? 'Nothing matches.' : 'Nothing here.'}</div>`}</div>`);
  }

  // ---- Airing alerts: a desktop notification when a show you are watching airs (the page must be running) ----
  const bell = $('#animeBell'); let alertsOn = ls.get('nm.animeAlerts', 'on') === 'on';
  const alertTimers = new Map(); let alerted = []; try { alerted = JSON.parse(ls.get('nm.animeAlerted', '[]')) || []; } catch { alerted = []; }
  function fireAlert(it) {
    const key = String(it.scheduleId);
    if (!alertsOn || alerted.includes(key)) return;
    alerted = alerted.concat(key).slice(-300); ls.set('nm.animeAlerted', JSON.stringify(alerted));
    const body = `Episode ${it.episode}${it.episodes ? ` of ${it.episodes}` : ''} is airing now`;
    try {
      if ('Notification' in window && Notification.permission === 'granted') {
        const n = new Notification(it.title, { body, icon: it.cover || undefined, tag: `anime-${key}` });
        n.onclick = () => { window.focus(); setOpen(true); openDetail(it.id, it.scheduleId); };
      }
    } catch { /* the in-page toast below still shows */ }
    NM.showToast({
      kind: 'anime', color: '#7fbf8f', life: 20_000,
      html: `<div class="t">Airing now</div>${esc(it.title)} · Ep ${it.episode}`,
      onClick: () => { setOpen(true); openDetail(it.id, it.scheduleId); },
    });
  }
  function scheduleAlerts() {
    for (const t of alertTimers.values()) clearTimeout(t); alertTimers.clear();
    if (!alertsOn || !state.sched) return;
    const nowS = Date.now() / 1000;
    for (const it of state.sched.items) {
      const e = state.mine.get(it.id); if (!e || (e.status !== 'CURRENT' && e.status !== 'REPEATING')) continue;
      const dt = it.airingAt - nowS;
      if (dt <= 0 && dt > -15 * 60) fireAlert(it);
      else if (dt > 0 && dt < 24 * 3600) alertTimers.set(it.scheduleId, setTimeout(() => fireAlert(it), dt * 1000 + 500));
    }
  }
  const askPermission = () => { try { if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission(); } catch { /* not available here */ } };
  function renderBell() { bell.classList.toggle('on', alertsOn); bell.title = alertsOn ? 'Airing alerts are on: you are told when a show you are watching airs' : 'Airing alerts are off'; }
  bell.onclick = () => { alertsOn = !alertsOn; ls.set('nm.animeAlerts', alertsOn ? 'on' : 'off'); if (alertsOn) askPermission(); renderBell(); scheduleAlerts(); note(alertsOn ? 'Airing alerts on for shows you are watching.' : 'Airing alerts off.'); };
  renderBell();
  // Alerts need the schedule and the list even when the calendar is never opened; the desktop shell may ask for
  // notification permission without a click, a browser may not.
  setTimeout(() => { if (!alertsOn) return; if (window.__TAURI__) askPermission(); if (!state.sched) loadSchedule(); if (!state.lists) loadLists(); }, 4000);
  setInterval(() => { if (alertsOn && !state.open) { loadSchedule(); loadLists(); } }, 30 * 60_000);

  // Watch opens the show on AnimeViewer (anime.spherein.space), which finds it with AnimDL and plays it in the browser
  // from any device. Its address carries the AniList id and episode, so watch detection (server/watch.js) saves the
  // progress as it plays.
  const ANIME_SITE = 'https://anime.spherein.space';
  const nextEp = (m, mine) => (mine?.progress > 0 && (!m.episodes || mine.progress < m.episodes) ? mine.progress + 1 : 1);
  const watchUrl = (m, ep) => `${ANIME_SITE}/show/${encodeURIComponent(m.id)}?ep=${encodeURIComponent(ep)}`;
  // ---- Detail card ----
  function openDetail(id, scheduleId, given) {
    const it = (scheduleId && state.sched?.items.find((i) => i.scheduleId === scheduleId)) || state.sched?.items.find((i) => i.id === id) || state.mine.get(id) || given;
    if (!it) return;
    state.detail = { id, item: it, full: null, err: null };
    modal.classList.remove('hidden'); renderDetail();
    fetch(`/api/anime/media/${id}`).then((r) => r.json()).then((m) => { if (state.detail?.id === id) { state.detail.full = m.error ? null : m; renderDetail(); } }).catch(() => {});
  }
  function closeDetail() { state.detail = null; modal.classList.add('hidden'); card.innerHTML = ''; }
  modal.addEventListener('click', (e) => { if (e.target === modal) closeDetail(); });
  function renderDetail() {
    if (!state.detail) return;
    const it = state.detail.item, m = { ...it, ...(state.detail.full || {}) }, mine = state.mine.get(m.id), connected = state.account?.connected;
    const airing = it.airingAt ? `${epLabel(it.episode, m.episodes)} · ${new Date(it.airingAt * 1000).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })} · <span class="cd">${countdown(it.airingAt, m.duration)}</span>` : m.next ? `${epLabel(m.next.episode, m.episodes)} <span class="cd">${countdown(m.next.at, m.duration)}</span>` : '';
    const kv = [['Format', m.format?.replace('_', ' ')], ['Episodes', m.episodes ? `${m.episodes}${m.duration ? ` × ${m.duration} min` : ''}` : m.duration ? `${m.duration} min` : ''], ['Season', m.season], ['Studio', m.studio], ['Score', m.score ? `${m.score}%` : ''], ['Status', m.mediaStatus?.replace('_', ' ').toLowerCase()], ['Original title', m.native && m.native !== m.title ? m.native : m.romaji !== m.title ? m.romaji : '']].filter(([, v]) => v);
    const rel = (m.relations || []).slice(0, 6);
    card.innerHTML = `<button class="icon close" id="animeDetailClose" aria-label="Close"><svg viewBox="0 0 24 24"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg></button>
      <div class="hd"><img src="${safeUrl(m.coverLarge || m.cover)}" alt="" /><div class="i"><h3>${esc(m.title)}</h3><div class="sub">${airing}</div>
        <div class="tags">${(m.genres || []).map((g) => `<span>${esc(g)}</span>`).join('')}</div></div></div>
      <div class="bd">
        <div class="kv">${kv.map(([k, v]) => `<b>${k}</b><span>${esc(v)}</span>`).join('')}</div>
        <p class="desc">${esc(m.description || (state.detail.full ? 'No description.' : 'Loading…'))}</p>
        ${rel.length ? `<div class="rel">${rel.map((r) => `${esc(r.kind)}: <a href="https://anilist.co/anime/${r.id}" target="_blank" rel="noopener">${esc(r.title)}</a>`).join(' · ')}</div>` : ''}
        <div class="acts">
          ${connected ? `<select id="animeStatusSel" ${state.busy.has(m.id) ? 'disabled' : ''}><option value="">Not on my list</option>${LIST_ORDER.map((s) => `<option value="${s}" ${mine?.status === s ? 'selected' : ''}>${STATUS[s][0]}</option>`).join('')}</select>
            ${mine ? stepper({ ...m, progress: mine.progress }) : ''}
            ${it.airingAt && it.airingAt < Date.now() / 1000 && (!mine || mine.progress < it.episode) ? `<button class="btn sm" id="animeWatched" ${state.busy.has(m.id) ? 'disabled' : ''}>Watched ep ${it.episode}</button>` : ''}` : state.account?.configured ? `<a class="btn sm" href="/auth/anilist">Connect AniList to track this</a>` : ''}
          <a class="btn sm" style="margin-left:auto" href="${watchUrl(m, nextEp(m, mine))}" target="_blank" rel="noopener" title="Watch episode ${nextEp(m, mine)} on AnimeViewer">Watch ↗</a>
          <a class="btn sm" href="${safeUrl(m.url)}" target="_blank" rel="noopener">AniList ↗</a>${m.mal ? `<a class="btn sm" href="https://myanimelist.net/anime/${m.mal}" target="_blank" rel="noopener">MAL ↗</a>` : ''}
        </div>
      </div>`;
    $('#animeDetailClose').onclick = closeDetail;
    const sel = $('#animeStatusSel'); if (sel) sel.onchange = () => { if (!sel.value) remove(m.id); else save(m.id, { status: sel.value, progress: sel.value === 'COMPLETED' && m.episodes ? m.episodes : undefined }); };
    const w = $('#animeWatched'); if (w) w.onclick = () => save(m.id, { progress: it.episode, status: mine?.status && mine.status !== 'PLANNING' ? undefined : (m.episodes && it.episode >= m.episodes ? 'COMPLETED' : 'CURRENT') });
  }

  // ---- Events ----
  let lastRandomId = null;
  $('#animeRandom').onclick = async () => {
    const button = $('#animeRandom');
    button.disabled = true;
    try {
      if (!state.lists) await loadLists();
      if (!state.account?.connected) { note('Connect AniList to pick an anime from your Planned list.'); return; }
      const planned = [...state.mine.values()].filter((e) => e.status === 'PLANNING');
      if (!planned.length) { note('Your Planned list is empty. Add an anime to Planning first.'); return; }
      const choices = planned.length > 1 ? planned.filter((e) => e.id !== lastRandomId) : planned;
      const pick = choices[Math.floor(Math.random() * choices.length)];
      lastRandomId = pick.id;
      hideDrop();
      openDetail(pick.id, 0, pick); // only shows the pick: nothing opens until Watch is clicked
    } finally { button.disabled = false; }
  };
  root.addEventListener('click', (e) => {
    const step = e.target.closest('.an-prog button');
    if (step) { e.stopPropagation(); const id = Number(step.closest('.an-prog').dataset.id), cur = state.mine.get(id); if (cur) save(id, { progress: Math.max(0, cur.progress + Number(step.dataset.d)) }); return; }
    const ep = e.target.closest('.an-ep'); if (ep) { openDetail(Number(ep.dataset.id), Number(ep.dataset.sid)); return; }
    const watch = e.target.closest('[data-watch]'); if (watch) { e.stopPropagation(); save(Number(watch.dataset.watch), { status: 'CURRENT' }); return; }
    const nav = e.target.closest('[data-soff]'); if (nav) { seasonOff += Number(nav.dataset.soff); render(); return; }
    const ff = e.target.closest('[data-ffilter]'); if (ff) { figFilter = ff.dataset.ffilter; ls.set('nm.figFilter', figFilter); render(); return; }
    const act = e.target.closest('.an-act[data-id]'); if (act) { const a = stats?.recent.find((r) => r.id === Number(act.dataset.id)); openDetail(Number(act.dataset.id), 0, a ? { id: a.id, title: a.title, cover: a.cover } : null); return; }
    const c = e.target.closest('.an-card-s'); if (c) { openDetail(Number(c.dataset.id), 0, seasonIndex.get(Number(c.dataset.id))); return; }
    const t = e.target.closest('.an-lstabs button'); if (t) { state.listStatus = t.dataset.status; ls.set('nm.animeList', state.listStatus); render(); return; }
    const tab = e.target.closest('#animeTabs button'); if (tab) { state.tab = tab.dataset.tab; ls.set('nm.animeTab', state.tab); render(); }
  });
  card.addEventListener('click', (e) => {
    const step = e.target.closest('.an-prog button');
    if (step) { const id = Number(step.closest('.an-prog').dataset.id), cur = state.mine.get(id); if (cur) save(id, { progress: Math.max(0, cur.progress + Number(step.dataset.d)) }); }
  });
  // Typing filters the week and the list at once, and after a pause asks AniList itself: the dropdown under the box
  // lists matches from the whole catalogue, each opening the detail card (with the status menu to add it to a list).
  let qt, dt, dropSeq = 0, dropResults = [];
  searchBox.oninput = (e) => {
    clearTimeout(qt); clearTimeout(dt);
    qt = setTimeout(() => { state.q = e.target.value.trim().toLowerCase(); render(); }, 120);
    const q = e.target.value.trim();
    if (q.length < 2) { hideDrop(); return; }
    dt = setTimeout(() => searchAniList(q), 350);
  };
  searchBox.onfocus = () => { if (dropResults.length && searchBox.value.trim().length >= 2) drop.classList.remove('hidden'); };
  async function searchAniList(q) {
    const seq = ++dropSeq;
    drop.innerHTML = '<div class="an-drop-note">Searching AniList…</div>'; drop.classList.remove('hidden');
    try {
      const j = await (await fetch(`/api/anime/search?q=${encodeURIComponent(q)}`)).json();
      if (seq !== dropSeq) return;
      dropResults = j.results || [];
      if (j.error) { drop.innerHTML = `<div class="an-drop-note">${esc(j.error)}</div>`; return; }
      drop.innerHTML = dropResults.length ? dropResults.map((m) => { const e = state.mine.get(m.id); return `<div class="an-hit" data-id="${m.id}" style="--c:${esc(e && STATUS[e.status] ? STATUS[e.status][1] : '')}"><img src="${safeUrl(m.cover)}" alt="" loading="lazy" /><div class="i"><div class="t">${esc(m.title)}</div><div class="m">${[m.format?.replace('_', ' '), m.season, m.episodes ? `${m.episodes} ep` : '', m.score ? `★ ${m.score}` : ''].filter(Boolean).map(esc).join(' · ')}${e && STATUS[e.status] ? `<span class="st">${STATUS[e.status][0]}</span>` : ''}</div></div></div>`; }).join('')
        : '<div class="an-drop-note">No anime by that name.</div>';
    } catch (err) { if (seq === dropSeq) drop.innerHTML = `<div class="an-drop-note">Search failed: ${esc(err.message)}</div>`; }
  }
  function hideDrop() { drop.classList.add('hidden'); }
  drop.addEventListener('click', (e) => { const h = e.target.closest('.an-hit'); if (!h) return; const m = dropResults.find((r) => r.id === Number(h.dataset.id)); if (m) { hideDrop(); openDetail(m.id, 0, m); } });
  document.addEventListener('click', (e) => { if (!e.target.closest('.an-search')) hideDrop(); });
  const mineBtn = $('#animeMine'); mineBtn.classList.toggle('on', state.onlyMine);
  mineBtn.onclick = () => { state.onlyMine = !state.onlyMine; mineBtn.classList.toggle('on', state.onlyMine); ls.set('nm.animeMine', state.onlyMine ? 'on' : 'off'); render(); };
  // ---- Now watching (server reads browser / player window titles, Taiga-style) ----
  let now = null, listVer = null; // the server's list version: any write (watcher or buttons) bumps it
  async function loadNow() {
    try { now = await (await fetch('/api/anime/now')).json(); } catch { now = null; }
    // The list changed on the server (the watcher saved, a button did, or another program added a show: Nova,
    // scripts/anime-add.mjs): pull it again so tiles move at once. Compared with the version of the list this page
    // holds, so a list loaded before the calendar was first opened (the airing alerts load it) is caught too.
    const v = now?.listVersion;
    if (v != null && v !== listVer) { if (state.lists && state.listsVer !== v) { loadLists(true); statsAt = 0; } listVer = v; }
    renderNow();
  }
  let finishedKey = null, finishedAt = 0, finishedTimer = null;
  function renderNow() {
    const c = now?.current;
    const key = c ? `${c.since}:${c.match?.id || c.title}:${c.episode}` : null;
    if (key !== finishedKey) { clearTimeout(finishedTimer); finishedKey = key; finishedAt = 0; }
    if (c?.done && ['already', 'added', 'updated'].includes(c.result)) {
      if (!finishedAt) {
        finishedAt = Date.now();
        finishedTimer = setTimeout(renderNow, 30_000);
      }
      if (Date.now() - finishedAt >= 30_000) { nowBar.classList.add('hidden'); nowBar.innerHTML = ''; return; }
    }
    if (!now?.enabled || !c || c.hidden || (c.done && c.result === 'unknown')) { nowBar.classList.add('hidden'); nowBar.innerHTML = ''; return; }
    const m = c.match, left = Math.max(0, Math.ceil((Date.parse(c.updateAt) - Date.now()) / 1000));
    const what = m ? `<b class="t" data-id="${m.id}">${esc(m.title)}</b>` : `<b class="t">${esc(c.title)}</b>`;
    let stateTxt = '', acts = '';
    if (c.done) acts = `<button class="icon xs" id="nowSkip" aria-label="Dismiss" title="Dismiss"><svg viewBox="0 0 24 24"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg></button>`;
    if (c.done) stateTxt = c.result === 'updated' ? `saved to AniList · Ep ${c.episode}${c.saved?.status === 'COMPLETED' ? ' · completed' : ''}` : c.result === 'added' ? `added to Watching · Ep ${c.episode}` : c.result === 'already' ? `already at Ep ${m?.progress ?? c.episode}` : c.result === 'skipped' ? 'skipped' : c.result === 'failed' ? `AniList refused: ${esc(c.error || '')}` : '';
    else if (m && !m.listed) { stateTxt = 'not on your list'; acts = `<button class="btn sm" id="nowAdd">Add &amp; track</button><button class="link" id="nowSkip">ignore</button>`; }
    else if (m) { stateTxt = `saves in ${left}s`; acts = `<button class="link" id="nowSkip">skip</button>`; }
    else if (m === undefined) stateTxt = 'looking it up…';
    nowBar.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><polygon points="6 3 20 12 6 21 6 3"/></svg><span class="w">${what} <span class="ep">Ep ${c.episode}${m?.episodes ? `/${m.episodes}` : ''}</span></span><span class="s ${c.done && (c.result === 'updated' || c.result === 'added') ? 'ok' : c.result === 'failed' ? 'bad' : ''}">${stateTxt}</span><span class="src" title="${esc(c.raw)}">${esc(c.app)}</span>${acts}`;
    nowBar.classList.remove('hidden');
    const t = nowBar.querySelector('.t[data-id]'); if (t) t.onclick = () => openDetail(Number(t.dataset.id), 0, m ? { id: m.id, title: m.title, cover: m.cover, episodes: m.episodes } : null);
    const sk = $('#nowSkip'); if (sk) sk.onclick = async () => { now = await (await fetch('/api/anime/now/skip', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json(); renderNow(); };
    const ad = $('#nowAdd'); if (ad) ad.onclick = async () => { ad.disabled = true; now = await (await fetch('/api/anime/now/add', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json(); renderNow(); loadLists(true); };
  }
  setInterval(() => { if (state.open && document.visibilityState === 'visible') loadNow(); }, 5000);

  // Countdowns tick; the schedule itself is re-fetched every ten minutes while the calendar is open.
  setInterval(() => { if (state.open && !document.hidden) { if (Date.now() - state.schedAt > 10 * 60_000) loadSchedule(); else render({ tick: true }); } }, 30_000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && state.open && Date.now() - state.schedAt > 2 * 60_000) loadSchedule(); });

  // Reopen where the visitor left off, once /api/me says they are signed in; a signed-out visit drops the #anime link.
  const wanted = location.hash === '#anime' || (ls.get('nm.mode') === 'anime' && !/^\/e\//.test(location.pathname));
  if (wanted) NM.me().then((s) => { if (s.authed) setOpen(true); else if (location.hash === '#anime') history.replaceState(null, '', location.pathname); }).catch(() => {});
  document.addEventListener('nm:auth', (e) => { if (!e.detail?.authed && state.open) setOpen(false); });
  const brand = $('#brandBtn'), brandTitle = brand.title;
  const syncBrand = () => { brand.title = NM.authed() ? brandTitle : 'NewsMap'; };
  syncBrand(); NM.me().then(syncBrand, () => {}); document.addEventListener('nm:auth', syncBrand);
  NM.anime = { open: () => setOpen(true), close: () => setOpen(false) };
})();
