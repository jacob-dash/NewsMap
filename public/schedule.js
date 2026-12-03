// A view of the same calendar and reminders used by Nova's morning brief.
(() => {
  const btn = document.getElementById('scheduleBtn'), modal = document.getElementById('scheduleModal'), card = document.getElementById('scheduleCard');
  if (!btn || !modal || !card) return;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const safeUrl = (s) => { try { const u = new URL(String(s ?? ''), location.href); return /^https?:$/.test(u.protocol) ? esc(u.href) : '#'; } catch { return '#'; } };
  const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const fromKey = (s) => new Date(`${s}T12:00:00`);
  const add = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, 12);
  let selected = dayKey(new Date()), month = fromKey(selected), view = 'week', data = null, loading = false, error = '', request = 0, opener = btn;
  let timer;
  function header() {
    return `<header class="sc-head"><div><h2 id="scheduleTitle">My schedule</h2><p>Calendar, Nova &amp; Discord reminders</p></div><button class="btn" data-sc="close" aria-label="Close schedule">Close</button></header>
      <div class="sc-toolbar"><nav aria-label="Schedule view">${['today', 'week', 'month'].map((v) => `<button class="btn ${view === v ? 'sc-active' : ''}" data-sc="${v}" aria-pressed="${view === v}">${v[0].toUpperCase() + v.slice(1)}</button>`).join('')}</nav><div><button class="btn" data-sc="refresh" ${loading ? 'disabled' : ''}>${loading ? 'Loading…' : 'Refresh'}</button>${data?.briefUrl ? `<a class="sc-brief" href="${safeUrl(data.briefUrl)}" target="_blank" rel="noopener">Full brief</a>` : ''}</div></div>`;
  }
  function calendar() {
    const first = new Date(month.getFullYear(), month.getMonth(), 1, 12), begin = add(first, -((first.getDay() + 6) % 7));
    const counts = new Map();
    for (const e of data?.events || []) counts.set(e.date, (counts.get(e.date) || 0) + 1);
    return `<aside class="sc-calendar"><div class="sc-month"><button class="btn" data-sc="prev" aria-label="Previous month">‹</button><b>${esc(month.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }))}</b><button class="btn" data-sc="next" aria-label="Next month">›</button></div><div class="sc-grid">${['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((s) => `<span class="sc-weekday">${s}</span>`).join('')}${Array.from({ length: 42 }, (_, i) => {
      const d = add(begin, i), key = dayKey(d), count = counts.get(key) || 0;
      return `<button class="sc-day ${d.getMonth() !== month.getMonth() ? 'sc-muted' : ''} ${key === dayKey(new Date()) ? 'sc-today' : ''} ${key === selected ? 'sc-selected' : ''}" data-date="${key}" aria-pressed="${key === selected}" aria-label="${esc(d.toLocaleDateString(undefined, { dateStyle: 'full' }))}${count ? `, ${count} scheduled` : ''}"><span>${d.getDate()}</span><small>${count || ''}</small></button>`;
    }).join('')}</div><p class="sc-help">Reads your existing reminders. Set or change them through Nova or Discord’s !remind.</p></aside>`;
  }
  function eventRow(e) {
    const late = e.kind === 'reminder' && e.at < Date.now() / 1000 && !e.projected;
    return `<article class="sc-event ${late ? 'sc-overdue' : ''}"><div class="sc-time">${esc(e.time || 'All day')}</div><div><h4>${esc(e.title)}</h4><p>${esc([e.source, e.kind === 'reminder' ? 'Reminder' : '', e.repeat ? `Repeats ${e.repeat}${e.projected ? ' · expected' : ''}` : '', e.place, late ? 'Past due' : ''].filter(Boolean).join(' · '))}</p></div></article>`;
  }
  function agenda() {
    let start = fromKey(selected), days = view === 'today' ? 1 : view === 'week' ? 7 : 0;
    if (view === 'month') { start = new Date(month.getFullYear(), month.getMonth(), 1, 12); days = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate(); }
    const finish = add(start, days), firstKey = dayKey(start), endKey = dayKey(finish);
    const events = data?.events || [];
    const overdue = events.filter((e) => e.kind === 'reminder' && e.date < dayKey(new Date()) && e.at < Date.now() / 1000 && !e.projected);
    let html = overdue.length ? `<section class="sc-group"><h3>Past due · ${overdue.length}</h3>${overdue.map(eventRow).join('')}</section>` : '';
    const shown = events.filter((e) => e.date >= firstKey && e.date < endKey && !overdue.includes(e));
    if (!shown.length) html += `<div class="sc-empty"><h3>${loading ? 'Loading your schedule…' : 'Nothing scheduled'}</h3><p>${loading ? 'Reading the sources used by your brief.' : 'No calendar events or reminders in this view.'}</p></div>`;
    for (let i = 0; i < days; i++) {
      const d = add(start, i), list = shown.filter((e) => e.date === dayKey(d));
      if (!list.length) continue;
      html += `<section class="sc-group"><h3>${dayKey(d) === dayKey(new Date()) ? 'Today · ' : ''}${esc(d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' }))}</h3>${list.map(eventRow).join('')}</section>`;
    }
    return `<main class="sc-agenda"><h3 class="sc-range">${view === 'month' ? esc(month.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })) : esc(start.toLocaleDateString(undefined, { month: 'long', day: 'numeric' })) + (days > 1 ? ` – ${esc(add(finish, -1).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))}` : '')}</h3>${html}</main>`;
  }
  function render() {
    const focused = card.contains(document.activeElement) ? document.activeElement : null;
    const focusAction = focused?.dataset.sc, focusDate = focused?.dataset.date;
    card.innerHTML = header() + `<div role="status" aria-live="polite" class="sc-status">${esc(error || (data ? `Updated ${new Date(data.generated * 1000).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })} · Times are local` : ''))}</div>` + (error && !data ? '<p class="sc-empty">Sign in to NewsMap if needed, then use Refresh to try again.</p>' : `<div class="sc-body">${calendar()}${agenda()}</div>`) + (data?.notes?.length ? `<footer class="sc-notes">${data.notes.map((s) => `<p>${esc(s)}</p>`).join('')}</footer>` : '');
    if (focusAction) card.querySelector(`[data-sc="${focusAction}"]`)?.focus();
    else if (focusDate) card.querySelector(`[data-date="${focusDate}"]`)?.focus();
  }
  async function load() {
    const ticket = ++request;
    loading = true; error = ''; render();
    const first = new Date(month.getFullYear(), month.getMonth(), 1, 12);
    const start = dayKey(add(first, -((first.getDay() + 6) % 7)));
    try {
      const r = await fetch(`/api/schedule?start=${start}`, { cache: 'no-store' });
      const j = await r.json();
      if (!r.ok) throw new Error(r.status === 401 ? 'Sign in to NewsMap to view your schedule.' : j.error || 'Could not load the schedule.');
      if (ticket !== request) return;
      data = j;
    } catch (e) { if (ticket === request) error = e.message; }
    finally { if (ticket === request) { loading = false; render(); } }
  }
  function close() { ++request; clearInterval(timer); modal.classList.add('hidden'); opener?.focus(); }
  function open(e) { opener = e?.currentTarget || btn; modal.classList.remove('hidden'); card.focus(); load(); clearInterval(timer); timer = setInterval(load, 60000); }
  btn.addEventListener('click', open);
  // Also make the schedule accessible from the news map's own toolbar.
  const mapBtn = btn.cloneNode(true); mapBtn.id = 'mapScheduleBtn'; mapBtn.className = 'icon xs';
  document.querySelector('.feed-acts')?.prepend(mapBtn); mapBtn.addEventListener('click', open);
  modal.addEventListener('mousedown', (e) => { if (e.target === modal) close(); });
  card.addEventListener('click', (e) => {
    const date = e.target.closest('[data-date]')?.dataset.date;
    if (date) {
      const oldMonth = month.getMonth(); selected = date; month = fromKey(date); view = 'today';
      if (oldMonth !== month.getMonth()) { data = null; load(); } else render();
      return;
    }
    const act = e.target.closest('[data-sc]')?.dataset.sc;
    if (act === 'close') close();
    else if (act === 'refresh') load();
    else if (act === 'prev' || act === 'next') { month = new Date(month.getFullYear(), month.getMonth() + (act === 'next' ? 1 : -1), 1, 12); selected = dayKey(month); data = null; load(); }
    else if (['today', 'week', 'month'].includes(act)) {
      view = act;
      if (act === 'today' || act === 'week') { const now = new Date(); const changed = month.getMonth() !== now.getMonth() || month.getFullYear() !== now.getFullYear(); month = now; selected = dayKey(now); if (changed) { data = null; load(); return; } }
      render();
    }
  });
  document.addEventListener('nm:auth', (e) => { if (!e.detail?.authed) { data = null; close(); } });
  modal.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); close(); }
    if (e.key === 'Tab') { const controls = [...card.querySelectorAll('button:not(:disabled),a[href]')]; const first = controls[0], last = controls.at(-1); if (e.shiftKey && (document.activeElement === first || document.activeElement === card)) { e.preventDefault(); last?.focus(); } else if (!e.shiftKey && (document.activeElement === last || document.activeElement === card)) { e.preventDefault(); first?.focus(); } }
  });
})();
