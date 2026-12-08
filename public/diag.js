/* Rendering benchmark, loaded only with ?perf=1. Waits for data, times the news-pin canvas redraw, the traffic canvas
   draw and the frame rate while panning, then POSTs the numbers to /api/diag (the server logs them and writes
   data/perf-last.json). Open http://localhost:3000/?perf=1 in the browser that feels slow and read the server log. */
const perfPost = (o) => fetch('/api/diag', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(o) }).catch(() => {});
window.addEventListener('error', (e) => perfPost({ stage: 'error', ua: navigator.userAgent, msg: String(e.message), src: `${e.filename}:${e.lineno}` }));
window.addEventListener('unhandledrejection', (e) => perfPost({ stage: 'rejection', ua: navigator.userAgent, msg: String(e.reason && (e.reason.stack || e.reason)) }));
(async () => {
  const NM = window.NewsMap;
  perfPost({ stage: 'start', ua: navigator.userAgent, hasNewsMap: !!NM, leaflet: !!window.L, hidden: document.hidden, dpr: devicePixelRatio });
  if (!NM) return;
  const map = NM.map, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  await sleep(12_000);
  const r = { at: new Date().toISOString(), ua: navigator.userAgent, dpr: devicePixelRatio, size: map.getSize(), zoom: map.getZoom(), pins: NM.pinCount?.(), traffic: NM.trafficCount?.() ?? null, lite: document.documentElement.classList.contains('lite') };
  { const t0 = performance.now(); let n = 0; while (performance.now() === t0 && n < 5e6) n++; r.timerGranularityMs = Math.round((performance.now() - t0) * 1000) / 1000; }
  const time = (fn, n) => { const t = performance.now(); for (let i = 0; i < n; i++) fn(); return Math.round(((performance.now() - t) / n) * 100) / 100; };
  if (NM.redrawPins) r.pinRedrawMs = time(NM.redrawPins, 20);
  if (NM.trafficDraw) r.trafficDrawMs = time(NM.trafficDraw, 10);
  // Frame intervals while the map pans continuously for 2.5 s.
  // (Animation frames only run while the tab is in front; give up after 6 s so the rest still gets reported.)
  const frames = []; let last = performance.now(); const end = last + 2500;
  await new Promise((res) => { const giveUp = setTimeout(res, 6000); const step = (t) => { frames.push(t - last); last = t; map.panBy([4, 0], { animate: false }); if (t < end) requestAnimationFrame(step); else { clearTimeout(giveUp); res(); } }; requestAnimationFrame(step); });
  frames.shift(); frames.sort((a, b) => a - b);
  const q = (p) => (frames.length ? Math.round(frames[Math.min(frames.length - 1, Math.floor(frames.length * p))] * 10) / 10 : null);
  r.panFrames = { n: frames.length, medianMs: q(.5), p90Ms: q(.9), maxMs: q(1), hidden: document.hidden };
  r.stage = 'done'; await perfPost(r);
  console.log('[perf]', r); document.title = 'perf done';
})();
