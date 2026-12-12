// A view of the same calendar and reminders used by Nova's morning brief.
// The calendar is read-only: nothing on this PC can add an event to it. Reminders kept by Nova can be added and
// removed here when her schedule answer says so (writes.reminders); each change is shown back and confirmed first.
(() => {
  const btn = document.getElementById('scheduleBtn'), modal = document.getElementById('scheduleModal'), card = document.getElementById('scheduleCard');
  if (!btn || !modal || !card) return;
  const { esc, safeUrl } = window.NewsMap; // app.js loads first
  const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const fromKey = (s) => new Date(`${s}T12:00:00`);
  const add = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, 12);
  let selected = dayKey(new Date()), month = fromKey(selected), view = 'week', data = null, loading = false, error = '', request = 0, opener = btn;
  let timer;
  // form: the reminder being written ({ text, date, time, repeat, step: 'edit' | 'confirm', busy, error }).
  // removing: the reminder row asked to be removed ({ id, at, busy, error }). notice: the last change, said once.
  let form = null, removing = null, notice = '';
  const canWrite = () => data?.writes?.reminders === true;
  const whenText = (date, time) => new Date(`${date}T${time}:00`).toLocaleString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  function formHtml() {
    if (!form) return '';
    const err = form.error ? `<p class="sc-err" role="alert">${esc(form.error)}</p>` : '';
    if (form.step === 'confirm') return `<section class="sc-form sc-confirm" aria-label="Confirm the reminder"><h3>Add this reminder?</h3><p><b>${esc(form.text.trim())}</b></p><p>${esc(whenText(form.date, form.time))}${form.repeat ? ` · repeats ${esc(form.repeat)}` : ' · once'}</p><p class="sc-note">Nova will speak up when it comes due. It is a reminder kept by Nova, not an event on your calendar.</p>${err}<div class="sc-acts"><button class="btn sc-go" data-sc="add-yes" ${form.busy ? 'disabled' : ''}>${form.busy ? 'Adding…' : 'Add reminder'}</button><button class="btn" data-sc="add-back" ${form.busy ? 'disabled' : ''}>Back</button></div></section>`;
    return `<form class="sc-form" data-sc-form aria-label="New reminder"><label>Reminder<input name="text" maxlength="300" required autocomplete="off" value="${esc(form.text)}"></label><div class="sc-fields"><label>Day<input name="date" type="date" required value="${esc(form.date)}"></label><label>Time<input name="time" type="time" required value="${esc(form.time)}"></label><label>Repeat<select name="repeat">${[['', 'Once'], ['hourly', 'Hourly'], ['daily', 'Daily'], ['weekly', 'Weekly']].map(([v, t]) => `<option value="${v}" ${form.repeat === v ? 'selected' : ''}>${t}</option>`).join('')}</select></label></div>${err}<div class="sc-acts"><button class="btn sc-go" type="submit">Review</button><button class="btn" type="button" data-sc="add-cancel">Cancel</button></div></form>`;
  }
  function header() {
    return `<header class="sc-head"><div><h2 id="scheduleTitle">My schedule</h2><p>Calendar, Nova &amp; Discord reminders</p></div><button class="btn" data-sc="close" aria-label="Close schedule">Close</button></header>
      <div class="sc-toolbar"><nav aria-label="Schedule view">${['today', 'week', 'month'].map((v) => `<button class="btn ${view === v ? 'sc-active' : ''}" data-sc="${v}" aria-pressed="${view === v}">${v[0].toUpperCase() + v.slice(1)}</button>`).join('')}</nav><div>${canWrite() ? `<button class="btn" data-sc="add" ${form ? 'disabled' : ''}>Add reminder</button>` : ''}<button class="btn" data-sc="refresh" ${loading ? 'disabled' : ''}>${loading ? 'Loading…' : 'Refresh'}</button>${data?.briefUrl ? `<a class="sc-brief" href="${safeUrl(data.briefUrl)}" target="_blank" rel="noopener">Full brief</a>` : ''}</div></div>`;
  }
  function calendar() {
    const first = new Date(month.getFullYear(), month.getMonth(), 1, 12), begin = add(first, -((first.getDay() + 6) % 7));
    const counts = new Map();
    for (const e of data?.events || []) counts.set(e.date, (counts.get(e.date) || 0) + 1);
    return `<aside class="sc-calendar"><div class="sc-month"><button class="btn" data-sc="prev" aria-label="Previous month">‹</button><b>${esc(month.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }))}</b><button class="btn" data-sc="next" aria-label="Next month">›</button></div><div class="sc-grid">${['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((s) => `<span class="sc-weekday">${s}</span>`).join('')}${Array.from({ length: 42 }, (_, i) => {
      const d = add(begin, i), key = dayKey(d), count = counts.get(key) || 0;
      return `<button class="sc-day ${d.getMonth() !== month.getMonth() ? 'sc-muted' : ''} ${key === dayKey(new Date()) ? 'sc-today' : ''} ${key === selected ? 'sc-selected' : ''}" data-date="${key}" aria-pressed="${key === selected}" aria-label="${esc(d.toLocaleDateString(undefined, { dateStyle: 'full' }))}${count ? `, ${count} scheduled` : ''}"><span>${d.getDate()}</span><small>${count || ''}</small></button>`;
    }).join('')}</div><p class="sc-help">${canWrite() ? 'Calendar events are read-only: nothing on this PC can add one to your calendar. Reminders kept by Nova can be added and removed here; Discord’s !remind ones are changed there.' : 'Read-only. Nothing on this PC can add an event to your calendar. Set or change reminders through Nova or Discord’s !remind.'}</p></aside>`;
  }
  function eventRow(e) {
    const late = e.kind === 'reminder' && e.at < Date.now() / 1000 && !e.projected;
    // Only Nova's own reminders have an id she can cancel by; calendar events and Discord's reminders have no button.
    const mine = canWrite() && e.kind === 'reminder' && e.source === 'Nova' && Number.isInteger(e.id);
    const asking = mine && removing && removing.id === e.id && removing.at === e.at;
    const ask = asking ? `<div class="sc-ask" role="group" aria-label="Confirm removal"><span>${e.repeat ? 'Remove this repeating reminder, every time it would come up?' : 'Remove this reminder?'}</span>${removing.error ? `<span class="sc-err" role="alert">${esc(removing.error)}</span>` : ''}<button class="btn sc-danger" data-sc="remove-yes" ${removing.busy ? 'disabled' : ''}>${removing.busy ? 'Removing…' : 'Remove'}</button><button class="btn" data-sc="remove-no" ${removing.busy ? 'disabled' : ''}>Keep</button></div>` : '';
    return `<article class="sc-event ${late ? 'sc-overdue' : ''}"><div class="sc-time">${esc(e.time || 'All day')}</div><div><h4>${esc(e.title)}</h4><p>${esc([e.source, e.kind === 'reminder' ? 'Reminder' : '', e.repeat ? `Repeats ${e.repeat}${e.projected ? ' · expected' : ''}` : '', e.place, late ? 'Past due' : ''].filter(Boolean).join(' · '))}</p>${ask}</div>${mine && !asking ? `<button class="sc-x" data-remove="${e.id}" data-at="${e.at}" aria-label="Remove reminder: ${esc(e.title)}" title="Remove reminder"><svg viewBox="0 0 24 24" aria-hidden="true"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg></button>` : ''}</article>`;
  }
  function agenda() {
    let start = fromKey(selected), days = view === 'today' ? 1 : view === 'week' ? 7 : 0;
    if (view === 'month') { start = new Date(month.getFullYear(), month.getMonth(), 1, 12); days = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate(); }
    const finish = add(start, days), firstKey = dayKey(start), endKey = dayKey(finish);
    const events = data?.events || [];
    const overdue = events.filter((e) => e.kind === 'reminder' && e.date < dayKey(new Date()) && e.at < Date.now() / 1000 && !e.projected);
    let html = formHtml() + (overdue.length ? `<section class="sc-group"><h3>Past due · ${overdue.length}</h3>${overdue.map(eventRow).join('')}</section>` : '');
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
    const focusAction = focused?.dataset.sc, focusDate = focused?.dataset.date, focusField = focused?.form?.dataset.scForm !== undefined ? focused.name : '';
    const caret = focusField === 'text' ? [focused.selectionStart, focused.selectionEnd] : null;
    card.innerHTML = header() + `<div role="status" aria-live="polite" class="sc-status">${esc(error || notice || (data ? `Updated ${new Date(data.generated * 1000).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })} · Times are local` : ''))}</div>` + (error && !data ? '<p class="sc-empty">Sign in to NewsMap if needed, then use Refresh to try again.</p>' : `<div class="sc-body">${calendar()}${agenda()}</div>`) + (data?.notes?.length ? `<footer class="sc-notes">${data.notes.map((s) => `<p>${esc(s)}</p>`).join('')}</footer>` : '');
    if (focusField) { const f = card.querySelector(`[data-sc-form] [name="${focusField}"]`); f?.focus(); if (f && caret) f.setSelectionRange(...caret); }
    else if (focusAction) card.querySelector(`[data-sc="${focusAction}"]`)?.focus();
    else if (focusDate) card.querySelector(`[data-date="${focusDate}"]`)?.focus();
    // The focused control may be gone after the redraw (a confirmed change removes its buttons): keep focus in the
    // dialog, or Escape and Tab stop reaching it.
    if (focused && !card.contains(document.activeElement)) card.focus();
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
  // A change the owner has just confirmed. The server refuses any write without `confirmed`.
  async function write(method, url, body) {
    try {
      const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, confirmed: true }) });
      if (r.ok) return '';
      const j = await r.json().catch(() => ({}));
      return r.status === 401 ? 'Sign in to NewsMap to change reminders.' : j.error || 'That did not work. Nothing was changed.';
    } catch { return 'Could not reach the server. Nothing was changed.'; }
  }
  async function addConfirmed() {
    if (!form || form.busy) return;
    form.busy = true; form.error = ''; render();
    const sent = form, failed = await write('POST', '/api/schedule/reminders', { text: form.text.trim(), date: form.date, time: form.time, repeat: form.repeat });
    if (form !== sent) return; // closed meanwhile
    if (failed) { form.busy = false; form.error = failed; return render(); }
    notice = `Reminder added for ${whenText(form.date, form.time)}.`; form = null; load();
  }
  async function removeConfirmed() {
    if (!removing || removing.busy) return;
    removing.busy = true; removing.error = ''; render();
    const sent = removing, failed = await write('DELETE', `/api/schedule/reminders/${removing.id}`, {});
    if (removing !== sent) return;
    if (failed) { removing.busy = false; removing.error = failed; return render(); }
    notice = 'Reminder removed.'; removing = null; load();
  }
  function close() { ++request; clearInterval(timer); form = null; removing = null; notice = ''; modal.classList.add('hidden'); opener?.focus(); }
  function open(e) { if (!window.NewsMap.authed()) return; opener = e?.currentTarget || btn; modal.classList.remove('hidden'); card.focus(); load(); clearInterval(timer); timer = setInterval(() => { if (!document.hidden && !form && !removing) { notice = ''; load(); } }, 60000); } // one timer: cleared before it is set, and on close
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
    const drop = e.target.closest('[data-remove]');
    if (drop) { removing = { id: Number(drop.dataset.remove), at: Number(drop.dataset.at), busy: false, error: '' }; form = null; notice = ''; render(); card.querySelector('[data-sc="remove-no"]')?.focus(); return; }
    const act = e.target.closest('[data-sc]')?.dataset.sc;
    if (act === 'close') close();
    else if (act === 'add') {
      const now = new Date(), today = dayKey(now), soon = new Date(now.getTime() + 3600_000);
      // The selected day at 09:00, or for today the next full hour.
      form = { text: '', date: selected < today ? today : selected, time: selected > today ? '09:00' : dayKey(soon) === today ? `${String(soon.getHours()).padStart(2, '0')}:00` : '23:59', repeat: '', step: 'edit', busy: false, error: '' };
      removing = null; notice = ''; render(); card.querySelector('[data-sc-form] [name="text"]')?.focus();
    }
    else if (act === 'add-cancel') { form = null; render(); card.querySelector('[data-sc="add"]')?.focus(); }
    else if (act === 'add-back') { form.step = 'edit'; form.error = ''; render(); card.querySelector('[data-sc-form] [name="text"]')?.focus(); }
    else if (act === 'add-yes') addConfirmed();
    else if (act === 'remove-yes') removeConfirmed();
    else if (act === 'remove-no') { removing = null; render(); }
    else if (act === 'refresh') load();
    else if (act === 'prev' || act === 'next') { month = new Date(month.getFullYear(), month.getMonth() + (act === 'next' ? 1 : -1), 1, 12); selected = dayKey(month); data = null; load(); }
    else if (['today', 'week', 'month'].includes(act)) {
      view = act;
      if (act === 'today' || act === 'week') { const now = new Date(); const changed = month.getMonth() !== now.getMonth() || month.getFullYear() !== now.getFullYear(); month = now; selected = dayKey(now); if (changed) { data = null; load(); return; } }
      render();
    }
  });
  // What is typed is kept in `form`, so a redraw puts it back.
  card.addEventListener('input', (e) => { if (form && e.target.form?.dataset.scForm !== undefined && e.target.name in form) form[e.target.name] = e.target.value; });
  card.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!form) return;
    form.error = !form.text.trim() ? 'Say what to be reminded of.' : !form.date || !form.time ? 'Choose a day and a time.' : new Date(`${form.date}T${form.time}:00`) <= new Date() ? 'That time has already passed.' : '';
    if (!form.error) form.step = 'confirm';
    render();
    card.querySelector(form.error ? '[data-sc-form] [name="text"]' : '[data-sc="add-back"]')?.focus(); // never lands on the confirming button
  });
  // Only an open schedule is closed: close() hands focus back to its button, which pulled it out of the search box.
  document.addEventListener('nm:auth', (e) => { if (!e.detail?.authed) { data = null; if (!modal.classList.contains('hidden')) close(); } });
  modal.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); if (form || removing) { form = null; removing = null; render(); card.focus(); } else close(); }
    if (e.key === 'Tab') { const controls = [...card.querySelectorAll('button:not(:disabled),a[href],input,select')]; const first = controls[0], last = controls.at(-1); if (e.shiftKey && (document.activeElement === first || document.activeElement === card)) { e.preventDefault(); last?.focus(); } else if (!e.shiftKey && (document.activeElement === last || document.activeElement === card)) { e.preventDefault(); first?.focus(); } }
  });
})();
