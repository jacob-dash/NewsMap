/* Board: the anime calendar's Board tab. Three views over the same notes (server/notes.js), signed-in only:
   - Notes: the notes panel itself (notes.js), shown in the page.
   - Board: Backlog / To Do / In Progress / Done. Cards are dragged between and within columns, or moved from the
     card's dialog (which is also the way to do it from the keyboard).
   - Calendar: a month with the cards that have a due date; a card dragged onto a day gets that date.
   Every note is a card and every card is a note, so nothing is stored twice. Nova adds and completes tasks through
   /api/board (README "Work board"); the page picks them up when a view is shown and every 30 s while it is open. */
(() => {
  const NM = window.NewsMap; if (!NM) return;
  const { $, esc, ls } = NM;
  const page = $('#animeBoard'), tabBtn = $('#boardTab'), modal = $('#boardModal'), dlg = $('#boardCard'), anime = $('#anime');
  if (!page || !modal || !dlg) return;
  const COLS = [{ id: 'backlog', name: 'Backlog' }, { id: 'todo', name: 'To Do' }, { id: 'inprogress', name: 'In Progress' }, { id: 'done', name: 'Done' }];
  const VIEWS = [['notes', 'Notes'], ['board', 'Board'], ['calendar', 'Calendar']];
  const ICON = {
    plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    prev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>',
    next: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>',
    due: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/></svg>',
    pin: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3.5h6l-1 5.5 3.5 3.5v1.5h-11V12.5L10 9z"/><path d="M12 14v6.5"/></svg>',
  };
  let view = VIEWS.some(([v]) => v === ls.get('nm.boardView')) ? ls.get('nm.boardView') : 'board';
  let cards = [], loadedAt = 0, loadSeq = 0, authed = false, notesIn = false, built = false;
  let month = firstOfMonth(new Date()), openDay = null, dragId = null, editing = null, armed = false, opener = null;

  // ---- Dates (due dates are local calendar days, YYYY-MM-DD) ----
  function firstOfMonth(d) { return new Date(d.getFullYear(), d.getMonth(), 1); }
  const pad = (n) => String(n).padStart(2, '0');
  const dayStr = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const today = () => dayStr(new Date());
  function dueLabel(due) {
    const t = new Date(), d = new Date(`${due}T00:00`);
    const diff = Math.round((d - new Date(t.getFullYear(), t.getMonth(), t.getDate())) / 86_400_000);
    if (diff === 0) return 'Today'; if (diff === 1) return 'Tomorrow'; if (diff === -1) return 'Yesterday';
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(d.getFullYear() !== t.getFullYear() ? { year: 'numeric' } : {}) });
  }
  const late = (c) => c.due && c.column !== 'done' && c.due < today();

  // ---- Server ----
  async function api(method, url, body) {
    const r = await NM.privateFetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
    if (r.status === 401) { setAuthed(false); throw new Error('Sign in to use the board'); }
    const j = r.status === 204 ? null : await r.json().catch(() => null);
    if (!r.ok) throw new Error(j?.error || `Could not reach the server (${r.status})`);
    return j;
  }
  async function load() {
    const seq = ++loadSeq;
    try {
      const list = (await api('GET', '/api/notes')).notes;
      if (seq !== loadSeq) return;
      cards = list; loadedAt = Date.now(); say(''); draw();
    } catch (e) { if (seq === loadSeq) { say(e.message); draw(); } }
  }
  // Saves a change to one card; the page shows it at once and puts it back if the server says no.
  async function patch(id, fields) {
    const c = cards.find((x) => x.id === id); if (!c) return;
    const before = { ...c }; Object.assign(c, fields); draw();
    try { Object.assign(c, await api('PUT', `/api/notes/${encodeURIComponent(id)}`, fields)); say(''); } catch (e) { Object.assign(c, before); say(e.message); }
    draw();
  }

  // ---- Shape ----
  const titleOf = (n) => n.title || n.body.split('\n').find((l) => l.trim())?.replace(/^[☐☑]\s*/, '').slice(0, 80) || 'Untitled';
  function snippet(n) {
    const all = n.body.match(/^[☐☑]/gm) || [];
    if (all.length) return `${all.filter((b) => b === '☑').length} of ${all.length} done`;
    const lines = n.body.split('\n').map((l) => l.trim()).filter(Boolean);
    return (n.title ? lines[0] : lines[1]) || '';
  }
  const inCol = (id) => cards.filter((c) => (c.column || 'backlog') === id).sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0));

  // ---- Drawing ----
  const main = () => $('#boardMain');
  function say(msg) { const el = $('#boardMsg'); if (el) el.textContent = msg; }
  function build() {
    if (built) return; built = true;
    page.innerHTML = `<div class="bd-top"><div class="bd-views" role="group" aria-label="Board views">${VIEWS.map(([v, name]) => `<button type="button" data-bview="${v}">${name}</button>`).join('')}</div>
      <p class="bd-msg" id="boardMsg" role="status" aria-live="polite"></p><div class="bd-tools" id="boardTools"></div></div><div class="bd-main" id="boardMain"></div>`;
  }
  function draw() {
    if (!built || dragId) return; // redrawing mid-drag would drop the card being dragged
    for (const b of page.querySelectorAll('[data-bview]')) { b.classList.toggle('on', b.dataset.bview === view); b.setAttribute('aria-pressed', String(b.dataset.bview === view)); }
    const tools = $('#boardTools');
    if (!authed) { tools.innerHTML = ''; main().innerHTML = '<div class="bd-empty">Sign in to use the board.</div>'; return; }
    if (view === 'notes') { tools.innerHTML = ''; return; }
    const newBtn = `<button type="button" class="an-chip" data-bnew="todo">${ICON.plus}New card</button>`;
    if (view === 'board') { tools.innerHTML = newBtn; main().innerHTML = boardHtml(); return; }
    tools.innerHTML = `<button type="button" class="an-chip an-icon" data-bmonth="-1" aria-label="Previous month" title="Previous month">${ICON.prev}</button>
      <span class="mo">${esc(month.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }))}</span>
      <button type="button" class="an-chip an-icon" data-bmonth="1" aria-label="Next month" title="Next month">${ICON.next}</button>
      <button type="button" class="an-chip" data-bmonth="0">Today</button>${newBtn}`;
    main().innerHTML = calendarHtml();
  }
  function cardHtml(c) {
    const s = snippet(c);
    return `<div class="bd-card${c.column === 'done' ? ' done' : ''}" draggable="true" tabindex="0" role="button" data-bcard="${esc(c.id)}" aria-label="${esc(`${titleOf(c)}${c.due ? `, due ${dueLabel(c.due)}` : ''}. Open to edit or move.`)}">
      <div class="t">${c.pinned ? `<i class="pin">${ICON.pin}</i>` : ''}${esc(titleOf(c))}</div>${s ? `<div class="s">${esc(s)}</div>` : ''}
      ${c.due ? `<div class="m"><span class="due${late(c) ? ' late' : ''}">${ICON.due}${esc(dueLabel(c.due))}</span></div>` : ''}</div>`;
  }
  function boardHtml() {
    return `<div class="bd-cols">${COLS.map((col) => {
      const list = inCol(col.id);
      return `<section class="bd-col" data-col="${col.id}" aria-label="${col.name}"><header><span class="dot"></span><b>${col.name}</b><span class="n">${list.length}</span>
        <button type="button" class="an-chip an-icon" data-bnew="${col.id}" title="New card in ${col.name}" aria-label="New card in ${col.name}">${ICON.plus}</button></header>
        <div class="bd-list" data-drop="${col.id}">${list.map(cardHtml).join('') || '<div class="bd-empty">No cards</div>'}</div></section>`;
    }).join('')}</div>`;
  }
  const chip = (c) => `<button type="button" class="bd-chip${c.column === 'done' ? ' done' : ''}${late(c) ? ' late' : ''}" draggable="true" data-bcard="${esc(c.id)}" data-col="${esc(c.column)}" title="${esc(`${titleOf(c)} · ${COLS.find((x) => x.id === c.column)?.name || ''}`)}"><span>${esc(titleOf(c))}</span></button>`;
  function calendarHtml() {
    const first = month, start = new Date(first.getFullYear(), first.getMonth(), 1 - first.getDay());
    const days = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate(), weeks = Math.ceil((first.getDay() + days) / 7);
    const byDay = new Map();
    for (const c of cards) if (c.due) { if (!byDay.has(c.due)) byDay.set(c.due, []); byDay.get(c.due).push(c); }
    const now = today(), cells = [];
    for (let i = 0; i < weeks * 7; i++) {
      const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i), key = dayStr(d);
      const list = (byDay.get(key) || []).sort((a, b) => Number(a.column === 'done') - Number(b.column === 'done') || (a.rank ?? 0) - (b.rank ?? 0));
      const all = openDay === key, shown = all ? list : list.slice(0, 3);
      cells.push(`<div class="bd-day${d.getMonth() !== first.getMonth() ? ' out' : ''}${key === now ? ' today' : ''}" data-day="${key}" title="Double-click to add a card due this day">
        <span class="n">${d.getDate()}</span>${shown.map(chip).join('')}${list.length > shown.length ? `<button type="button" class="bd-more" data-bday="${key}">+${list.length - shown.length} more</button>` : ''}</div>`);
    }
    const wds = Array.from({ length: 7 }, (_, i) => new Date(2026, 1, 1 + i).toLocaleDateString(undefined, { weekday: 'short' })); // 1 Feb 2026 was a Sunday
    const undated = cards.filter((c) => !c.due && c.column !== 'done').sort((a, b) => COLS.findIndex((x) => x.id === a.column) - COLS.findIndex((x) => x.id === b.column) || (a.rank ?? 0) - (b.rank ?? 0));
    return `<div class="bd-wds">${wds.map((w) => `<span>${esc(w)}</span>`).join('')}</div><div class="bd-cal">${cells.join('')}</div>
      <div class="bd-tray" data-undate="1"><span>No due date${undated.length ? ' (drag onto a day)' : ''}:</span>${undated.map(chip).join('') || '<span>none</span>'}</div>`;
  }

  // ---- Views ----
  const visible = () => !page.classList.contains('hidden') && !anime?.classList.contains('hidden');
  async function mountNotes() {
    main().innerHTML = '';
    notesIn = Boolean(await NM.notes?.mount(main()));
    if (!notesIn) main().innerHTML = '<div class="bd-empty">The notes are open in their own window.</div>';
  }
  // anime.js calls this whenever it draws the Board tab (on switching to it, and on its own timer).
  function show() {
    build();
    if (notesIn && !main().contains($('#notesCard'))) notesIn = false; // the notes button took the panel back
    if (!authed) { draw(); return; }
    if (view === 'notes') { draw(); if (!notesIn) mountNotes(); return; }
    if (Date.now() - loadedAt > 15_000) load(); else draw();
  }
  async function setView(v) {
    if (v === view) return;
    if (view === 'notes' && notesIn) { await NM.notes.unmount(); notesIn = false; loadedAt = 0; } // edits there show on the board
    view = v; ls.set('nm.boardView', v); main().innerHTML = '';
    show();
  }
  function setAuthed(on) {
    authed = on; tabBtn?.classList.toggle('hidden', !on);
    if (!on) { cards = []; loadedAt = 0; closeEdit(); }
    if (built && visible()) show();
  }
  NM.me().then((s) => setAuthed(Boolean(s.authed))).catch(() => {});
  document.addEventListener('nm:auth', (e) => setAuthed(Boolean(e.detail?.authed)));
  document.addEventListener('nm:notes-closed', () => { notesIn = false; if (view === 'notes' && visible()) mountNotes(); });
  setInterval(() => { if (authed && visible() && !document.hidden && view !== 'notes' && modal.classList.contains('hidden') && !dragId) load(); }, 30_000);
  NM.board = { show };

  // ---- Card dialog: new and edit ----
  function openEdit(id, preset = {}) {
    opener = document.activeElement;
    const c = id ? cards.find((x) => x.id === id) : null; if (id && !c) return;
    editing = c ? c.id : 'new'; armed = false;
    const v = c || { title: '', body: '', column: 'todo', due: null, ...preset };
    dlg.innerHTML = `<form class="bd-form" id="boardForm" novalidate><h2 id="boardEditTitle">${c ? 'Edit card' : 'New card'}</h2>
      <label>Title<input name="title" type="text" maxlength="200" autocomplete="off" value="${esc(v.title)}" /></label>
      <div class="row"><label>Column<select name="column">${COLS.map((col) => `<option value="${col.id}"${col.id === v.column ? ' selected' : ''}>${col.name}</option>`).join('')}</select></label>
      <label>Due date<input name="due" type="date" value="${esc(v.due || '')}" /></label></div>
      <label>Notes<textarea name="body" rows="7" spellcheck="true">${esc(v.body)}</textarea></label>
      <p class="bd-err" id="boardErr" role="alert"></p>
      <div class="acts">${c ? '<button type="button" class="btn" data-bact="del">Delete</button>' : ''}<span class="sp"></span><button type="button" class="btn" data-bact="cancel">Cancel</button><button type="submit" class="btn primary">${c ? 'Save' : 'Add card'}</button></div></form>`;
    modal.classList.remove('hidden');
    dlg.querySelector('[name=title]').focus();
  }
  function closeEdit() {
    if (modal.classList.contains('hidden')) return;
    modal.classList.add('hidden'); dlg.innerHTML = ''; editing = null;
    if (opener?.isConnected) opener.focus(); else page.querySelector('[data-bview].on')?.focus();
    opener = null;
  }
  const formErr = (msg) => { const el = $('#boardErr'); if (el) el.textContent = msg; };
  dlg.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target.elements, fields = { title: f.title.value.trim(), body: f.body.value, column: f.column.value, due: f.due.value || null };
    if (!fields.title && !fields.body.trim()) { formErr('Give the card a title.'); f.title.focus(); return; }
    const submit = e.target.querySelector('[type=submit]'); submit.disabled = true;
    try {
      if (editing === 'new') cards.push(await api('POST', '/api/notes', fields));
      else { const c = cards.find((x) => x.id === editing); Object.assign(c, await api('PUT', `/api/notes/${encodeURIComponent(editing)}`, fields)); }
      if (fields.due && view === 'calendar') month = firstOfMonth(new Date(`${fields.due}T00:00`));
      closeEdit(); say(''); draw();
    } catch (err) { formErr(err.message); submit.disabled = false; }
  });
  dlg.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-bact]')?.dataset.bact; if (!act) return;
    if (act === 'cancel') { closeEdit(); return; }
    if (act === 'del') {
      const b = e.target.closest('[data-bact]');
      if (!armed) { armed = true; b.classList.add('warn'); b.textContent = 'Click again to delete'; return; } // two clicks, no browser dialog
      try { const id = editing; await api('DELETE', `/api/notes/${encodeURIComponent(id)}`); cards = cards.filter((x) => x.id !== id); closeEdit(); draw(); } catch (err) { formErr(err.message); }
    }
  });
  modal.addEventListener('mousedown', (e) => { if (e.target === modal) closeEdit(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modal.classList.contains('hidden')) { e.stopPropagation(); closeEdit(); } }, true);

  // ---- Clicks and keys in the page ----
  page.addEventListener('click', (e) => {
    const v = e.target.closest('[data-bview]'); if (v) { setView(v.dataset.bview); return; }
    const n = e.target.closest('[data-bnew]'); if (n) { openEdit(null, { column: n.dataset.bnew }); return; }
    const m = e.target.closest('[data-bmonth]');
    if (m) { const d = Number(m.dataset.bmonth); month = d ? new Date(month.getFullYear(), month.getMonth() + d, 1) : firstOfMonth(new Date()); openDay = null; draw(); return; }
    const more = e.target.closest('[data-bday]'); if (more) { openDay = more.dataset.bday; draw(); return; }
    const c = e.target.closest('[data-bcard]'); if (c) openEdit(c.dataset.bcard);
  });
  page.addEventListener('dblclick', (e) => {
    const day = e.target.closest('[data-day]'); if (!day || e.target.closest('[data-bcard], button')) return;
    openEdit(null, { column: 'todo', due: day.dataset.day });
  });
  page.addEventListener('keydown', (e) => {
    const c = e.target.closest?.('.bd-card[data-bcard]');
    if (c && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openEdit(c.dataset.bcard); }
  });

  // ---- Dragging: cards between and within columns, and onto calendar days ----
  const ph = document.createElement('div'); ph.className = 'bd-ph';
  function clearDrag() {
    ph.remove(); for (const el of page.querySelectorAll('.over, .dragging')) el.classList.remove('over', 'dragging');
  }
  page.addEventListener('dragstart', (e) => {
    const c = e.target.closest?.('[data-bcard]'); if (!c) return;
    dragId = c.dataset.bcard; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', titleOf(cards.find((x) => x.id === dragId) || { title: '', body: '' }));
    requestAnimationFrame(() => c.classList.add('dragging'));
  });
  page.addEventListener('dragend', () => { dragId = null; clearDrag(); draw(); });
  page.addEventListener('dragover', (e) => {
    if (!dragId) return;
    const list = e.target.closest('[data-drop]'), day = e.target.closest('[data-day], [data-undate]');
    if (!list && !day) return;
    e.preventDefault(); e.dataTransfer.dropEffect = 'move';
    for (const el of page.querySelectorAll('.over')) if (el !== (list || day)) el.classList.remove('over');
    (list || day).classList.add('over');
    if (!list) return;
    // The placeholder goes before the first card whose middle is below the pointer.
    const after = [...list.querySelectorAll('.bd-card:not(.dragging)')].find((el) => { const r = el.getBoundingClientRect(); return e.clientY < r.top + r.height / 2; });
    list.querySelector('.bd-empty')?.remove();
    if (after) { if (ph.nextElementSibling !== after) list.insertBefore(ph, after); } else if (ph.parentElement !== list || ph.nextElementSibling) list.append(ph);
  });
  page.addEventListener('drop', (e) => {
    if (!dragId) return;
    const id = dragId, c = cards.find((x) => x.id === id), list = e.target.closest('[data-drop]'), day = e.target.closest('[data-day], [data-undate]');
    e.preventDefault();
    if (c && list && ph.parentElement === list) {
      const rankOf = (el) => (el?.dataset.bcard && el.dataset.bcard !== id ? cards.find((x) => x.id === el.dataset.bcard)?.rank : undefined);
      let prev = ph.previousElementSibling, next = ph.nextElementSibling;
      while (prev && prev.dataset.bcard === id) prev = prev.previousElementSibling;
      while (next && next.dataset.bcard === id) next = next.nextElementSibling;
      const a = rankOf(prev), b = rankOf(next);
      const rank = a !== undefined && b !== undefined ? (a + b) / 2 : a !== undefined ? a + 1 : b !== undefined ? b - 1 : 1;
      dragId = null; clearDrag();
      if (c.column !== list.dataset.drop || c.rank !== rank) patch(id, { column: list.dataset.drop, rank }); else draw();
      return;
    }
    dragId = null; clearDrag();
    if (c && day) { const due = day.dataset.day || null; if (c.due !== due) patch(id, { due }); else draw(); }
  });
})();
