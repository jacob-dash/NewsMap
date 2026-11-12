/* Late boot: the optional perf probe and the service worker. A file, not inline, so the CSP can forbid inline script. */
if (location.search.includes('perf=1')) { const s = document.createElement('script'); s.src = 'diag.js'; document.body.appendChild(s); }
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) navigator.serviceWorker.register('/sw.js').catch(() => {});
