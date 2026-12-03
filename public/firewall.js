/* Firewall: a read-only look at netguard, the separate program that watches this PC's outbound traffic. The shield
   sits in the anime bar before the notes button and only exists for a signed-in user. Blocking and trusting stay on
   netguard's own page, which the panel links to. */
(() => {
  const NM = window.NewsMap; if (!NM) return;
  const { $, esc, safeUrl } = NM;
  const btn = $('#fwBtn'), modal = $('#fwModal'), card = $('#fwCard'); if (!btn || !modal) return;
  let authed = false, data = null, timer = null;

  const rate = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB/s` : b >= 1024 ? `${Math.round(b / 1024)} KB/s` : `${b} B/s`);
  const since = (ts) => { const s = Math.max(0, Date.now() / 1000 - ts); return s < 90 ? 'just now' : s < 5400 ? `${Math.round(s / 60)}m ago` : s < 129600 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`; };
  const ICON = {
    close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    out: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4.5h5.5V10M19.5 4.5l-8 8M10 6.5H5.5a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1V14"/></svg>',
  };

  const quantity = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
  function repositorySection(risk, open) {
    const affected = risk?.affected || [];
    const total = affected.reduce((sum, repo) => sum + repo.findings, 0);
    const status = {
      unavailable: 'Repository scan unavailable.',
      disabled: 'Repository checks are off.',
      pending: 'Waiting for the first repository scan.',
      scanning: `Scan in progress · ${risk?.scanned} of ${risk?.total} repositories checked.`,
      error: 'Scan reported an error. Available results may be stale.',
      complete: total ? '' : 'No findings in the checked dependencies.',
    };
    const notes = [status[risk?.state] ?? status.unavailable];
    if (risk?.gaps) notes.push(`Coverage gaps in ${quantity(risk.gaps, 'repository', 'repositories')}.`);
    if (risk?.completed) notes.push(`Last completed scan ${new Date(risk.completed * 1000).toLocaleString()}.`);
    const note = `<p>${esc(notes.filter(Boolean).join(' '))}</p>`;
    if (!total) return `<section class="fw-repos"><h4>Repository dependency risk</h4>${note}</section>`;
    const rows = affected.map((repo) => {
      const severity = repo.highest === 'unrated' ? 'Severity unrated' : `Highest severity · ${repo.highest}`;
      const details = [severity, repo.exploited && `${repo.exploited} known exploited`, repo.stale && 'Latest check failed · showing previous findings'].filter(Boolean);
      return `<li><b>${esc(repo.name)}</b><span>${quantity(repo.findings, 'finding')} · ${esc(details.join(' · '))}</span></li>`;
    }).join('');
    return `<details class="fw-repos"${open ? ' open' : ''}><summary><strong>Repository dependency risk</strong> · ${quantity(total, 'finding')} in ${quantity(affected.length, 'repository', 'repositories')}</summary>
      ${note}<ul>${rows}</ul><p>Open Threat Analysis in NetGuard for affected packages and fixes.</p></details>`;
  }

  function paintButton() {
    const show = authed && data?.enabled;
    btn.classList.toggle('hidden', !show); if (!show) return;
    const n = data.running ? data.counts.now : 0;
    btn.classList.toggle('alert', n > 0); btn.classList.toggle('down', !data.running);
    btn.querySelector('.badge').textContent = n > 0 ? (n > 9 ? '9+' : n) : '';
    const repos = data.repositoryRisk?.affected?.length;
    btn.title = [!data.running ? 'PC firewall dashboard unavailable' : n ? `Firewall · ${quantity(n, 'PC alert')} to review now` : 'Firewall',
      repos && `Dependency findings in ${quantity(repos, 'repository', 'repositories')}`].filter(Boolean).join(' · ');
    btn.setAttribute('aria-label', btn.title);
  }
  function pcSection(d) {
    if (!d?.running) return `<div class="fw-empty">${esc(d?.error || 'PC firewall dashboard unavailable.')}</div>`;
    const p = d.protection, pill = (ok, label, title = '') => `<span class="fw-pill ${ok ? 'ok' : 'bad'}" title="${esc(title)}">${esc(label)}</span>`;
    const rows = d.review.map((a) => `<li class="${a.priority}"><i class="sev ${esc(a.severity)}"></i><div><b>${esc(a.process || 'Unknown program')}</b><span class="to">${esc(a.host)}${a.port ? `:${a.port}` : ''}</span><p>${esc(a.message)}</p>${a.reason ? `<p class="why">${esc(a.reason)}</p>` : ''}</div><time>${esc(since(a.ts))}${a.count > 1 ? ` · ${a.count}×` : ''}</time></li>`).join('');
    return `<div class="fw-stats"><div><b>${d.counts.now}</b><span>review now</span></div><div><b>${d.counts.look}</b><span>worth a look</span></div><div><b>${rate(d.live.down)}</b><span>down</span></div><div><b>${rate(d.live.up)}</b><span>up</span></div><div><b>${d.live.connections}</b><span>connections · ${d.live.programs} programs</span></div></div>
      <div class="fw-pills">${pill(p.defender, p.defender ? 'Defender on' : 'Defender off')}${pill(p.elevated, p.elevated ? 'Full visibility' : 'Limited visibility', p.elevated ? '' : 'netguard is not running as Administrator, so it cannot block or see every program')}${p.blocks ? pill(true, `${p.blocks} blocked`) : ''}${p.learning ? '<span class="fw-pill">Learning</span>' : ''}${p.issues.map((i) => pill(false, i)).join('')}</div>
      ${rows ? `<ul class="fw-list">${rows}</ul>` : '<div class="fw-empty">No PC alerts need review.</div>'}
      <div class="fw-foot">${d.counts.routine ? `${d.counts.routine} routine notes are on the firewall page · ` : ''}Blocking and trusting are done on the firewall page.</div>`;
  }
  function paintPanel() {
    if (modal.classList.contains('hidden') || !data) return;
    const close = `<button type="button" class="an-chip an-icon close" data-act="close" aria-label="Close">${ICON.close}</button>`;
    const link = data.page ? `<a class="btn sm" href="${safeUrl(data.page)}" target="_blank" rel="noopener">${ICON.out}<span>Open firewall</span></a>` : '';
    const open = card.querySelector('details.fw-repos')?.open;
    const scroll = card.querySelector('.fw-body')?.scrollTop || 0;
    const focusedSummary = document.activeElement === card.querySelector('summary');
    card.innerHTML = `${close}<div class="fw-hd"><h3>Firewall</h3>${link}</div>
      <div class="fw-body">${repositorySection(data.repositoryRisk, open)}
      <h4 class="fw-pc">This PC</h4>${pcSection(data)}</div>`;
    card.querySelector('.fw-body').scrollTop = scroll;
    if (focusedSummary) card.querySelector('summary')?.focus({ preventScroll: true });
  }
  async function refresh() {
    if (!authed || document.hidden) return;
    try {
      const r = await fetch('/api/netguard');
      if (r.status === 401) { setAuthed(false); return; }
      if (r.ok) { const result = await r.json(); if (authed) data = result; }
    } catch { /* keep the last picture */ }
    paintButton(); paintPanel();
  }
  // Every 30 seconds in the background, every 5 while the panel is open.
  function pace() { clearInterval(timer); timer = authed ? setInterval(refresh, modal.classList.contains('hidden') ? 30_000 : 5000) : null; }
  function setAuthed(on) { authed = on; if (!on) { data = null; close(); } paintButton(); pace(); if (on) refresh(); }
  fetch('/api/me').then((r) => r.json()).then((s) => setAuthed(Boolean(s.authed))).catch(() => {});
  document.addEventListener('nm:auth', (e) => { if (Boolean(e.detail?.authed) !== authed) setAuthed(Boolean(e.detail?.authed)); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  document.addEventListener('nm:live', () => { if (authed) refresh(); });

  function open() { modal.classList.remove('hidden'); card.innerHTML = '<div class="fw-empty">Loading…</div>'; paintPanel(); pace(); refresh(); }
  function close() { if (modal.classList.contains('hidden')) return; modal.classList.add('hidden'); card.innerHTML = ''; pace(); }
  btn.addEventListener('click', open);
  card.addEventListener('click', (e) => { if (e.target.closest('[data-act="close"]')) close(); });
  modal.addEventListener('mousedown', (e) => { if (e.target === modal) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modal.classList.contains('hidden')) { e.stopPropagation(); close(); } }, true);
})();
