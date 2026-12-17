/* The browser check's pass running out under an open page. A tab left open past its Anubis pass keeps the page it has,
   but from then on every API call gets Anubis's challenge page (HTML, status 200) instead of JSON: the schedule
   showed "Unexpected token '<'" and the brief stopped updating. The page cannot take the check from fetch, so the
   first such answer reloads it, which takes the check and earns a new pass. At most once a minute (a check that keeps
   failing does not loop), and a hidden tab waits until it is shown. Loaded before app.js, so it wraps every fetch. */
(function () {
  const KEY = 'nm-pass-reload', GAP = 60_000;
  const real = window.fetch.bind(window);
  let pending = false;
  function renew() {
    if (pending) return;
    let last = 0;
    try { last = Number(sessionStorage.getItem(KEY)) || 0; } catch { /* storage off: still reload once */ }
    if (Date.now() - last < GAP) return;
    pending = true;
    const go = () => {
      try { sessionStorage.setItem(KEY, String(Date.now())); } catch { /* storage off */ }
      location.reload();
    };
    if (document.visibilityState === 'hidden') document.addEventListener('visibilitychange', () => { if (document.visibilityState !== 'hidden') go(); });
    else go();
  }
  window.fetch = async function (input, init) {
    const r = await real(input, init);
    try {
      const u = new URL(typeof input === 'string' ? input : input?.url || String(input), location.href);
      if (u.origin === location.origin && u.pathname.startsWith('/api/') && /^text\/html/i.test(r.headers.get('content-type') || '')) renew();
    } catch { /* never let the guard break a call */ }
    return r;
  };
})();
