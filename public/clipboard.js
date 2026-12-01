/* The history stays on the authenticated server, never in localStorage or the shell cache. */
(() => {
  const $ = (s) => document.querySelector(s);
  const btn = $('#clipboardBtn'), modal = $('#clipboardModal');
  if (!btn || !modal) return;
  const list = $('#clipboardList'), find = $('#clipboardFind'), message = $('#clipboardMessage');
  let authed = false, open = false, entries = [], paused = false, generation = 0, signature = '', copying = false;
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  async function api(method = 'GET', body, suffix = '') {
    const r = await fetch(`/api/clipboard${suffix}`, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
    if (r.status === 401) { setAuth(false); throw new Error('Sign in to use clipboard history.'); }
    if (!r.ok) throw new Error('Clipboard history could not be updated. Try again.');
    return r.json();
  }
  function setAuth(value) {
    authed = value; btn.classList.toggle('hidden', !value);
    if (!value) { close(); entries = []; list.replaceChildren(); }
  }
  fetch('/api/me').then((r) => r.json()).then((s) => setAuth(Boolean(s.authed))).catch(() => {});
  document.addEventListener('nm:auth', (e) => setAuth(Boolean(e.detail?.authed)));
  function close() { open = false; generation++; modal.classList.add('hidden'); btn.classList.remove('on'); if (authed) btn.focus(); }
  function render() {
    entries = entries.filter((e) => e.expiresAt > Date.now());
    const q = find.value.trim().toLowerCase(), shown = entries.filter((e) => e.text.toLowerCase().includes(q));
    const next = JSON.stringify([q, shown.map((e) => e.id)]);
    if (signature !== next) {
      signature = next;
      list.innerHTML = shown.length ? shown.map((e) => `<article class="cb-entry"><div class="cb-meta"><span>${esc(e.source)} · ${esc(new Date(e.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))} · <span data-expiry="${e.expiresAt}"></span></span><div><button type="button" class="btn" data-copy="${esc(e.id)}">Copy</button><button type="button" class="btn" data-delete="${esc(e.id)}" aria-label="Delete clipboard entry">Delete</button></div></div><pre tabindex="0">${esc(e.text)}</pre></article>`).join('') : `<div class="cb-empty">${q ? 'No matching text.' : 'No clipboard history yet. Copy some text to get started.'}</div>`;
    }
    for (const el of list.querySelectorAll('[data-expiry]')) el.textContent = `expires in ${Math.max(1, Math.ceil((Number(el.dataset.expiry) - Date.now()) / 60_000))} min`;
    $('#clipboardClear').disabled = entries.length === 0;
  }
  async function refresh() {
    const mine = ++generation;
    try {
      const data = await api(); if (!open || !authed || mine !== generation) return;
      entries = data.entries; paused = data.paused;
      $('#clipboardPause').textContent = paused ? 'Resume capture' : 'Pause capture';
      $('#clipboardPause').setAttribute('aria-pressed', String(paused));
      $('#clipboardScope').textContent = `${paused ? 'Capture paused.' : data.watching ? 'Capturing copied text on this Windows PC and copy/paste inside NewsMap.' : 'Capturing copy/paste inside NewsMap. Windows capture is unavailable.'} Up to 100 entries, 64,000 characters each. Text only.`;
      render();
    } catch (e) { if (open && mine === generation) message.textContent = e.message; }
  }
  btn.onclick = () => { open = true; signature = ''; modal.classList.remove('hidden'); btn.classList.add('on'); message.textContent = ''; render(); find.focus(); refresh(); };
  $('#clipboardClose').onclick = close;
  modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
  modal.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); close(); }
    if (e.key === 'Tab') {
      const focusable = [...modal.querySelectorAll('button:not(:disabled), input, [tabindex="0"]')];
      const first = focusable[0], last = focusable.at(-1);
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  });
  find.oninput = render;
  $('#clipboardClear').onclick = async () => {
    generation++;
    try { await api('DELETE'); entries = []; render(); message.textContent = 'History cleared.'; } catch (e) { message.textContent = e.message; }
  };
  $('#clipboardPause').onclick = async () => {
    try { await api('PUT', { paused: !paused }); await refresh(); } catch (e) { message.textContent = e.message; }
  };
  list.addEventListener('click', async (e) => {
    const copy = e.target.closest('[data-copy]'), del = e.target.closest('[data-delete]');
    if (copy) {
      const entry = entries.find((item) => item.id === copy.dataset.copy && item.expiresAt > Date.now());
      if (!entry) { render(); return; }
      try {
        copying = true;
        if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(entry.text);
        else {
          const field = document.createElement('textarea'); field.value = entry.text; modal.append(field); field.select();
          try { if (!document.execCommand('copy')) throw new Error('Copy failed'); } finally { field.remove(); copy.focus(); }
        }
        message.textContent = 'Copied. Ready to paste.';
      } catch { message.textContent = 'Could not copy automatically. Select the text and copy it.'; }
      finally { copying = false; }
    }
    if (del) {
      generation++;
      try { await api('DELETE', undefined, `/${encodeURIComponent(del.dataset.delete)}`); entries = entries.filter((item) => item.id !== del.dataset.delete); render(); } catch (err) { message.textContent = err.message; }
    }
  });
  function capture(e) {
    if (!authed || paused || copying || e.target.closest?.('input[type="password"], [data-no-clipboard]')) return;
    let text = e.clipboardData?.getData('text/plain') || '';
    if (e.type !== 'paste' && !text) {
      const target = e.target;
      text = typeof target.value === 'string' && typeof target.selectionStart === 'number' ? target.value.slice(target.selectionStart, target.selectionEnd) : window.getSelection()?.toString() || '';
    }
    if (!text.trim() || text.length > 64_000) return;
    // Wait until other copy handlers have had a chance to provide custom clipboard text.
    queueMicrotask(() => {
      if (e.type !== 'paste') text = e.clipboardData?.getData('text/plain') || text;
      api('POST', { text, source: e.type === 'paste' ? 'Paste' : 'Copy' }).then(() => { if (open) refresh(); }).catch(() => {});
    });
  }
  for (const type of ['copy', 'cut', 'paste']) document.addEventListener(type, capture);
  setInterval(() => { if (open) render(); else entries = entries.filter((e) => e.expiresAt > Date.now()); }, 1000);
  setInterval(() => { if (open && !document.hidden) refresh(); }, 5000);
})();
