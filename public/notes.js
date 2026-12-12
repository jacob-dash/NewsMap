/* Notes: a small notepad behind the login. The button sits in the anime bar, before the MyFigureCollection link.
   Plain text, saved to the server a moment after typing stops. Lines can be checkboxes (Ctrl+Enter toggles one).
   The same panel is the Notes view of the anime calendar's Board tab (board.js), where it is shown inside the page;
   each note is also a card on that board. */
(() => {
  const NM = window.NewsMap; if (!NM) return;
  const { $, esc, ago } = NM;
  const btn = $('#notesBtn'), modal = $('#notesModal'), card = $('#notesCard'); if (!btn || !modal) return;
  const BOX = '☐', TICK = '☑'; // ☐ ☑
  let notes = [], current = null, query = '', saveTimer = null, saving = null, armed = false, status = '', inline = null;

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
  };
  function renderList() {
    const el = $('#notesList'); if (!el) return;
    const list = shown();
    el.innerHTML = list.length ? list.map((n) => `<button type="button" class="nt-row ${n === current ? 'on' : ''}" data-note="${esc(n.id)}"><span class="t">${n.pinned ? `<i class="pin">${ICON.pin}</i>` : ''}${esc(titleOf(n))}</span><span class="s">${esc(snippet(n))}</span><span class="d">${esc(ago(n.updatedAt))}</span></button>`).join('')
      : `<div class="nt-none">${query ? 'Nothing matches.' : 'No notes yet.'}</div>`;
  }
  function renderEditor() {
    const el = $('#notesEdit'); if (!el) return;
    armed = false;
    if (!current) { el.innerHTML = `<div class="nt-blank"><button type="button" class="btn" data-act="new">${ICON.plus}<span>New note</span></button></div>`; return; }
    el.innerHTML = `<div class="nt-bar"><input id="notesTitle" type="text" maxlength="200" placeholder="Title" autocomplete="off" value="${esc(current.title)}" />
        <button type="button" class="an-chip an-icon" data-act="box" title="Checkbox on this line (Ctrl+Enter)" aria-label="Checkbox on this line">${ICON.check}</button>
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
  async function load() {
    card.innerHTML = '<div class="nt-blank">Loading…</div>';
    try {
      const keep = current?.id; notes = (await api('GET', '/api/notes')).notes;
      current = notes.find((n) => n.id === keep) || sorted()[0] || null; status = ''; render();
      (current ? $('#notesBody') : $('#notesFind'))?.focus({ preventScroll: true });
    } catch (e) { card.innerHTML = `<div class="nt-blank">${esc(e.message)}</div>`; }
  }
  // Puts the panel back in its dialog after the board showed it in the page.
  function home() { if (card.parentElement !== modal) { modal.append(card); card.classList.remove('inline'); } inline = null; }
  async function open() { await flush(); home(); modal.classList.remove('hidden'); await load(); }
  function close() { if (modal.classList.contains('hidden')) return; flush(); modal.classList.add('hidden'); btn.focus(); document.dispatchEvent(new CustomEvent('nm:notes-closed')); }
  // The board's Notes view: the same panel, shown in the given element. While the dialog is open it stays there.
  NM.notes = {
    async mount(el) {
      if (!modal.classList.contains('hidden')) return false;
      if (inline !== el) { el.append(card); card.classList.add('inline'); inline = el; }
      await load(); return true;
    },
    async unmount() { await flush(); home(); },
    flush,
  };
  btn.addEventListener('click', open);
  modal.addEventListener('mousedown', (e) => { if (e.target === modal) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modal.classList.contains('hidden')) { e.stopPropagation(); close(); } }, true);
})();
