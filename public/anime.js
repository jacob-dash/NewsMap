/* Anime calendar: the week's airing schedule from AniList, a detail card per show, and the connected AniList account's
   own list (progress and status edited in place). Opened with the map mark at the top of the panel or /#anime; the
   news map keeps running underneath. Data from /api/anime/*, no Claude tokens. */
(() => {
  const NM = window.NewsMap; if (!NM) return;
  const { $, esc, ls } = NM;
  const root = $('#anime'); if (!root) return;
  const STATUS = { CURRENT: ['Watching', '#7fbf8f'], REPEATING: ['Rewatching', '#7fbf8f'], PLANNING: ['Planning', '#6b9ce3'], COMPLETED: ['Completed', '#9a8ad8'], PAUSED: ['Paused', '#d9a657'], DROPPED: ['Dropped', '#e06c6c'] };
  const LIST_ORDER = ['CURRENT', 'PLANNING', 'COMPLETED', 'PAUSED', 'DROPPED', 'REPEATING'];
  const state = {
    open: false, tab: ls.get('nm.animeTab', 'calendar') === 'list' ? 'list' : 'calendar', q: '', onlyMine: ls.get('nm.animeMine') === 'on',
    listStatus: ls.get('nm.animeList', 'CURRENT'), sched: null, schedAt: 0, lists: null, account: null, mine: new Map(), busy: new Set(), detail: null,
  };
  const cal = $('#animeCal'), list = $('#animeList'), modal = $('#animeModal'), card = $('#animeCard'), foot = $('#animeFoot'), drop = $('#animeDrop'), searchBox = $('#animeSearch'), nowBar = $('#animeNow');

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
  function setOpen(on) {
    state.open = on;
    root.classList.toggle('hidden', !on);
    document.body.classList.toggle('anime', on);
    ls.set('nm.mode', on ? 'anime' : 'news');
    if (on) {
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
  $('#brandBtn').onclick = (e) => { if (e.shiftKey || e.ctrlKey || e.metaKey) { location.href = '/admin'; return; } setOpen(true); };
  $('#animeBack').onclick = (e) => { if (e.shiftKey || e.ctrlKey || e.metaKey) { location.href = '/admin'; return; } setOpen(false); };
  document.addEventListener('keydown', (e) => {
    if (!state.open) return;
    if (e.key === 'Escape') { e.stopPropagation(); if (!modal.classList.contains('hidden')) closeDetail(); else if (!drop.classList.contains('hidden')) hideDrop(); else if (document.activeElement === searchBox && searchBox.value) { searchBox.value = ''; state.q = ''; render(); } else setOpen(false); }
    if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) { e.preventDefault(); e.stopPropagation(); searchBox.focus(); }
  }, true);

  // ---- Data ----
  async function loadSchedule() {
    if (!state.sched) cal.innerHTML = '<div class="an-empty">Loading this week’s schedule…</div>';
    try {
      const j = await (await fetch('/api/anime/schedule')).json();
      state.sched = j; state.schedAt = Date.now(); state.account = j.account;
      $('#animeAdult').classList.toggle('on', Boolean(j.adult));
      $('#animeAdult').setAttribute('aria-pressed', String(Boolean(j.adult)));
    } catch (e) { if (!state.sched) cal.innerHTML = `<div class="an-empty">Could not load the schedule: ${esc(e.message)}</div>`; return; }
    render();
  }
  async function loadLists(force = false) {
    if (state.account && !state.account.connected) { state.lists = []; rebuildMine(); render(); return; }
    try {
      const response = await fetch(`/api/anime/list${force ? '?refresh=1' : ''}`);
      if (!response.ok) throw new Error('Sign in to load your list');
      const j = await response.json();
      state.lists = j.lists || [];
    } catch { state.lists = state.lists || []; }
    rebuildMine(); render();
  }
  function rebuildMine() {
    state.mine = new Map();
    for (const l of state.lists || []) for (const e of l.entries) if (!state.mine.has(e.id) || l.status === e.status) state.mine.set(e.id, e);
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
  function render() {
    for (const b of $('#animeTabs').children) b.classList.toggle('on', b.dataset.tab === state.tab);
    cal.classList.toggle('hidden', state.tab !== 'calendar'); list.classList.toggle('hidden', state.tab !== 'list');
    if (state.tab === 'calendar') renderCal(); else renderList();
    renderAcct(); renderFoot(); renderDetail();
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
    cal.innerHTML = days.map((day) => `<div class="an-day${day.i === 0 ? ' today' : ''}"><div class="an-dayh">${dayLabel(day.d, day.i)} <span class="d">${monthDay(day.d)}</span><span class="n">${day.items.length || ''}</span></div><div class="an-dayl">${day.items.length ? day.items.map((it) => `
      <div class="an-ep${it.airingAt < nowS - (it.duration || 24) * 60 ? ' aired' : ''}${state.mine.has(it.id) ? ' mine' : ''}" data-id="${it.id}" data-sid="${it.scheduleId}" style="--c:${esc(col(it.id) || it.color || '')}">
        <img src="${esc(it.cover)}" alt="" loading="lazy" /><div class="i"><div class="t">${esc(it.title)}</div><div class="m"><b>${epLabel(it.episode, it.episodes)}</b><span>${hhmm(it.airingAt)}</span><span class="cd">${countdown(it.airingAt, it.duration)}</span>${tag(it.id)}</div></div></div>`).join('')
      : `<div class="an-empty">${state.q || state.onlyMine ? 'Nothing matches' : 'Nothing scheduled'}</div>`}</div></div>`).join('');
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
        return `<div class="an-card-s" data-id="${e.id}" style="--c:${esc(STATUS[e.status]?.[1] || e.color || '')}"><img src="${esc(e.cover)}" alt="" loading="lazy" /><div class="i"><div class="t">${esc(e.title)}</div>${next ? `<div class="m">${next}</div>` : ''}<div class="m"><span>${e.format ? esc(e.format.replace('_', ' ')) : ''}${e.score ? ` · ★ ${e.score}` : ''}</span>${stepper(e)}</div>${e.episodes ? `<div class="an-bar"><i style="width:${pct}%"></i></div>` : ''}</div></div>`;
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
    const who = a?.connected && a.user ? `<span class="acct"><a href="${esc(a.user.url || '#')}" target="_blank" rel="noopener" title="Open your AniList profile">${esc(a.user.name)}</a> · <button class="link" id="animeDisconnect">disconnect</button></span>` : a?.configured ? '<span class="acct"><a href="/auth/anilist">connect AniList</a></span>' : '';
    foot.innerHTML = foot.dataset.note ? `<span class="err">${esc(foot.dataset.note)}</span>${who}` : s ? `<span>${s.items.length} episodes this week · times are local</span><span>schedule from AniList${s.fetchedAt ? `, ${NM.ago(s.fetchedAt)}` : ''}${s.stale ? ' · <span class="warn">stale</span>' : ''}</span>${who}` : who;
    const d = $('#animeDisconnect'); if (d) d.onclick = async () => { await fetch('/api/anime/disconnect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); state.lists = null; state.mine = new Map(); await loadSchedule(); state.lists = []; render(); };
  }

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
      <div class="hd"><img src="${esc(m.coverLarge || m.cover)}" alt="" /><div class="i"><h3>${esc(m.title)}</h3><div class="sub">${airing}</div>
        <div class="tags">${(m.genres || []).map((g) => `<span>${esc(g)}</span>`).join('')}</div></div></div>
      <div class="bd">
        <div class="kv">${kv.map(([k, v]) => `<b>${k}</b><span>${esc(v)}</span>`).join('')}</div>
        <p class="desc">${esc(m.description || (state.detail.full ? 'No description.' : 'Loading…'))}</p>
        ${rel.length ? `<div class="rel">${rel.map((r) => `${esc(r.kind)}: <a href="https://anilist.co/anime/${r.id}" target="_blank" rel="noopener">${esc(r.title)}</a>`).join(' · ')}</div>` : ''}
        <div class="acts">
          ${connected ? `<select id="animeStatusSel" ${state.busy.has(m.id) ? 'disabled' : ''}><option value="">Not on my list</option>${LIST_ORDER.map((s) => `<option value="${s}" ${mine?.status === s ? 'selected' : ''}>${STATUS[s][0]}</option>`).join('')}</select>
            ${mine ? stepper({ ...m, progress: mine.progress }) : ''}
            ${it.airingAt && it.airingAt < Date.now() / 1000 && (!mine || mine.progress < it.episode) ? `<button class="btn sm" id="animeWatched" ${state.busy.has(m.id) ? 'disabled' : ''}>Watched ep ${it.episode}</button>` : ''}` : state.account?.configured ? `<a class="btn sm" href="/auth/anilist">Connect AniList to track this</a>` : ''}
          <a class="btn sm" href="${esc(m.url)}" target="_blank" rel="noopener" style="margin-left:auto">AniList ↗</a>${m.mal ? `<a class="btn sm" href="https://myanimelist.net/anime/${m.mal}" target="_blank" rel="noopener">MAL ↗</a>` : ''}
        </div>
      </div>`;
    $('#animeDetailClose').onclick = closeDetail;
    const sel = $('#animeStatusSel'); if (sel) sel.onchange = () => { if (!sel.value) remove(m.id); else save(m.id, { status: sel.value, progress: sel.value === 'COMPLETED' && m.episodes ? m.episodes : undefined }); };
    const w = $('#animeWatched'); if (w) w.onclick = () => save(m.id, { progress: it.episode, status: mine?.status && mine.status !== 'PLANNING' ? undefined : (m.episodes && it.episode >= m.episodes ? 'COMPLETED' : 'CURRENT') });
  }

  // ---- Events ----
  $('#animeAdult').onclick = async () => {
    const button = $('#animeAdult'); button.disabled = true;
    try {
      const r = await fetch('/api/anime/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ adult: !state.sched?.adult }) });
      if (!r.ok) throw new Error(r.status === 401 ? 'Sign in at /admin to change adult content.' : 'Could not change adult content.');
      closeDetail(); hideDrop(); dropResults = [];
      await loadSchedule(); await loadLists(true);
      if (searchBox.value.trim().length >= 2) searchAniList(searchBox.value.trim());
    } catch (e) { note(e.message); }
    finally { button.disabled = false; }
  };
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
      openDetail(pick.id, 0, pick);
    } finally { button.disabled = false; }
  };
  root.addEventListener('click', (e) => {
    const step = e.target.closest('.an-prog button');
    if (step) { e.stopPropagation(); const id = Number(step.closest('.an-prog').dataset.id), cur = state.mine.get(id); if (cur) save(id, { progress: Math.max(0, cur.progress + Number(step.dataset.d)) }); return; }
    const ep = e.target.closest('.an-ep'); if (ep) { openDetail(Number(ep.dataset.id), Number(ep.dataset.sid)); return; }
    const c = e.target.closest('.an-card-s'); if (c) { openDetail(Number(c.dataset.id)); return; }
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
      drop.innerHTML = dropResults.length ? dropResults.map((m) => { const e = state.mine.get(m.id); return `<div class="an-hit" data-id="${m.id}" style="--c:${esc(e && STATUS[e.status] ? STATUS[e.status][1] : '')}"><img src="${esc(m.cover)}" alt="" loading="lazy" /><div class="i"><div class="t">${esc(m.title)}</div><div class="m">${[m.format?.replace('_', ' '), m.season, m.episodes ? `${m.episodes} ep` : '', m.score ? `★ ${m.score}` : ''].filter(Boolean).map(esc).join(' · ')}${e && STATUS[e.status] ? `<span class="st">${STATUS[e.status][0]}</span>` : ''}</div></div></div>`; }).join('')
        : '<div class="an-drop-note">No anime by that name.</div>';
    } catch (err) { if (seq === dropSeq) drop.innerHTML = `<div class="an-drop-note">Search failed: ${esc(err.message)}</div>`; }
  }
  function hideDrop() { drop.classList.add('hidden'); }
  drop.addEventListener('click', (e) => { const h = e.target.closest('.an-hit'); if (!h) return; const m = dropResults.find((r) => r.id === Number(h.dataset.id)); if (m) { hideDrop(); openDetail(m.id, 0, m); } });
  document.addEventListener('click', (e) => { if (!e.target.closest('.an-search')) hideDrop(); });
  const mineBtn = $('#animeMine'); mineBtn.classList.toggle('on', state.onlyMine);
  mineBtn.onclick = () => { state.onlyMine = !state.onlyMine; mineBtn.classList.toggle('on', state.onlyMine); ls.set('nm.animeMine', state.onlyMine ? 'on' : 'off'); render(); };
  // ---- Now watching (server reads browser / player window titles, Taiga-style) ----
  let now = null, nowTimer = null, listVer = null; // the server's list version: any write (watcher or buttons) bumps it
  async function loadNow() {
    try { now = await (await fetch('/api/anime/now')).json(); } catch { now = null; }
    // The list changed on the server (the watcher saved, or a button did): pull it again so tiles move at once.
    const v = now?.listVersion;
    if (v != null && v !== listVer) { if (listVer !== null) loadLists(true); listVer = v; }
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
  nowTimer = setInterval(() => { if (state.open && document.visibilityState === 'visible') loadNow(); }, 5000);

  // Countdowns tick; the schedule itself is re-fetched every ten minutes while the calendar is open.
  setInterval(() => { if (state.open) { if (Date.now() - state.schedAt > 10 * 60_000) loadSchedule(); else render(); } }, 30_000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && state.open && Date.now() - state.schedAt > 2 * 60_000) loadSchedule(); });

  if (location.hash === '#anime' || (ls.get('nm.mode') === 'anime' && !/^\/e\//.test(location.pathname))) setOpen(true);
  NM.anime = { open: () => setOpen(true), close: () => setOpen(false) };
})();
