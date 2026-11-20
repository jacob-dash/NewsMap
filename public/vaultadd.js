/* Add to the vault: a plus button on the anime page, in front of the alerts bell. One click looks through every
   browser on this PC (history, bookmarks, open tabs) for nhentai and xvideos links the vault does not hold yet and
   offers to queue them; the vault does the downloading. Signed-in users only, and only while the vault is running. */
(() => {
  const $ = (s) => document.querySelector(s);
  const btn = $('#vaultAddBtn'), bell = $('#animeBell'); if (!btn || !bell) return;
  let pop = null, shown = false, run = 0;

  function setShown(yes) {
    shown = yes; btn.classList.toggle('hidden', !yes);
    // Whichever of the two comes first on the right-hand side carries the gap that pushes the group over.
    btn.style.marginLeft = yes ? 'auto' : ''; bell.style.marginLeft = yes ? '' : 'auto';
    if (!yes) close();
  }
  const check = (authed) => { if (!authed) return setShown(false); fetch('/vault/api/queue').then((r) => setShown(r.ok)).catch(() => setShown(false)); };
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
  async function open() {
    close(); const mine = ++run; btn.classList.add('on');
    pop = document.createElement('div'); pop.className = 'va-pop';
    pop.innerHTML = '<div class="va-main">Looking through your browsers…</div><div class="va-row"><span class="va-msg"></span><a href="/vault/" target="_blank" rel="noopener">Open vault</a><button type="button" class="an-chip" hidden>Add</button></div>';
    const r = btn.getBoundingClientRect();
    pop.style.top = `${r.bottom + 8}px`; pop.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
    document.body.append(pop);
    const main = pop.querySelector('.va-main'), msg = pop.querySelector('.va-msg'), go = pop.querySelector('button');
    const fail = (err) => { if (mine !== run) return; main.textContent = err.message; main.classList.add('bad'); go.hidden = true; };
    try {
      const s = await call('GET'); if (mine !== run) return;
      msg.textContent = s.browsers.map((b) => b.name).join(' · ');
      msg.title = s.browsers.map((b) => `${b.name}: ${both(b.galleries, b.videos)}`).join('\n');
      const fresh = s.fresh.galleries + s.fresh.videos;
      if (!fresh) { main.textContent = s.found.galleries + s.found.videos ? 'Nothing new. Everything in your browsers is already in the vault.' : 'No nhentai or xvideos links found in your browsers.'; return; }
      main.textContent = `${both(s.fresh.galleries, s.fresh.videos)} not in the vault yet`;
      go.hidden = false; go.textContent = `Add ${fresh.toLocaleString()}`;
      go.onclick = async () => {
        go.disabled = true; main.textContent = 'Adding…';
        try { const done = await call('POST'); if (mine !== run) return; main.textContent = `${done.queued.toLocaleString()} queued. The vault is downloading them.`; go.hidden = true; } catch (err) { fail(err); }
      };
    } catch (err) { fail(err); }
  }
  btn.addEventListener('click', (e) => { e.stopPropagation(); if (pop) close(); else if (shown) open(); });
  document.addEventListener('click', (e) => { if (pop && !pop.contains(e.target)) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && pop) close(); });
  window.addEventListener('resize', close);
})();
