/* Add to the vault: a plus button on the anime page, in front of the alerts bell. One click looks at the tabs
   open right now in every browser on this PC (not history or bookmarks) for nhentai and xvideos pages the vault
   does not hold yet and offers to queue them; the vault does the downloading. Signed-in users only. */
(() => {
  const $ = (s) => document.querySelector(s);
  const btn = $('#vaultAddBtn'); if (!btn) return;
  let pop = null, shown = false, run = 0;

  function setShown(yes) {
    shown = yes; btn.classList.toggle('hidden', !yes);
    if (!yes) close();
  }
  // A temporary vault outage must not make the action disappear. Opening it reports errors.
  const check = (authed) => setShown(authed);
  fetch('/api/me').then((r) => r.json()).then((s) => check(Boolean(s.authed))).catch(() => {});
  document.addEventListener('nm:auth', (e) => check(Boolean(e.detail?.authed)));

  function close() { run++; pop?.remove(); pop = null; btn.classList.remove('on'); }
  const count = (n, one, many) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
  const both = (g, v) => [g ? count(g, 'gallery', 'galleries') : '', v ? count(v, 'video', 'videos') : ''].filter(Boolean).join(' and ');
  async function call(method) {
    const res = await fetch('/api/vault/browsers', method === 'POST' ? { method, headers: { 'Content-Type': 'application/json' }, body: '{}' } : undefined);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || (res.status === 401 ? 'Sign in first' : res.status === 429 ? 'Too many tries, wait a minute' : 'That did not work'));
    return data;
  }
  // "Open vault": the vault's own short address (https://vault/) when this browser can reach it, which only the
  // PC running it can; anywhere else the signed-in /vault/ path. A no-cors request settles either way if the
  // name resolves and the certificate is trusted, and fails if not.
  let direct = null;
  function reachable(url) {
    if (!url) return Promise.resolve(false);
    if (direct && direct.url === url) return direct.ok;
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 1500);
    const ok = /^https?:\/\//.test(url || '') ? fetch(new URL('logo', url), { mode: 'no-cors', cache: 'no-store', credentials: 'omit', signal: ctl.signal }).then(() => true, () => false).finally(() => clearTimeout(t)) : Promise.resolve(false);
    direct = { url, ok };
    return ok;
  }
  async function open() {
    close(); const mine = ++run; btn.classList.add('on');
    pop = document.createElement('div'); pop.className = 'va-pop';
    pop.innerHTML = '<div class="va-main">Looking at your open tabs…</div><div class="va-row"><span class="va-msg"></span><a href="/vault/" target="_blank" rel="noopener">Open vault</a><button type="button" class="an-chip" hidden>Add</button></div>';
    const r = btn.getBoundingClientRect();
    pop.style.top = `${r.bottom + 8}px`; pop.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
    document.body.append(pop);
    const main = pop.querySelector('.va-main'), msg = pop.querySelector('.va-msg'), go = pop.querySelector('button'), link = pop.querySelector('a');
    const fail = (err) => { if (mine !== run) return; main.textContent = err.message; main.classList.add('bad'); go.hidden = true; };
    try {
      const s = await call('GET'); if (mine !== run) return;
      // Only a nicer link: it must never stop the scan or the Add button.
      reachable(s.open).then((ok) => { if (ok && mine === run) link.href = s.open; }).catch(() => {});
      msg.textContent = s.browsers.map((b) => b.name).join(' · ');
      msg.title = s.browsers.map((b) => `${b.name}: ${both(b.galleries, b.videos)}`).join('\n');
      const fresh = s.fresh.galleries + s.fresh.videos;
      if (!fresh) { main.textContent = s.found.galleries + s.found.videos ? 'Nothing new. Every open tab is already in the vault.' : 'No nhentai or xvideos tabs are open right now.'; return; }
      if (s.locked) main.title = 'The vault is locked, so it cannot say which of these it already has. Those are skipped when it unlocks.';
      main.textContent = s.locked ? `${both(s.fresh.galleries, s.fresh.videos)} open in your tabs. The vault is locked: they download after you unlock it.` : `${both(s.fresh.galleries, s.fresh.videos)} open in your tabs, not in the vault yet`;
      go.hidden = false; go.textContent = `Add ${fresh.toLocaleString()}`;
      go.onclick = async () => {
        go.disabled = true; main.textContent = 'Adding…';
        try { const done = await call('POST'); if (mine !== run) return; main.textContent = !done.queued ? 'Nothing new to add.' : done.locked ? `${done.queued.toLocaleString()} added. They download when you unlock the vault.` : `${done.queued.toLocaleString()} queued. The vault is downloading them.`; go.hidden = true; } catch (err) { fail(err); }
      };
    } catch (err) { fail(err); }
  }
  btn.addEventListener('click', (e) => { e.stopPropagation(); if (pop) close(); else if (shown) open(); });
  document.addEventListener('click', (e) => { if (pop && !pop.contains(e.target)) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && pop) close(); });
  window.addEventListener('resize', close);
})();
