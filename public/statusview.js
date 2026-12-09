// Status view: ctrl-click anywhere in NewsMap shows the spherein.space status page over the whole window, and
// ctrl-click anywhere on it (or Esc) goes back to the map. On this PC (the desktop shell, localhost:3000) it frames
// Nova's local copy of the page in its embed mode, which asks to be closed by postMessage; status.spherein.space
// itself refuses to be framed, so anywhere else it opens in a new tab instead.
(() => {
  const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
  const ORIGIN = 'http://127.0.0.1:8777';
  const LOCAL_URL = `${ORIGIN}/status?embed`;
  const PUBLIC_URL = 'https://status.spherein.space/';
  let view = null, frame = null, lastFocus = null;

  function build() {
    view = document.createElement('div');
    view.id = 'statusView';
    view.className = 'hidden';
    view.setAttribute('role', 'dialog');
    view.setAttribute('aria-label', 'Status (ctrl-click or Esc to close)');
    frame = document.createElement('iframe');
    frame.className = 'sv-frame';
    frame.title = 'Status';
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.addEventListener('load', () => { if (!view.classList.contains('hidden')) frame.focus(); });
    view.append(frame);
    document.body.append(view);
  }

  const authed = () => Boolean(window.NewsMap?.authed?.());
  function open() {
    if (!authed()) return;
    if (!LOCAL) { window.open(PUBLIC_URL, '_blank', 'noopener'); return; }
    if (!view) build();
    lastFocus = document.activeElement;
    view.classList.remove('hidden');
    frame.src = LOCAL_URL; // a fresh load each time, never a stale picture from the last visit
  }

  function close() {
    if (!view || view.classList.contains('hidden')) return;
    view.classList.add('hidden');
    frame.src = 'about:blank'; // stops its polling while hidden
    lastFocus?.focus?.();
  }

  document.addEventListener('nm:auth', (e) => { if (!e.detail?.authed) close(); });
  window.addEventListener('message', (e) => {
    if (view && e.origin === ORIGIN && e.source === frame.contentWindow && e.data?.source === 'sphere-status' && e.data.type === 'close') close();
  });
  // Ctrl-click anywhere opens it, for signed-in visitors only (anyone else's ctrl-click stays an ordinary one).
  // Captured first and swallowed, so the click does nothing else (no link, map or button action); once the view is
  // open its clicks land in the frame, which closes it on a ctrl-click of its own.
  document.addEventListener('click', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.button !== 0 || !authed()) return;
    e.preventDefault(); e.stopPropagation();
    open();
  }, true);
  // Esc while focus is still on this page. Captured first, so the anime calendar or the map don't also react to it.
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && view && !view.classList.contains('hidden')) { e.preventDefault(); e.stopPropagation(); close(); }
  }, true);

  if (window.NewsMap) window.NewsMap.statusView = { open, close };
})();
