/* TV glue for the news map (tv.js does the generic part: detection, focus ring, arrow navigation, Back). Here, in TV mode:
   - rows that only take a mouse click (feed items, layer rows, anime cards, saved places) become arrow
     targets, map pins are left out of arrow navigation (hundreds of them would swamp it; a feed item flies the map to
     its story instead), and Back leaves the map / closes the anime view instead of leaving the site.
   Arrow keys pan the map while it has focus (Leaflet's own keyboard handling); Back hands focus back to the feed. */
(() => {
  const TV = window.TV; if (!TV || !TV.on) return;

  // ---- arrow targets ----
  const CLICKABLE = '#feedList .item, .lg, .an-ep, .an-card-s, .an-act[data-id], .an-hit, .place-menu [data-place], [data-note], #toast .toast';
  const mark = (root) => {
    if (!root.querySelectorAll) return;
    for (const el of root.querySelectorAll(CLICKABLE)) if (!el.hasAttribute('data-tv-focus')) { el.setAttribute('data-tv-focus', ''); el.tabIndex = 0; }
    // Leaflet makes every marker focusable; on a TV they stay reachable by flying to them from the feed.
    for (const el of root.querySelectorAll('.leaflet-marker-icon[tabindex="0"]')) el.tabIndex = -1;
  };
  const feedList = document.getElementById('feedList');
  const firstItem = () => feedList?.querySelector('.item.active') || feedList?.querySelector('.item');
  let started = false;
  const settle = () => {
    // Start on the newest story once the feed has loaded, unless the viewer already moved somewhere.
    const first = feedList?.querySelector('.item');
    if (!first) return;
    for (const el of document.querySelectorAll('[data-tv-autofocus]')) if (el !== first) el.removeAttribute('data-tv-autofocus');
    first.setAttribute('data-tv-autofocus', '');
    const a = document.activeElement;
    if (!started && (!a || a === document.body || a === document.documentElement || a.closest('.leaflet-control-container'))) { started = true; TV.focusFirst(); }
  };
  let queued = false;
  new MutationObserver(() => {
    if (queued) return; queued = true;
    requestAnimationFrame(() => { queued = false; mark(document.body); settle(); });
  }).observe(document.body, { childList: true, subtree: true });
  mark(document.body); settle();

  const mapEl = document.getElementById('map');
  const anime = document.getElementById('anime');
  const placeMenu = document.getElementById('placeMenu');
  const openModal = () => [...document.querySelectorAll('.an-modal')].some((m) => !m.classList.contains('hidden'));
  addEventListener('tv-back', (e) => {
    if (openModal()) return;                                  // tv.js closes the dialog
    if (placeMenu && !placeMenu.classList.contains('hidden')) { placeMenu.classList.add('hidden'); document.getElementById('placeBtn')?.focus(); e.preventDefault(); return; }
    if (anime && !anime.classList.contains('hidden')) { e.preventDefault(); document.getElementById('animeBack')?.click(); setTimeout(() => (firstItem() || document.getElementById('brandBtn'))?.focus(), 50); return; }
    if (mapEl && mapEl.contains(document.activeElement)) { e.preventDefault(); (firstItem() || document.getElementById('search'))?.focus(); }
  });
  // Opening the anime view: start on its first card rather than wherever focus was under it.
  // The anime view covers the map and the feed; what is under it is no arrow target (tv.js skips [inert]).
  const under = ['map', 'feed', 'legend', 'credit'].map((id) => document.getElementById(id)).filter(Boolean);
  if (anime) new MutationObserver(() => {
    const shown = !anime.classList.contains('hidden');
    for (const el of under) el.inert = shown;
    if (!shown) return;
    setTimeout(() => { if (!anime.contains(document.activeElement)) (anime.querySelector('.an-ep, .an-card-s, #animeTabs button.on') || anime.querySelector('button'))?.focus(); }, 400);
  }).observe(anime, { attributes: true, attributeFilter: ['class'] });

  // A dialog that opens takes the remote's focus; when it closes, focus goes back to what opened it.
  const opener = new Map();
  for (const m of document.querySelectorAll('.an-modal')) new MutationObserver(() => {
    if (!m.classList.contains('hidden')) {
      if (!m.contains(document.activeElement)) { opener.set(m, document.activeElement); setTimeout(() => { if (!m.contains(document.activeElement)) TV.focusFirst(); }, 250); }
    } else {
      const back = opener.get(m); opener.delete(m);
      setTimeout(() => { if (back && back.isConnected && (document.activeElement === document.body || !document.activeElement)) back.focus({ preventScroll: true }); }, 50);
    }
  }).observe(m, { attributes: true, attributeFilter: ['class'] });
})();
