/* Notes: a small notepad behind the login. The button sits in the anime bar, before the MyFigureCollection link.
   Plain text, saved to the server a moment after typing stops. Lines can be checkboxes (Ctrl+Enter toggles one).
   A note can be put on the work board (board.js) with the board button: the board gets its own card, a copy of the
   note, and the same button takes it off again. Notes are not on the board unless they are put there. */
(() => {
  const NM = window.NewsMap; if (!NM) return;
  const { $, esc, ago } = NM;
  const btn = $('#notesBtn'), modal = $('#notesModal'), card = $('#notesCard'); if (!btn || !modal) return;
  const BOX = '☐', TICK = '☑'; // ☐ ☑
  let notes = [], current = null, query = '', saveTimer = null, saving = null, armed = false, status = '';
  let onBoard = new Map(); // note id -> its card on the work board

  // ---- Server ----
  async function api(method, url, body) {
    const r = await NM.privateFetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
    if (r.status === 401) { setAuthed(false); close(); throw new Error('Sign in to use notes'); }
    const j = r.status === 204 ? null : await r.json().catch(() => null);
    if (!r.ok) throw new Error(j?.error || `Could not reach the server (${r.status})`);
    return j;
  }
  function setAuthed(on) { btn.classList.toggle('hidden', !on); }
  window.NewsMap.me().then((s) => setAuthed(Boolean(s.authed))).catch(() => {});
  document.addEventListener('nm:auth', (e) => { setAuthed(Boolean(e.detail?.authed)); if (!e.detail?.authed) close(); });

  // ---- Shape ----
  const titleOf = (n) => n.title || n.body.split('\n').find((l) => l.trim())?.replace(/^[☐☑]\s*/, '').slice(0, 80) || 'Untitled';
  const boxes = (n) => { const all = n.body.match(/^[☐☑]/gm) || []; return all.length ? { done: all.filter((b) => b === TICK).length, all: all.length } : null; };
  const snippet = (n) => { const b = boxes(n); if (b) return `${b.done} of ${b.all} done`; const lines = n.body.split('\n').map((l) => l.trim()).filter(Boolean); return (n.title ? lines[0] : lines[1]) || ''; };
  const sorted = () => notes.slice().sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
  const shown = () => { const q = query.trim().toLowerCase(); return sorted().filter((n) => !q || `${n.title}\n${n.body}`.toLowerCase().includes(q)); };

  // ---- Saving: a moment after typing stops, and always before switching, closing or leaving ----
  function setStatus(s) { status = s; const el = $('#notesState'); if (el) el.textContent = s; }
  function queueSave() { if (!current) return; current.dirty = true; setStatus('Editing'); clearTimeout(saveTimer); saveTimer = setTimeout(flush, 700); }
  async function flush() {
    clearTimeout(saveTimer); await saving;
    const n = current; if (!n?.dirty) return;
    n.dirty = false; setStatus('Saving');
    saving = api('PUT', `/api/notes/${encodeURIComponent(n.id)}`, { title: n.title, body: n.body }).then((s) => { n.updatedAt = s.updatedAt; if (n === current && !n.dirty) setStatus('Saved'); renderList(); })
      .catch((e) => { n.dirty = true; if (n === current) setStatus(e.message); });
    await saving;
  }
  window.addEventListener('pagehide', () => { const n = current; if (n?.dirty) navigator.sendBeacon?.(`/api/notes/${encodeURIComponent(n.id)}/save`, new Blob([JSON.stringify({ title: n.title, body: n.body })], { type: 'application/json' })); });

  // ---- Drawing ----
  const ICON = {
    plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    check: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8.5 12.2l2.4 2.4 4.6-5"/></svg>',
    pin: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3.5h6l-1 5.5 3.5 3.5v1.5h-11V12.5L10 9z"/><path d="M12 14v6.5"/></svg>',
    bin: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 12.5h9l1-12.5"/></svg>',
    close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    board: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4" width="17" height="16" rx="2.5"/><path d="M9.2 4v16M14.8 4v16M5.8 8h1.4M11.3 8h1.4M11.3 11.5h1.4M16.8 8h1.4"/></svg>',
  };
  function renderList() {
    const el = $('#notesList'); if (!el) return;
    const list = shown();
    el.innerHTML = list.length ? list.map((n) => `<button type="button" class="nt-row ${n === current ? 'on' : ''}" data-note="${esc(n.id)}"><span class="t">${n.pinned ? `<i class="pin">${ICON.pin}</i>` : ''}${onBoard.has(n.id) ? `<i class="brd" title="On the board">${ICON.board}</i>` : ''}${esc(titleOf(n))}</span><span class="s">${esc(snippet(n))}</span><span class="d">${esc(ago(n.updatedAt))}</span></button>`).join('')
      : `<div class="nt-none">${query ? 'Nothing matches.' : 'No notes yet.'}</div>`;
  }
  function renderEditor() {
    const el = $('#notesEdit'); if (!el) return;
    armed = false;
    if (!current) { el.innerHTML = `<div class="nt-blank"><button type="button" class="btn" data-act="new">${ICON.plus}<span>New note</span></button></div>`; return; }
    el.innerHTML = `<div class="nt-bar"><input id="notesTitle" type="text" maxlength="200" placeholder="Title" autocomplete="off" value="${esc(current.title)}" />
        <button type="button" class="an-chip an-icon" data-act="box" title="Checkbox on this line (Ctrl+Enter)" aria-label="Checkbox on this line">${ICON.check}</button>
        <button type="button" class="an-chip an-icon ${onBoard.has(current.id) ? 'on' : ''}" data-act="board" title="${onBoard.has(current.id) ? 'On the board: click to take it off' : 'Put on the board'}" aria-label="On the board" aria-pressed="${onBoard.has(current.id)}">${ICON.board}</button>
        <button type="button" class="an-chip an-icon ${current.pinned ? 'on' : ''}" data-act="pin" title="Keep at the top" aria-label="Keep at the top" aria-pressed="${current.pinned}">${ICON.pin}</button>
        <button type="button" class="an-chip an-icon" data-act="del" title="Delete this note" aria-label="Delete this note">${ICON.bin}</button></div>
      <textarea id="notesBody" spellcheck="true" placeholder="Write here.">${esc(current.body)}</textarea>
      <div class="nt-foot"><span id="notesState">${esc(status)}</span><span>${current.createdAt ? `created ${esc(new Date(current.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }))}` : ''}</span></div>`;
  }
  function render() {
    card.innerHTML = `<aside class="nt-side"><div class="nt-top"><input id="notesFind" type="search" placeholder="Search notes" autocomplete="off" value="${esc(query)}" /><button type="button" class="an-chip an-icon" data-act="new" title="New note" aria-label="New note">${ICON.plus}</button></div><div id="notesList" class="nt-list"></div></aside>
      <section id="notesEdit" class="nt-edit"></section><button type="button" class="an-chip an-icon close" data-act="close" aria-label="Close">${ICON.close}</button>`;
    renderList(); renderEditor();
  }
  async function select(id) {
    await flush();
    current = notes.find((n) => n.id === id) || null; setStatus('');
    renderList(); renderEditor();
  }

  // ---- Checkbox lines ----
  // Ctrl+Enter or the toolbar button turns the caret's line into a checkbox, then ticks and unticks it.
  function toggleBox(ta) {
    const v = ta.value, at = ta.selectionStart, from = v.lastIndexOf('\n', at - 1) + 1, head = v.slice(from, from + 2);
    const [next, shift] = head === `${BOX} ` ? [`${TICK} `, 0] : head === `${TICK} ` ? [`${BOX} `, 0] : [`${BOX} `, 2];
    ta.value = v.slice(0, from) + next + v.slice(from + (shift ? 0 : 2));
    ta.selectionStart = ta.selectionEnd = at + shift;
    current.body = ta.value; queueSave(); renderList();
  }
  // Enter on a checkbox line starts the next one; Enter on an empty checkbox ends the list.
  function continueBox(ta, e) {
    const v = ta.value, at = ta.selectionStart; if (at !== ta.selectionEnd) return;
    const from = v.lastIndexOf('\n', at - 1) + 1, line = v.slice(from, at);
    if (!/^[☐☑] /.test(line)) return;
    e.preventDefault();
    if (line.length === 2) { ta.value = v.slice(0, from) + v.slice(at); ta.selectionStart = ta.selectionEnd = from; }
    else { ta.value = `${v.slice(0, at)}\n${BOX} ${v.slice(at)}`; ta.selectionStart = ta.selectionEnd = at + 3; }
    current.body = ta.value; queueSave();
  }

  // ---- Events ----
  card.addEventListener('input', (e) => {
    if (e.target.id === 'notesFind') { query = e.target.value; renderList(); return; }
    if (!current) return;
    if (e.target.id === 'notesTitle') current.title = e.target.value; else if (e.target.id === 'notesBody') current.body = e.target.value; else return;
    queueSave(); renderList();
  });
  card.addEventListener('keydown', (e) => {
    if (e.target.id !== 'notesBody') { if (e.target.id === 'notesTitle' && e.key === 'Enter') { e.preventDefault(); $('#notesBody')?.focus(); } return; }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); toggleBox(e.target); } else if (e.key === 'Enter' && !e.shiftKey) continueBox(e.target, e);
  });
  card.addEventListener('click', async (e) => {
    const row = e.target.closest('[data-note]'); if (row) { select(row.dataset.note); return; }
    const act = e.target.closest('[data-act]')?.dataset.act; if (!act) return;
    try {
      if (act === 'close') close();
      else if (act === 'new') { await flush(); const n = await api('POST', '/api/notes', {}); notes.push(n); query = ''; current = n; setStatus(''); render(); $('#notesTitle')?.focus(); }
      else if (act === 'box') { const ta = $('#notesBody'); ta.focus(); toggleBox(ta); }
      else if (act === 'board' && current) {
        const n = current, card = onBoard.get(n.id);
        if (card) { await api('DELETE', `/api/board/tasks/${encodeURIComponent(card)}`); onBoard.delete(n.id); setStatus('Taken off the board'); }
        else { await flush(); const c = await api('POST', '/api/board/tasks', { noteId: n.id }); onBoard.set(n.id, c.id); setStatus('On the board, in Backlog'); }
        renderList(); renderEditor(); document.dispatchEvent(new CustomEvent('nm:board-changed', { detail: { from: 'notes' } }));
      }
      else if (act === 'pin' && current) { const n = current; n.pinned = !n.pinned; renderList(); renderEditor(); await api('PUT', `/api/notes/${encodeURIComponent(n.id)}`, { pinned: n.pinned }); }
      else if (act === 'del' && current) {
        const b = e.target.closest('[data-act]');
        if (!armed) { armed = true; b.classList.add('warn'); b.title = 'Click again to delete'; setStatus('Click the bin again to delete'); return; } // two clicks, no dialog
        const n = current; clearTimeout(saveTimer); n.dirty = false; await saving;
        await api('DELETE', `/api/notes/${encodeURIComponent(n.id)}`);
        notes = notes.filter((x) => x !== n); current = shown()[0] || null; setStatus(''); renderList(); renderEditor();
      }
    } catch (err) { setStatus(err.message); }
  });

  // ---- Open and close ----
  async function open() {
    modal.classList.remove('hidden'); card.innerHTML = '<div class="nt-blank">Loading…</div>';
    try {
      const keep = current?.id; notes = (await api('GET', '/api/notes')).notes;
      await loadBoard();
      current = notes.find((n) => n.id === keep) || sorted()[0] || null; status = ''; render();
      (current ? $('#notesBody') : $('#notesFind'))?.focus();
    } catch (e) { card.innerHTML = `<div class="nt-blank">${esc(e.message)}</div>`; }
  }
  // Which notes have a card on the board. A board that cannot be read only hides the markers.
  async function loadBoard() {
    try { onBoard = new Map((await api('GET', '/api/board')).tasks.filter((t) => t.noteId).map((t) => [t.noteId, t.id])); } catch { onBoard = new Map(); }
  }
  document.addEventListener('nm:board-changed', async (e) => { if (e.detail?.from === 'notes' || modal.classList.contains('hidden')) return; await loadBoard(); renderList(); paintBoardBtn(); });
  function paintBoardBtn() {
    const b = card.querySelector('[data-act="board"]'); if (!b || !current) return;
    const on = onBoard.has(current.id);
    b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); b.title = on ? 'On the board: click to take it off' : 'Put on the board';
  }
  function close() { if (modal.classList.contains('hidden')) return; flush(); modal.classList.add('hidden'); btn.focus(); }
  btn.addEventListener('click', open);
  modal.addEventListener('mousedown', (e) => { if (e.target === modal) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modal.classList.contains('hidden')) { e.stopPropagation(); close(); } }, true);
})();
