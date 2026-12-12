/* Work board: two pop-ups opened from the anime bar, next to the Notes button, over the board's own cards (server/board.js):
   - Board: Backlog / To Do / In Progress / Done. Cards are dragged between and within columns, moved with
     Ctrl+arrow keys, or moved from the card's dialog or its right-click menu (also Shift+F10).
   - Calendar: a month with the cards that have a due date; a card dragged onto a day gets that date.
   The cards are not notes. A note can be put on the board from the Notes pop-up (notes.js), which gives the board its
   own copy. Dragging uses pointer events, not HTML5 drag and drop: the desktop app's webview hands HTML5 drags to its
   file-drop handler, so they never reached the page there. Signed-in only, like the notes. Nova adds and completes
   cards through /api/board (README "Work board"); an open pop-up picks them up every 30 s. */
(() => {
  const NM = window.NewsMap; if (!NM) return;
  const { $, esc } = NM;
  const boardBtn = $('#boardBtn'), calBtn = $('#boardCalBtn');
  const boardModal = $('#boardModal'), boardCard = $('#boardCard'), calModal = $('#boardCalModal'), calCard = $('#boardCalCard');
  const editModal = $('#boardEditModal'), editCard = $('#boardEditCard');
  if (!boardBtn || !calBtn || !boardModal || !calModal || !editModal) return;
  const COLS = [{ id: 'backlog', name: 'Backlog' }, { id: 'todo', name: 'To Do' }, { id: 'inprogress', name: 'In Progress' }, { id: 'done', name: 'Done' }];
  const ICON = {
    plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    prev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>',
    next: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>',
    close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    due: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/></svg>',
    note: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 3.5h8l4 4v12a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1z"/><path d="M14.5 3.5v4h4M8.5 12h7M8.5 15.5h7"/></svg>',
  };
  let cards = [], loadSeq = 0, authed = false, msg = '';
  let month = firstOfMonth(new Date()), openDay = null, editing = null, armed = false, focusAfter = null;
  const isOpen = (m) => !m.classList.contains('hidden');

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
    try { const j = await api('GET', '/api/board'); if (seq === loadSeq) { cards = j.tasks; msg = ''; draw(); } } catch (e) { if (seq === loadSeq) { msg = e.message; draw(); } }
  }
  // A refresh that was already on its way when the page changed a card would bring the old list back: drop it.
  const mine = () => { loadSeq++; };
  const changed = () => document.dispatchEvent(new CustomEvent('nm:board-changed', { detail: { from: 'board' } }));
  // Saves a change to one card; the pop-up shows it at once and puts it back if the server says no.
  async function patch(id, fields) {
    const c = cards.find((x) => x.id === id); if (!c) return;
    const before = { ...c }; Object.assign(c, fields); mine(); draw();
    try { Object.assign(c, await api('PUT', `/api/board/tasks/${encodeURIComponent(id)}`, fields)); mine(); msg = ''; } catch (e) { Object.assign(c, before); msg = e.message; }
    draw();
  }

  // ---- Shape ----
  function snippet(c) {
    const all = (c.body || '').match(/^[☐☑]/gm) || [];
    if (all.length) return `${all.filter((b) => b === '☑').length} of ${all.length} done`;
    return (c.body || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
  }
  const inCol = (id) => cards.filter((c) => c.column === id).sort((a, b) => a.rank - b.rank);
  const colName = (id) => COLS.find((c) => c.id === id)?.name || '';

  // ---- Drawing ----
  const head = (title, tools) => `<header class="bd-head"><h2>${title}</h2><p class="bd-msg" role="status" aria-live="polite">${esc(msg)}</p><span class="sp"></span>${tools}
    <button type="button" class="an-chip an-icon" data-bnew="todo" aria-label="New card" title="New card">${ICON.plus}</button><button type="button" class="an-chip an-icon" data-bclose aria-label="Close" title="Close">${ICON.close}</button></header>`;
  function draw() {
    if (drag?.started) return; // redrawing mid-drag would drop the card being dragged
    const keep = document.activeElement?.closest?.('[data-bcard]')?.dataset.bcard;
    if (isOpen(boardModal)) boardCard.innerHTML = head('Board', '') + boardHtml();
    if (isOpen(calModal)) calCard.innerHTML = head('Calendar', `<button type="button" class="an-chip an-icon" data-bmonth="-1" aria-label="Previous month" title="Previous month">${ICON.prev}</button>
      <span class="mo">${esc(month.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }))}</span>
      <button type="button" class="an-chip an-icon" data-bmonth="1" aria-label="Next month" title="Next month">${ICON.next}</button><button type="button" class="an-chip" data-bmonth="0">Today</button>`) + calendarHtml();
    const want = focusAfter || keep; focusAfter = null;
    if (want && !isOpen(editModal)) document.querySelector(`.bd-pop [data-bcard="${CSS.escape(want)}"]`)?.focus({ preventScroll: true });
  }
  function cardHtml(c) {
    const s = snippet(c);
    return `<div class="bd-card${c.column === 'done' ? ' done' : ''}" tabindex="0" role="button" data-bcard="${esc(c.id)}" aria-label="${esc(`${c.title}${c.due ? `, due ${dueLabel(c.due)}` : ''}. Enter to edit, Ctrl and arrow keys to move.`)}">
      <div class="t">${c.noteId ? `<i class="nt" title="Copied from a note">${ICON.note}</i>` : ''}${esc(c.title)}</div>${s ? `<div class="s">${esc(s)}</div>` : ''}
      ${c.due ? `<div class="m"><span class="due${late(c) ? ' late' : ''}">${ICON.due}${esc(dueLabel(c.due))}</span></div>` : ''}</div>`;
  }
  function boardHtml() {
    return `<div class="bd-cols">${COLS.map((col) => {
      const list = inCol(col.id);
      return `<section class="bd-col" data-col="${col.id}" aria-label="${col.name}"><header><span class="dot"></span><b>${col.name}</b><span class="n">${list.length}</span></header>
        <div class="bd-list" data-drop="${col.id}">${list.map(cardHtml).join('') || '<div class="bd-empty">No cards</div>'}</div></section>`;
    }).join('')}</div>`;
  }
  const chip = (c) => `<button type="button" class="bd-chip${c.column === 'done' ? ' done' : ''}${late(c) ? ' late' : ''}" data-bcard="${esc(c.id)}" data-col="${esc(c.column)}" title="${esc(`${c.title} · ${colName(c.column)}`)}"><span>${esc(c.title)}</span></button>`;
  function calendarHtml() {
    const first = month, start = new Date(first.getFullYear(), first.getMonth(), 1 - first.getDay());
    const days = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate(), weeks = Math.ceil((first.getDay() + days) / 7);
    const byDay = new Map();
    for (const c of cards) if (c.due) { if (!byDay.has(c.due)) byDay.set(c.due, []); byDay.get(c.due).push(c); }
    const now = today(), cells = [];
    for (let i = 0; i < weeks * 7; i++) {
      const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i), key = dayStr(d);
      const list = (byDay.get(key) || []).sort((a, b) => Number(a.column === 'done') - Number(b.column === 'done') || a.rank - b.rank);
      const shown = openDay === key ? list : list.slice(0, 3);
      cells.push(`<div class="bd-day${d.getMonth() !== first.getMonth() ? ' out' : ''}${key === now ? ' today' : ''}" data-day="${key}" title="Double-click to add a card due this day">
        <span class="n">${d.getDate()}</span>${shown.map(chip).join('')}${list.length > shown.length ? `<button type="button" class="bd-more" data-bday="${key}">+${list.length - shown.length} more</button>` : ''}</div>`);
    }
    const wds = Array.from({ length: 7 }, (_, i) => new Date(2026, 1, 1 + i).toLocaleDateString(undefined, { weekday: 'short' })); // 1 Feb 2026 was a Sunday
    const undated = cards.filter((c) => !c.due && c.column !== 'done').sort((a, b) => COLS.findIndex((x) => x.id === a.column) - COLS.findIndex((x) => x.id === b.column) || a.rank - b.rank);
    return `<div class="bd-wds">${wds.map((w) => `<span>${esc(w)}</span>`).join('')}</div><div class="bd-cal">${cells.join('')}</div>
      <div class="bd-tray" data-undate="1"><span>No due date${undated.length ? ' (drag onto a day)' : ''}:</span>${undated.map(chip).join('') || '<span>none</span>'}</div>`;
  }

  // ---- Pop-ups ----
  function open(which) {
    const [m, other] = which === 'cal' ? [calModal, boardModal] : [boardModal, calModal];
    close(other); m.classList.remove('hidden');
    (which === 'cal' ? calCard : boardCard).innerHTML = '<div class="bd-empty">Loading…</div>';
    draw(); load().then(() => (which === 'cal' ? calCard : boardCard).querySelector('[data-bnew]')?.focus({ preventScroll: true }));
  }
  function close(m) { if (!isOpen(m)) return; cancelDrag(); closeMenu(); m.classList.add('hidden'); m.firstElementChild.innerHTML = ''; (m === calModal ? calBtn : boardBtn).focus(); }
  boardBtn.addEventListener('click', () => open('board'));
  calBtn.addEventListener('click', () => open('cal'));
  function setAuthed(on) {
    authed = on; boardBtn.classList.toggle('hidden', !on); calBtn.classList.toggle('hidden', !on);
    if (!on) { cards = []; closeEdit(); close(boardModal); close(calModal); }
  }
  NM.me().then((s) => setAuthed(Boolean(s.authed))).catch(() => {});
  document.addEventListener('nm:auth', (e) => setAuthed(Boolean(e.detail?.authed)));
  document.addEventListener('nm:board-changed', (e) => { if (e.detail?.from !== 'board' && (isOpen(boardModal) || isOpen(calModal))) load(); });
  setInterval(() => { if (authed && !document.hidden && (isOpen(boardModal) || isOpen(calModal)) && !isOpen(editModal) && !drag) load(); }, 30_000);
  for (const m of [boardModal, calModal, editModal]) m.addEventListener('mousedown', (e) => { if (e.target === m) (m === editModal ? closeEdit() : close(m)); });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (drag) { e.stopPropagation(); cancelDrag(); return; }
    if (menu) { e.stopPropagation(); closeMenu(true); return; }
    if (isOpen(editModal)) { e.stopPropagation(); closeEdit(); } else if (isOpen(boardModal)) { e.stopPropagation(); close(boardModal); } else if (isOpen(calModal)) { e.stopPropagation(); close(calModal); }
  }, true);

  // ---- Card dialog: new and edit ----
  function openEdit(id, preset = {}) {
    const c = id ? cards.find((x) => x.id === id) : null; if (id && !c) return;
    editing = c ? c.id : 'new'; armed = false;
    const v = c || { title: '', body: '', column: 'todo', due: null, ...preset };
    editCard.innerHTML = `<form class="bd-form" id="boardForm" novalidate><h2 id="boardEditTitle">${c ? 'Edit card' : 'New card'}</h2>
      <label>Title<input name="title" type="text" maxlength="200" autocomplete="off" value="${esc(v.title)}" /></label>
      <div class="row"><label>Column<select name="column">${COLS.map((col) => `<option value="${col.id}"${col.id === v.column ? ' selected' : ''}>${col.name}</option>`).join('')}</select></label>
      <label>Due date<input name="due" type="date" value="${esc(v.due || '')}" /></label></div>
      <label>Details<textarea name="body" rows="7" spellcheck="true">${esc(v.body)}</textarea></label>
      ${c?.noteId ? '<p class="bd-hint">Copied from a note. Changes here stay on the board; the note is not changed.</p>' : ''}
      <p class="bd-err" id="boardErr" role="alert"></p>
      <div class="acts">${c ? `<button type="button" class="btn" data-bact="del">${c.noteId ? 'Take off the board' : 'Delete'}</button>` : ''}<span class="sp"></span><button type="button" class="btn" data-bact="cancel">Cancel</button><button type="submit" class="btn primary">${c ? 'Save' : 'Add card'}</button></div></form>`;
    editModal.classList.remove('hidden');
    editCard.querySelector('[name=title]').focus();
  }
  function closeEdit() {
    if (!isOpen(editModal)) return;
    const id = editing !== 'new' ? editing : null;
    editModal.classList.add('hidden'); editCard.innerHTML = ''; editing = null;
    const back = id && document.querySelector(`.bd-pop [data-bcard="${CSS.escape(id)}"]`);
    (back || (isOpen(calModal) ? calCard : boardCard).querySelector('[data-bnew]'))?.focus({ preventScroll: true });
  }
  async function removeCard(id) {
    mine(); await api('DELETE', `/api/board/tasks/${encodeURIComponent(id)}`); mine();
    cards = cards.filter((x) => x.id !== id); changed();
  }
  const formErr = (m) => { const el = $('#boardErr'); if (el) el.textContent = m; };
  editCard.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target.elements, fields = { title: f.title.value.trim(), body: f.body.value, column: f.column.value, due: f.due.value || null };
    if (!fields.title) { formErr('Give the card a title.'); f.title.focus(); return; }
    const submit = e.target.querySelector('[type=submit]'); submit.disabled = true;
    mine();
    try {
      let saved;
      if (editing === 'new') { saved = await api('POST', '/api/board/tasks', fields); cards.push(saved); } else { const c = cards.find((x) => x.id === editing); saved = Object.assign(c, await api('PUT', `/api/board/tasks/${encodeURIComponent(editing)}`, fields)); }
      mine();
      if (fields.due && isOpen(calModal)) month = firstOfMonth(new Date(`${fields.due}T00:00`));
      editing = saved.id; closeEdit(); msg = ''; focusAfter = saved.id; draw(); changed();
    } catch (err) { formErr(err.message); submit.disabled = false; }
  });
  editCard.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-bact]')?.dataset.bact; if (!act) return;
    if (act === 'cancel') { closeEdit(); return; }
    if (act === 'del') {
      const b = e.target.closest('[data-bact]');
      if (!armed) { armed = true; b.classList.add('warn'); b.textContent = 'Click again to confirm'; return; } // two clicks, no browser dialog
      try { await removeCard(editing); editing = null; closeEdit(); draw(); } catch (err) { formErr(err.message); }
    }
  });

  // ---- Clicks and keys in the pop-ups ----
  let swallowClick = false;
  function onClick(e) {
    if (swallowClick) { swallowClick = false; e.preventDefault(); e.stopPropagation(); return; }
    if (e.target.closest('[data-bclose]')) { close(e.currentTarget === calCard ? calModal : boardModal); return; }
    const n = e.target.closest('[data-bnew]'); if (n) { openEdit(null, { column: n.dataset.bnew }); return; }
    const m = e.target.closest('[data-bmonth]');
    if (m) { const d = Number(m.dataset.bmonth); month = d ? new Date(month.getFullYear(), month.getMonth() + d, 1) : firstOfMonth(new Date()); openDay = null; draw(); return; }
    const more = e.target.closest('[data-bday]'); if (more) { openDay = more.dataset.bday; draw(); return; }
    const c = e.target.closest('[data-bcard]'); if (c) openEdit(c.dataset.bcard);
  }
  boardCard.addEventListener('click', onClick, true);
  calCard.addEventListener('click', onClick, true);
  calCard.addEventListener('dblclick', (e) => {
    const day = e.target.closest('[data-day]'); if (!day || e.target.closest('[data-bcard], button')) return;
    openEdit(null, { column: 'todo', due: day.dataset.day });
  });
  // Enter opens a card; Ctrl+Left/Right moves it to the next column, Ctrl+Up/Down moves it within its column.
  boardCard.addEventListener('keydown', (e) => {
    const el = e.target.closest?.('.bd-card[data-bcard]'); if (!el) return;
    const c = cards.find((x) => x.id === el.dataset.bcard); if (!c) return;
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openEdit(c.id); return; }
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); const r = el.getBoundingClientRect(); openMenu(c.id, r.left + 12, r.top + 12, el); return; }
    if (!(e.ctrlKey || e.metaKey)) return;
    const ci = COLS.findIndex((x) => x.id === c.column);
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const to = COLS[ci + (e.key === 'ArrowLeft' ? -1 : 1)]; if (!to) return;
      e.preventDefault(); const list = inCol(to.id); focusAfter = c.id; patch(c.id, { column: to.id, rank: list.length ? list[list.length - 1].rank + 1 : 1 });
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      const list = inCol(c.column), i = list.indexOf(c), j = i + (e.key === 'ArrowUp' ? -1 : 1); if (j < 0 || j >= list.length) return;
      e.preventDefault();
      const beyond = list[j + (e.key === 'ArrowUp' ? -1 : 1)];
      const rank = beyond ? (list[j].rank + beyond.rank) / 2 : list[j].rank + (e.key === 'ArrowUp' ? -1 : 1);
      focusAfter = c.id; patch(c.id, { rank });
    }
  });

  // ---- Right-click menu on a card (board and calendar): edit, send to Claude, move, clear the date, delete ----
  let menu = null; // { el, id, back, armed }
  const mItem = (act, label, extra = '') => `<button type="button" role="menuitem" data-mact="${act}"${extra}>${label}</button>`;
  function openMenu(id, x, y, back) {
    closeMenu();
    const c = cards.find((t) => t.id === id); if (!c) return;
    const el = document.createElement('div');
    el.className = 'bd-menu'; el.setAttribute('role', 'menu'); el.setAttribute('aria-label', c.title);
    el.innerHTML = mItem('edit', 'Edit') + mItem('claude', esc(claudeLabel(c)), ` title="${esc(claudeTitle(c))}"`)
      + '<div class="sep" role="separator"></div>'
      + COLS.filter((col) => col.id !== c.column).map((col) => mItem(`move:${col.id}`, `Move to ${col.name}`, ` data-col="${col.id}"`)).join('')
      + (c.due ? '<div class="sep" role="separator"></div>' + mItem('undate', 'Remove due date') : '')
      + '<div class="sep" role="separator"></div>' + mItem('del', c.noteId ? 'Take off the board' : 'Delete', ' class="warn"');
    document.body.append(el);
    const w = el.offsetWidth, h = el.offsetHeight;
    el.style.left = `${Math.max(4, Math.min(x, innerWidth - w - 4))}px`; el.style.top = `${Math.max(4, Math.min(y, innerHeight - h - 4))}px`;
    menu = { el, id, back, armed: false };
    el.querySelector('[role=menuitem]').focus();
  }
  // Send to Claude goes through Nova (server/board-claude.js): Opus 5.5 unless the card's note names another model.
  const claudeOf = (c) => c.claude || { model: 'Opus 5.5', project: 'No project', fromNote: false };
  const claudeLabel = (c) => `Send to Claude (${claudeOf(c).model})`;
  const claudeTitle = (c) => { const t = claudeOf(c); return `Nova starts a T3 Code thread in ${t.project} on ${t.model}${t.fromNote ? ' (named in the note)' : ''}. Put a line like "model: sonnet 5.5" or "project: NewsMap" in the card to change them.`; };
  async function sendToClaude(id) {
    const c = cards.find((x) => x.id === id); if (!c) return;
    msg = `Sending "${c.title}" to Nova…`; draw();
    try { const r = await api('POST', `/api/board/tasks/${encodeURIComponent(id)}/claude`, { confirmed: true }); msg = r.message || 'Sent to Nova.'; } catch (e) { msg = e.message; }
    draw();
  }
  function closeMenu(refocus = false) {
    if (!menu) return;
    const { el, back, id } = menu; menu = null; el.remove();
    if (!refocus) return;
    // The pop-up may have redrawn while the menu was open, so find the card again by its id.
    const pop = back?.closest('.bd-pop') || (isOpen(calModal) ? calCard : boardCard);
    (back?.isConnected ? back : pop.querySelector(`[data-bcard="${CSS.escape(id)}"]`))?.focus({ preventScroll: true });
  }
  for (const root of [boardCard, calCard]) root.addEventListener('contextmenu', (e) => {
    const el = e.target.closest('[data-bcard]'); if (!el) return;
    e.preventDefault(); cancelDrag(); openMenu(el.dataset.bcard, e.clientX, e.clientY, el);
  });
  document.addEventListener('pointerdown', (e) => { if (menu && !menu.el.contains(e.target)) closeMenu(); }, true);
  addEventListener('blur', () => closeMenu());
  addEventListener('resize', () => closeMenu());
  document.addEventListener('scroll', () => closeMenu(), true);
  document.addEventListener('keydown', (e) => {
    if (!menu || !menu.el.contains(document.activeElement)) return;
    const items = [...menu.el.querySelectorAll('[role=menuitem]')], i = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus(); }
    else if (e.key === 'Home' || e.key === 'End') { e.preventDefault(); items[e.key === 'Home' ? 0 : items.length - 1].focus(); }
    else if (e.key === 'Tab') { e.preventDefault(); closeMenu(true); }
  });
  document.addEventListener('click', async (e) => {
    const b = menu && e.target.closest('.bd-menu [data-mact]'); if (!b) return;
    const { id } = menu, act = b.dataset.mact, c = cards.find((t) => t.id === id);
    if (!c) { closeMenu(); return; }
    if ((act === 'del' || act === 'claude') && menu.armed !== act) { // two clicks, like the dialog
      if (menu.armed) { const was = menu.el.querySelector(`[data-mact="${menu.armed}"]`); if (was) was.textContent = menu.armed === 'del' ? (c.noteId ? 'Take off the board' : 'Delete') : claudeLabel(c); }
      menu.armed = act; b.textContent = act === 'claude' ? `Click again to send (${claudeOf(c).model})` : 'Click again to confirm'; b.focus(); return;
    }
    closeMenu(act !== 'edit' && act !== 'del');
    if (act === 'edit') openEdit(id);
    else if (act === 'claude') sendToClaude(id);
    else if (act === 'undate') patch(id, { due: null });
    else if (act.startsWith('move:')) { const to = act.slice(5), list = inCol(to); focusAfter = id; patch(id, { column: to, rank: list.length ? list[list.length - 1].rank + 1 : 1 }); }
    else if (act === 'del') { try { await removeCard(id); msg = ''; } catch (err) { msg = err.message; } draw(); }
  });

  // ---- Dragging (pointer events): cards between and within columns, and onto calendar days ----
  let drag = null; // { id, el, x0, y0, started, ghost, offX, offY }
  const ph = document.createElement('div'); ph.className = 'bd-ph';
  for (const root of [boardCard, calCard]) {
    root.addEventListener('dragstart', (e) => { if (e.target.closest?.('[data-bcard]')) e.preventDefault(); });
    root.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || drag) return;
      const el = e.target.closest('[data-bcard]'); if (!el) return;
      drag = { id: el.dataset.bcard, el, x0: e.clientX, y0: e.clientY, started: false };
    });
  }
  function startDrag() {
    const r = drag.el.getBoundingClientRect();
    drag.offX = drag.x0 - r.left; drag.offY = drag.y0 - r.top;
    drag.ghost = drag.el.cloneNode(true); drag.ghost.classList.add('bd-ghost'); drag.ghost.removeAttribute('tabindex'); drag.ghost.setAttribute('aria-hidden', 'true');
    drag.ghost.style.width = `${r.width}px`;
    document.body.append(drag.ghost);
    // On the board the placeholder takes the card's place at its own height, so nothing below it jumps when the drag
    // starts or when the placeholder moves past a neighbour (a jump would move the drop point under the pointer).
    if (drag.el.parentElement?.matches('[data-drop]')) { ph.style.height = `${r.height}px`; drag.el.before(ph); drag.el.classList.add('lifted'); } else ph.style.height = '';
    drag.el.classList.add('dragging'); document.documentElement.classList.add('bd-dragging');
    drag.started = true;
  }
  function clearMarks() { ph.remove(); for (const el of document.querySelectorAll('.bd-pop .over')) el.classList.remove('over'); }
  function cancelDrag() {
    if (!drag) return;
    drag.ghost?.remove(); drag.el.classList.remove('dragging', 'lifted'); document.documentElement.classList.remove('bd-dragging'); clearMarks();
    const was = drag.started; drag = null; if (was) draw();
  }
  document.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (!drag.started) { if (Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < 5) return; startDrag(); }
    e.preventDefault();
    drag.ghost.style.transform = `translate(${e.clientX - drag.offX}px, ${e.clientY - drag.offY}px)`;
    const at = document.elementFromPoint(e.clientX, e.clientY);
    const list = at?.closest('.bd-pop [data-drop]'), day = at?.closest('.bd-pop [data-day], .bd-pop [data-undate]');
    const zone = list || day;
    for (const el of document.querySelectorAll('.bd-pop .over')) if (el !== zone) el.classList.remove('over');
    zone?.classList.add('over');
    if (!list) { ph.remove(); return; }
    // Near the top or bottom of a long column, scroll it.
    const lr = list.getBoundingClientRect();
    if (e.clientY < lr.top + 28) list.scrollTop -= 12; else if (e.clientY > lr.bottom - 28) list.scrollTop += 12;
    // The placeholder goes before the first card whose middle is below the pointer.
    const after = [...list.querySelectorAll('.bd-card:not(.dragging)')].find((el) => { const r = el.getBoundingClientRect(); return e.clientY < r.top + r.height / 2; });
    list.querySelector('.bd-empty')?.remove();
    if (after) { if (ph.nextElementSibling !== after || ph.parentElement !== list) list.insertBefore(ph, after); } else if (ph.parentElement !== list || ph.nextElementSibling) list.append(ph);
  });
  document.addEventListener('pointerup', (e) => {
    if (!drag) return;
    if (!drag.started) { drag = null; return; } // a plain click: the click handler opens the card
    swallowClick = true; setTimeout(() => { swallowClick = false; }, 0);
    const id = drag.id, c = cards.find((x) => x.id === id);
    const at = document.elementFromPoint(e.clientX, e.clientY);
    const list = ph.parentElement?.matches('[data-drop]') ? ph.parentElement : at?.closest('.bd-pop [data-drop]');
    const day = at?.closest('.bd-pop [data-day], .bd-pop [data-undate]');
    let fields = null;
    if (c && list) {
      const rankOf = (el) => (el?.dataset?.bcard && el.dataset.bcard !== id ? cards.find((x) => x.id === el.dataset.bcard)?.rank : undefined);
      let prev, next;
      if (ph.parentElement === list) { prev = ph.previousElementSibling; next = ph.nextElementSibling; } else { const all = [...list.querySelectorAll('.bd-card')]; prev = all[all.length - 1]; }
      while (prev && prev.dataset?.bcard === id) prev = prev.previousElementSibling;
      while (next && next.dataset?.bcard === id) next = next.nextElementSibling;
      const a = rankOf(prev), b = rankOf(next);
      const rank = a !== undefined && b !== undefined ? (a + b) / 2 : a !== undefined ? a + 1 : b !== undefined ? b - 1 : 1;
      if (c.column !== list.dataset.drop || c.rank !== rank) fields = { column: list.dataset.drop, rank };
    } else if (c && day) {
      const due = day.dataset.day || null; if (c.due !== due) fields = { due };
    }
    drag.ghost.remove(); drag.el.classList.remove('dragging', 'lifted'); document.documentElement.classList.remove('bd-dragging'); clearMarks();
    drag = null; focusAfter = id;
    if (fields) patch(id, fields); else draw();
  });
  document.addEventListener('pointercancel', cancelDrag);
})();
