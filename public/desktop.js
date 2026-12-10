/* Desktop: the helpers that live in DESKTOP_DIR on this PC. The monitor button sits in the anime bar before the
   firewall shield and only exists for a signed-in user. One tab holds the Stream Wall's own control page (served
   under /streamwall), one the Market Wall's (under /marketwall), and one lists the window tools with a start/stop
   button each. */
(() => {
  const NM = window.NewsMap; if (!NM) return;
  const { $, esc } = NM;
  const btn = $('#deskBtn'), modal = $('#deskModal'), card = $('#deskCard'); if (!btn || !modal) return;
  let authed = false, data = null, timer = null, tab = 'wall', busy = '', shown = '';
  const CLOSE = '<button type="button" class="an-chip an-icon close" data-act="close" aria-label="Close"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>';
  const isOpen = () => !modal.classList.contains('hidden');
  // Tabs that hold another program's own control page: [tool id in desktop-tools.json, label, where it is served].
  const PAGES = { wall: ['stream-wall', 'Stream Wall', '/streamwall/'], market: ['market-wall', 'Market Wall', '/marketwall/'] };
  const pageTool = () => data?.tools?.find((t) => t.id === PAGES[tab]?.[0]);

  function note() {
    const p = data?.picker;
    if (!p?.enabled) return '<span class="dk-note">Replacements are chosen by viewer count</span>';
    if (p.lastError) return `<span class="dk-note" title="${esc(p.lastError)}">AI stream picking paused: ${esc(p.lastError)}</span>`;
    return `<span class="dk-note ok" title="${esc(p.model)}">AI picks replacement streams${p.picked ? ` · ${p.picked} chosen` : ''}</span>`;
  }
  function body() {
    if (!data) return '<div class="dk-empty">Loading…</div>';
    if (data.error) return `<div class="dk-empty">${esc(data.error)}</div>`;
    if (PAGES[tab]) {
      const [id, label, src] = PAGES[tab], w = pageTool();
      if (!w) return `<div class="dk-empty">The ${label} is not listed in desktop-tools.json.</div>`;
      if (!w.running) return `<div class="dk-empty"><span>The ${label} is not running.</span><button type="button" class="btn primary" data-start="${id}"${busy ? ' disabled' : ''}>Start the ${label}</button></div>`;
      return `<iframe class="dk-frame" src="${src}" title="${label} control"></iframe>`;
    }
    return `<ul class="dk-list">${data.tools.map((t) => {
      const action = t.once ? ['start', 'Run'] : t.running ? (t.canStop ? ['stop', 'Stop'] : null) : ['start', 'Start'];
      return `<li><i class="dot ${t.once ? 'act' : t.running ? 'on' : ''}" title="${t.once ? 'Action' : t.running ? 'Running' : 'Not running'}"></i><div><b>${esc(t.name)}</b><p>${esc(t.about)}</p></div>${action ? `<button type="button" class="btn sm" data-${action[0]}="${esc(t.id)}"${busy ? ' disabled' : ''}>${busy === t.id ? '…' : action[1]}</button>` : '<span class="dk-note">Running</span>'}</li>`;
    }).join('')}</ul>`;
  }
  function paint() {
    btn.classList.toggle('hidden', !(authed && data?.enabled));
    if (!isOpen()) return;
    // A page tab is a live frame: rebuild the card only when what it shows really changes.
    const key = JSON.stringify([tab, busy, data?.error, tab === 'wall' ? data?.picker : null, PAGES[tab] ? pageTool()?.running : data?.tools]);
    if (key === shown) return;
    shown = key;
    const tabs = [['wall', 'Stream Wall'], ['market', 'Markets'], ['tools', 'Window tools']].map(([id, label]) => `<button type="button" data-tab="${id}" class="${tab === id ? 'on' : ''}">${label}</button>`).join('');
    card.innerHTML = `${CLOSE}<div class="dk-hd"><h3>Desktop</h3><nav class="dk-tabs">${tabs}</nav>${tab === 'wall' ? note() : ''}</div>${body()}`;
  }
  async function refresh() {
    if (!authed || document.hidden) return;
    try {
      const r = await window.NewsMap.privateFetch('/api/desktop');
      if (r.status === 401) { authed = false; data = null; } else if (r.ok) data = await r.json();
    } catch { /* keep the last picture */ }
    paint();
  }
  async function act(id, verb) {
    busy = id; paint();
    try {
      const r = await window.NewsMap.privateFetch(`/api/desktop/${encodeURIComponent(id)}/${verb}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const next = await r.json().catch(() => ({}));
      if (r.ok) data = next; else data = { ...data, error: next.error || 'That did not work' };
    } catch { /* the next refresh shows the truth */ }
    // Helpers take a moment to appear in, or leave, the process list.
    setTimeout(() => { busy = ''; refresh(); }, 2500);
  }
  // Only while the panel is open; the button itself needs one read to know the panel exists.
  function pace() { clearInterval(timer); timer = authed && isOpen() ? setInterval(refresh, 5000) : null; }
  function setAuthed(on) { authed = on; if (!on) { data = null; close(); } paint(); pace(); if (on) refresh(); }
  window.NewsMap.me().then((s) => setAuthed(Boolean(s.authed))).catch(() => {});
  document.addEventListener('nm:auth', (e) => { if (Boolean(e.detail?.authed) !== authed) setAuthed(Boolean(e.detail?.authed)); });

  function open() { modal.classList.remove('hidden'); shown = ''; paint(); pace(); refresh(); }
  function close() { if (!isOpen()) return; modal.classList.add('hidden'); card.innerHTML = ''; shown = ''; pace(); }
  btn.addEventListener('click', open);
  card.addEventListener('click', (e) => {
    const t = e.target.closest('button'); if (!t) return;
    if (t.dataset.act === 'close') close();
    else if (t.dataset.tab) { tab = t.dataset.tab; paint(); }
    else if (t.dataset.start) act(t.dataset.start, 'start');
    else if (t.dataset.stop) act(t.dataset.stop, 'stop');
  });
  modal.addEventListener('mousedown', (e) => { if (e.target === modal) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && isOpen()) { e.stopPropagation(); close(); } }, true);
})();
