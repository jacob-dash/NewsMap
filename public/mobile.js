/* iPhone home-screen app (iOS 26): with the translucent status bar, iOS sizes the web view shorter than the screen by
   the status bar's height (797 of 844pt on an iPhone 13) and paints the strip below it itself, in the page's
   background colour. Nothing on the page can draw there, so when that shortfall is detected: colour the strip to match
   the feed sheet so it reads as part of it, drop the home-indicator padding (the indicator sits in that strip, not
   over the page), and publish the shortfall as --ios-gap. Fixed elements are still placed against the full screen,
   so anything pinned to the bottom (the feed sheet, the anime view, dialogs) is lifted by --ios-gap to sit above the
   strip instead of being cut off under it. A larger shortfall is the on-screen keyboard and is ignored. */
(() => {
  const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  // Only the translucent status bar (which lets the map run behind the clock) triggers the short view. With a solid
  // one the page starts under the status bar, so the same 47pt difference is expected and nothing needs covering up.
  const translucent = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')?.content === 'black-translucent';
  if (!standalone || !translucent) return;
  const root = document.documentElement;
  const theme = document.querySelector('meta[name="theme-color"]');
  const baseTheme = theme?.content;
  const fit = () => {
    const long = Math.max(screen.width, screen.height), short = Math.min(screen.width, screen.height);
    const gap = Math.round((innerHeight >= innerWidth ? long : short) - innerHeight);
    const isShort = gap > 0 && gap <= 64;
    root.classList.toggle('ios-short-view', isShort);
    if (isShort) { root.style.setProperty('--safe-b', '0px'); root.style.setProperty('--ios-gap', `${gap}px`); }
    else { root.style.removeProperty('--safe-b'); root.style.removeProperty('--ios-gap'); }
    if (theme) theme.content = isShort ? getComputedStyle(root).getPropertyValue('--surface').trim() || baseTheme : baseTheme;
  };
  fit();
  addEventListener('resize', fit);
  addEventListener('orientationchange', () => setTimeout(fit, 300));
  addEventListener('pageshow', fit);
})();

/* Phone and tablet touches that are not layout: the Back gesture closes whatever is on top (a dialog or the anime view)
   instead of leaving the app, and the search box gets a placeholder that fits. Loaded after every panel script, and
   closes things the way a person would (a tap on the dialog's backdrop, the anime view's back button), so each
   panel's own close logic runs. */
(() => {
  const NM = window.NewsMap; if (!NM) return;
  const touch = matchMedia('(pointer: coarse)');
  const search = document.getElementById('search');
  const longHint = search.placeholder;
  const fitHint = () => { search.placeholder = NM.isPhone() ? 'Search news, places' : longHint; };
  fitHint(); addEventListener('resize', fitHint);

  // ---- Back gesture ----
  // Each layer that opens pushes one history entry; Back pops it and closes the top layer. A layer closed by its own
  // button takes its entry back off the stack so the history stays in step.
  const anime = document.getElementById('anime');
  const layers = () => [anime, ...document.querySelectorAll('.an-modal')].filter((el) => el && !el.classList.contains('hidden'));
  let depth = 0, eating = 0, keepUrl = null;
  const sync = () => {
    if (!touch.matches) return;
    const open = layers().length;
    while (depth < open) { history.pushState({ nmLayer: depth + 1 }, '', location.href); depth++; }
    if (depth > open) { const n = depth - open; depth = open; eating++; keepUrl = location.href; history.go(-n); }
  };
  function closeTop() {
    const open = layers(); if (!open.length) return;
    // Dialogs sit above the anime view; among dialogs the later one in the page is drawn on top.
    const modals = open.filter((el) => el !== anime);
    const top = modals.at(-1);
    document.activeElement?.blur?.();
    if (top) {
      for (const type of ['mousedown', 'click']) {
        if (top.classList.contains('hidden')) break;
        top.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
      }
    } else document.getElementById('animeBack')?.click();
  }
  addEventListener('popstate', () => {
    if (eating > 0) { eating--; if (!eating && keepUrl) { history.replaceState(history.state, '', keepUrl); keepUrl = null; } return; }
    if (depth <= 0) return;
    depth--;
    const before = layers().length;
    closeTop();
    // If the layer would not close, put its entry back.
    setTimeout(() => { if (layers().length >= before) sync(); }, 0);
  });
  const watch = new MutationObserver(() => queueMicrotask(sync));
  for (const el of [anime, ...document.querySelectorAll('.an-modal')]) if (el) watch.observe(el, { attributes: true, attributeFilter: ['class'] });
  sync();
})();
