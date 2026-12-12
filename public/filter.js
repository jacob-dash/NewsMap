/* The map's filter box. Commas separate alternatives ("russia, ukraine" shows events matching either); each term must
   start a word in the event's text or its hidden tags (country, related countries, topics: server/tags.js), so
   "russia" finds "Russian" and a strike filed under Kursk, but not "Prussia". Used by app.js; kept apart so the
   tests can run it. */
(function () {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // "Russia, Ukraine ," -> ['russia', 'ukraine']; an empty list means no filter.
  function terms(q) {
    return String(q || '').toLowerCase().split(',').map((t) => t.trim().replace(/\s+/g, ' ')).filter(Boolean).slice(0, 20);
  }
  const reCache = new Map();
  function termRe(t) {
    let re = reCache.get(t);
    if (!re) { re = new RegExp(`(?<![\\p{L}\\p{N}])${esc(t)}`, 'u'); if (reCache.size > 200) reCache.clear(); reCache.set(t, re); }
    return re;
  }
  function hay(ev) {
    const tags = ev.tags || {};
    return [ev.headline, ev.summary, ev.place, ev.country, tags.country, ...(tags.countries || []), ...(tags.topics || []),
      // Each source's headline, not the outlet's name: "ParsToday Russian" reporting on Iran is not a Russia story.
      ...(ev.sources || []).map((s) => `${s.title || ''} ${s.titleEn || ''}`)].filter(Boolean).join(' \n ').toLowerCase();
  }
  function matches(ev, list) {
    if (!list || !list.length) return true;
    const h = hay(ev);
    return list.some((t) => termRe(t).test(h));
  }
  window.NewsFilter = { terms, matches };
})();
