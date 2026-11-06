/* Admin page: pipeline, models, traffic, elections, happenings and sources. Everything comes from login-protected endpoints. */
(() => {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ago = (iso) => { const d = (Date.now() - Date.parse(iso)) / 1000; if (d < 60) return 'just now'; if (d < 3600) return `${Math.floor(d / 60)}m ago`; if (d < 86400) return `${Math.floor(d / 3600)}h ago`; return `${Math.floor(d / 86400)}d ago`; };
  const fmt = (n) => { n = Number(n || 0); return n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n); };

  let status = null, sources = null, srcQuery = '', srcFilter = 'all', timers = [], auth = null;
  const body = $('#adminBody'), loginBox = $('#login');

  // ---- Auth ----
  const OAUTH_ICON = {
    google: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M21.6 12.2c0-.7-.1-1.4-.2-2H12v3.9h5.4a4.6 4.6 0 0 1-2 3v2.5h3.2c1.9-1.7 3-4.3 3-7.4z"/><path fill="#34A853" d="M12 22c2.7 0 5-.9 6.6-2.4l-3.2-2.5c-.9.6-2 1-3.4 1-2.6 0-4.8-1.8-5.6-4.1H3.1v2.6A10 10 0 0 0 12 22z"/><path fill="#FBBC05" d="M6.4 14a6 6 0 0 1 0-3.9V7.5H3.1a10 10 0 0 0 0 9z"/><path fill="#EA4335" d="M12 6c1.5 0 2.8.5 3.8 1.5l2.9-2.9A10 10 0 0 0 3.1 7.5L6.4 10C7.2 7.8 9.4 6 12 6z"/></svg>',
    github: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 1.8a10.2 10.2 0 0 0-3.2 19.9c.5.1.7-.2.7-.5v-1.9c-2.8.6-3.4-1.2-3.4-1.2-.5-1.2-1.1-1.5-1.1-1.5-.9-.6.1-.6.1-.6 1 .1 1.6 1 1.6 1 .9 1.6 2.4 1.1 3 .9.1-.7.4-1.1.6-1.4-2.3-.3-4.7-1.1-4.7-5a4 4 0 0 1 1-2.8c-.1-.2-.5-1.3.1-2.7 0 0 .9-.3 2.8 1a9.7 9.7 0 0 1 5.2 0c1.9-1.3 2.8-1 2.8-1 .6 1.4.2 2.5.1 2.7a4 4 0 0 1 1 2.8c0 3.9-2.4 4.7-4.7 5 .4.3.7.9.7 1.9v2.8c0 .3.2.6.7.5A10.2 10.2 0 0 0 12 1.8z"/></svg>',
  };
  async function me() { try { return await (await fetch('/api/me')).json(); } catch { return { enabled: false, authed: false, providers: [], password: false }; } }
  function showLogin(note) {
    loginBox.classList.remove('hidden'); body.innerHTML = ''; $('#logout').classList.add('hidden'); $('#adminUser').classList.add('hidden');
    const err = $('#loginErr'); if (note) { err.textContent = note; err.classList.remove('hidden'); } else err.classList.add('hidden');
    const prov = auth?.providers || [];
    $('#loginOauth').innerHTML = prov.map((p) => `<a class="btn oauth ${p}" href="/auth/${p}?next=${encodeURIComponent('/admin')}">${OAUTH_ICON[p] || ''}<span>Continue with ${p === 'google' ? 'Google' : 'GitHub'}</span></a>`).join('');
    $('#loginForm').classList.toggle('hidden', !auth?.password);
    $('#loginOr').classList.toggle('hidden', !(prov.length && auth?.password));
    $('#loginIntro').innerHTML = auth?.enabled ? 'Pipeline, models, traffic, elections, happenings and sources.' : 'Nothing is configured yet. Set <code>ADMIN_PASSWORD</code> (or <code>ADMIN_PASSWORD_HASH</code>), or an OAuth client plus <code>ADMIN_USERS</code>, in <code>.env</code> and restart.';
    if (auth?.password) $('#loginPw').focus();
  }
  $('#loginForm').onsubmit = async (e) => {
    e.preventDefault();
    const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: $('#loginPw').value }) });
    if (r.ok) { $('#loginPw').value = ''; auth = await me(); start(); } else { const j = await r.json().catch(() => ({})); showLogin(j.error || 'Login failed'); }
  };
  $('#logout').onclick = async () => { await fetch('/api/logout', { method: 'POST' }); stop(); auth = await me(); showLogin(); };

  // ---- Data ----
  async function get(url) { const r = await fetch(url); if (r.status === 401) { stop(); showLogin('Session expired, sign in again.'); throw new Error('401'); } if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); }
  async function loadStatus() { try { status = await get('/api/status'); render(); } catch { /* shown by showLogin or kept */ } }
  async function loadSources() { if (document.activeElement?.id === 'srcQ') return; try { sources = await get('/api/sources'); render(); } catch { /* ditto */ } }
  function start() {
    loginBox.classList.add('hidden'); $('#logout').classList.remove('hidden'); stop(); loadStatus(); loadSources();
    const u = $('#adminUser'); if (auth?.user) { u.textContent = `${auth.user.name} · ${auth.user.via}`; u.classList.remove('hidden'); }
    timers = [setInterval(loadStatus, 5000), setInterval(loadSources, 30_000)];
  }
  function stop() { timers.forEach(clearInterval); timers = []; }

  // ---- Render ----
  const kv = (pairs) => `<div class="kv">${pairs.map(([k, v, sub]) => `<div><div class="k">${k}</div><div class="v">${v}${sub ? `<small>${sub}</small>` : ''}</div></div>`).join('')}</div>`;
  const short = (m) => String(m || '').replace('claude-', '').replace(/-5-5$/, ' 5.5');
  const st = (cls, text, title) => `<span class="st ${cls}"${title ? ` title="${esc(title)}"` : ''}>${esc(text)}</span>`;
  const feedRow = (label, source, f, extra = '') => `<div class="r"><span class="pill">${label}</span><span class="n">${esc(source)}</span><span class="d">${f.lastError ? st('bad', f.lastError.slice(0, 48), f.lastError) : f.lastOk ? st('ok', `${extra}${ago(f.lastOk)}`) : st('dim', 'pending')}</span></div>`;
  function trafficCard(tr) {
    if (!tr) return '';
    const row = (k, label) => {
      const f = tr[k];
      const s = !tr.enabled ? st('dim', 'off') : !f.enabled ? st('dim', 'no key') : f.lastError ? st('bad', f.lastError.slice(0, 48), f.lastError) : f.lastOk ? st('ok', `${fmt(f.count)} tracked · ${ago(f.lastOk)}`) : st('dim', 'pending');
      return `<div class="r"><span class="pill">${label}</span><span class="n">${esc(f.source)}</span><span class="d">${s}</span></div>`;
    };
    const note = !tr.enabled ? 'Disabled with <code>TRAFFIC=false</code>.' : (tr.air.auth ? `OpenSky account: a global snapshot every ${tr.air.intervalSec} s.` : 'Anonymous OpenSky: one global snapshot every 15 min. A free OpenSky account (<code>OPENSKY_CLIENT_ID</code> / <code>OPENSKY_CLIENT_SECRET</code>) allows one every 90 s.') + (tr.sea.enabled ? '' : ' Ships need a free <code>AISSTREAM_API_KEY</code>.');
    return `<div class="card"><h4>Traffic<span class="r">${tr.enabled ? 'live overlays' : 'off'}</span></h4><div class="row-list">${row('air', 'Flights')}${row('mil', 'Military')}${row('sea', 'Ships')}</div><div class="sys-note">${note}</div></div>`;
  }
  function happeningsCard(h, v) {
    if (!h) return '';
    const off = (label, source, why) => `<div class="r"><span class="pill">${label}</span><span class="n">${esc(source)}</span><span class="d">${st('dim', why)}</span></div>`;
    const tm = h.tm.enabled ? feedRow('Tickets', h.tm.source, h.tm, `${fmt(h.tm.count)} events · ${h.tm.calls} calls · `) : off('Tickets', h.tm.source, 'no key');
    const ra = h.ra ? (h.ra.enabled ? feedRow('Clubs', h.ra.source, h.ra, `${fmt(h.ra.count)} in ${h.ra.cities} areas · `) : off('Clubs', h.ra.source, 'off')) : '';
    const wd = feedRow('Festivals', h.wd.source, h.wd, `${fmt(h.wd.count)} · `);
    const vn = v ? (v.enabled ? `<div class="r"><span class="pill">Venues</span><span class="n">${esc(v.source)}</span><span class="d">${v.lastError && !v.lastOk ? st('bad', v.lastError.slice(0, 48), v.lastError) : v.cells ? st('ok', `${fmt(v.venues)} cached in ${v.cells} cells${v.inflight ? ` · ${v.inflight} loading` : ''}`) : st('dim', 'fetched on demand')}</span></div>` : off('Venues', v.source, 'off')) : '';
    const note = !h.enabled ? 'Disabled with <code>HAPPENINGS=false</code>.' : (h.tm.enabled ? `Ticketmaster: ${h.tm.markets} markets, refreshed every ${h.refreshHours} h (under the free 5,000 calls/day).` : 'Add a free <code>TICKETMASTER_API_KEY</code> (developer.ticketmaster.com) for concerts, sports, theatre and nightlife by venue.')
      + (h.ra?.enabled ? ` Resident Advisor is not an official API (it is the site's own GraphQL endpoint), so expect it to break now and then; cities in <code>RA_CITIES</code>.${h.ra.unresolved?.length ? ` Unknown to RA: ${esc(h.ra.unresolved.join(', '))}.` : ''}` : '')
      + ' Festivals and fairs come from Wikidata. "Bars & clubs" on the map = club nights plus anything listed at a venue named like a bar, pub or club.';
    return `<div class="card"><h4>Happenings<span class="r">${h.enabled ? `${fmt(h.count)} on now` : 'off'}</span></h4><div class="row-list">${tm}${ra}${wd}${vn}</div><div class="sys-note">${note}</div></div>`;
  }
  // Token ledger (data/usage.json): what each stage spent today and over the last week, at list prices.
  const usd = (v) => v == null ? '—' : v < 0.01 && v > 0 ? '<$0.01' : `$${v.toFixed(2)}`;
  const STAGE = { screen: 'Screen', desk: 'Desk · trusted', 'desk-wide': 'Desk · wide net', merge: 'Merge check', translate: 'Translate', locate: 'Locate', ask: 'Ask' };
  function usageCard(u) {
    if (!u) return '';
    const period = (label, r) => {
      const rows = r.rows.map((x) => `<tr><td>${STAGE[x.stage] || esc(x.stage)}<small>${esc(short(x.model))}</small></td><td>${fmt(x.calls)}</td><td>${fmt(x.items)}</td><td>${fmt(x.in + x.read + x.write)}<small>${x.read ? `${Math.round(100 * x.read / (x.in + x.read + x.write))}% cached` : ''}</small></td><td>${fmt(x.out)}</td><td>${x.items ? fmt(Math.round((x.in + x.read + x.write + x.out) / x.items)) : '—'}</td><td class="c">${usd(x.cost)}</td></tr>`).join('');
      const t = r.total;
      return `<div class="usage-period"><div class="usage-h">${label}<b>${t.priced ? usd(t.cost) : `${fmt(t.in + t.read + t.out)} tokens`}</b></div>
        ${rows ? `<table class="usage"><thead><tr><th>stage</th><th>calls</th><th>items</th><th>in</th><th>out</th><th>tok/item</th><th class="c">est.</th></tr></thead><tbody>${rows}</tbody></table>` : '<div class="sys-note">No calls.</div>'}</div>`;
    };
    const days = u.perDay.slice(-7);
    const max = Math.max(1e-9, ...days.map((d) => d.cost ?? d.tokens / 1e6));
    const bars = days.map((d) => { const v = d.cost ?? d.tokens / 1e6; return `<div title="${d.day}: ${d.cost == null ? `${fmt(d.tokens)} tokens` : usd(d.cost)}"><i style="height:${Math.max(2, Math.round(38 * v / max))}px"></i><span>${d.day.slice(5)}</span></div>`; }).join('');
    const proj = u.projectedMonthly == null ? '' : ` · about <b>${usd(u.projectedMonthly)}/month</b> at the ${u.daysCovered}-day average`;
    return `<div class="card wide"><h4>Token usage<span class="r">last hour ${u.lastHour.total.priced ? usd(u.lastHour.total.cost) : `${fmt(u.lastHour.total.in + u.lastHour.total.read + u.lastHour.total.out)} tokens`}</span></h4>
      <div class="usage-grid">${period('Today', u.today)}${period('Yesterday', u.yesterday)}</div>
      ${period(`Last ${u.daysCovered} day${u.daysCovered === 1 ? '' : 's'}`, u.week)}
      <div class="usage-days">${bars}</div>
      <div class="sys-note">Estimates at list prices per model (input, output, cache read, cache write); "in" counts cached tokens, which cost a tenth. Booked per call in <code>data/usage.json</code>, so it survives restarts${proj}.</div></div>`;
  }
  const STATE = { ok: ['ok', 'ok'], quiet: ['dim', 'quiet'], hiccup: ['warn', 'retrying'], failing: ['bad', 'failing'], dead: ['bad', 'dead'], pending: ['dim', 'pending'] };
  function render() {
    const s = status; if (!s) { body.innerHTML = '<div class="empty">Loading…</div>'; return; }
    $('#adminSub').textContent = `${s.events} events · ${s.clients} viewer${s.clients === 1 ? '' : 's'} · updated ${ago(s.now)}`;
    const stt = s.stats, pm = stt.perModel || {};
    const mode = s.triage.mode === 'claude' ? '<span class="pill ok">Claude</span>' : s.triage.mode === 'backoff' ? '<span class="pill warn">paused</span>' : '<span class="pill bad">keyword mode</span>';
    const seen = new Set();
    const models = [['Screen', s.stage1Model], ['Desk · trusted', s.model], ['Desk · wide net', s.deskModelWide]].map(([role, m]) => { const v = pm[m]; const dup = seen.has(m); seen.add(m); return `<div class="r"><span class="pill">${role}</span><span class="n">${esc(short(m))}</span><span class="d">${dup ? 'shares the row above' : v ? `${v.calls} calls · ${v.items} items · ${fmt(v.inputTokens + v.cacheRead)} in / ${fmt(v.outputTokens)} out` : 'no calls yet'}</span></div>`; }).join('')
      + `<div class="r"><span class="pill">Ask</span><span class="n">${esc(short(s.askModel))}</span><span class="d">${stt.askCalls || 0} question${stt.askCalls === 1 ? '' : 's'} this session</span></div>`;
    const src = sources || [];
    const sum = s.sources || {};
    const byTier = [1, 2, 3, 4].map((t) => src.filter((x) => x.tier === t).length);
    const q = srcQuery.toLowerCase();
    const matchF = (x) => srcFilter === 'all' || (srcFilter === 'problems' ? x.state === 'failing' || x.state === 'dead' : srcFilter === 'hiccup' ? x.state === 'hiccup' : srcFilter === 'dead' ? x.state === 'dead' : srcFilter === 'quiet' ? x.state === 'quiet' : srcFilter === 'disabled' ? !x.enabled : srcFilter === 'official' ? x.id.startsWith('off:') : srcFilter === 'regional' ? x.id.startsWith('rg:') : srcFilter === 'telegram' ? x.type === 'telegram' : String(x.tier) === srcFilter);
    const shown = src.filter((x) => matchF(x) && (!q || `${x.name} ${x.id} ${x.country || ''}`.toLowerCase().includes(q))).sort((a, b) => a.tier - b.tier || a.name.localeCompare(b.name)).slice(0, 400);
    const srow = (x) => {
      const h = x.health || {}, [cls, word] = STATE[x.state] || STATE.pending;
      const yieldTxt = h.items >= 20 ? ` · ${h.shown || 0}/${h.items} shown` : '';
      const detail = x.state === 'ok' ? `${h.lastFresh ?? 0} new · ${h.lastCount} items${yieldTxt}` : x.state === 'quiet' ? `quiet · 0/${h.items} shown` : x.state === 'pending' ? 'pending' : `${word}${h.streak > 1 ? ` ×${h.streak}` : ''}${h.error ? ` · ${h.error.slice(0, 40)}` : ''}`;
      const retry = x.state !== 'ok' && x.state !== 'pending' ? `<button class="link rt" data-retry="${esc(x.id)}" title="Poll now">retry</button>` : '';
      return `<div class="srow"><input type="checkbox" data-id="${esc(x.id)}" ${x.enabled ? 'checked' : ''}/><span class="t">T${x.tier}</span><span class="nm" title="${esc(x.url)}${h.error ? `\n${esc(h.error)}` : ''}">${esc(x.name)}</span>${retry}${st(cls, detail, h.error || '')}</div>`;
    };
    const el = s.elections;
    body.innerHTML = `
      <div class="card"><h4>Pipeline ${mode}<span class="r">last triage ${stt.lastTriageAt ? ago(stt.lastTriageAt) : 'never'}</span></h4>
        ${kv([['Ingested', fmt(stt.ingested)], ['Noise', fmt(stt.noise || 0), 'siren chatter'], ['Repeats', fmt(stt.repeats || 0), 'same title'], ['Pre-filtered', fmt(stt.prefiltered || 0)], ['Capped', fmt(stt.capped || 0)], ['Screened', fmt(stt.screened || 0)], ['Attached', fmt(stt.attached || 0)], ['Shortlisted', fmt(stt.shortlisted || 0)], ['Junk', fmt(stt.junk || 0), 'desk guard'], ['Merged', fmt(stt.merged || 0)], ['Located', fmt(stt.located || 0)], ['Shown', fmt(stt.shown)]])}
        <div class="sys-note">Queues: ${s.mainQueue} curated · ${s.wideQueue} wide net · ${s.candidates} shortlist. Min score ${s.minScore}.${s.triage.reason ? ` ${esc(s.triage.reason)}.` : ''}</div>
        ${stt.lastError ? `<div class="err-line">${esc(stt.lastError)}</div>` : ''}
      </div>
      <div class="card"><h4>Models<span class="r">${stt.apiCalls} calls · ${stt.apiErrors} errors</span></h4><div class="row-list">${models}</div>
        <div class="sys-note">Configured in <code>.env</code>; restart to apply.</div></div>
      ${usageCard(s.usage)}
      ${trafficCard(s.traffic)}
      ${happeningsCard(s.happenings)}
      ${el ? `<div class="card"><h4>Elections<span class="r">${el.enabled ? `${el.count} in window` : 'off'}</span></h4><div class="row-list"><div class="r"><span class="pill">Calendar</span><span class="n">${esc(el.source)}</span><span class="d">${el.lastError ? st('bad', el.lastError.slice(0, 48), el.lastError) : el.lastOk ? st('ok', `updated ${ago(el.lastOk)}`) : st('dim', 'pending')}</span></div></div><div class="sys-note">14 days back to 60 days ahead, refreshed every few hours. Status comes from the dates; headlines on the map supply the live picture.</div></div>` : ''}
      <div class="card wide"><h4>Sources<span class="r">${sum.enabled}/${sum.total} enabled · ${sum.ok || 0} ok · ${sum.hiccup || 0} retrying · ${(sum.failing || 0) + (sum.dead || 0)} failing</span></h4>
        ${kv([['Tier 1', byTier[0], 'breaking'], ['Tier 2', byTier[1], 'majors'], ['Tier 3', byTier[2], 'wide'], ['Tier 4', byTier[3], 'discovered'], ['Official', src.filter((x) => x.id.startsWith('off:')).length], ['Telegram', src.filter((x) => x.type === 'telegram').length]])}
        <div class="src-tools" style="margin-top:12px"><input id="srcQ" placeholder="Filter sources" value="${esc(srcQuery)}"/><select id="srcF"><option value="all">all</option><option value="problems">failing (${(sum.failing || 0) + (sum.dead || 0)})</option><option value="hiccup">retrying (${sum.hiccup || 0})</option><option value="dead">dead (${sum.dead || 0})</option><option value="quiet">quiet (${sum.quiet || 0})</option><option value="disabled">disabled</option><option value="official">official</option><option value="regional">regional</option><option value="telegram">telegram</option><option value="1">tier 1</option><option value="2">tier 2</option><option value="3">tier 3</option><option value="4">tier 4</option></select></div>
        <div id="srcList" class="src-list">${src.length ? shown.map(srow).join('') + (shown.length === 400 ? '<div class="sys-note">Showing first 400; narrow the filter.</div>' : '') : '<div class="sys-note">Loading sources…</div>'}</div>
        <div class="sys-note">A failed fetch is retried once a moment later, then backed off. <b>retrying</b> = one miss after working fine; <b>failing</b> = two or more in a row; <b>dead</b> = never worked, parked and re-checked once a day; <b>quiet</b> = a wide-net feed whose last 300+ items never reached the map, polled every few hours and ranked lower until one does. Retry polls a source right now.</div>
      </div>`;
    const sq = $('#srcQ'), sf = $('#srcF'); sf.value = srcFilter;
    sq.oninput = () => { srcQuery = sq.value; const pos = sq.selectionStart; render(); const n = $('#srcQ'); n.focus(); n.setSelectionRange(pos, pos); };
    sf.onchange = () => { srcFilter = sf.value; render(); };
    $('#srcList').querySelectorAll('input[type=checkbox]').forEach((cb) => cb.onchange = () => { const x = src.find((y) => y.id === cb.dataset.id); if (x) x.enabled = cb.checked; fetch(`/api/sources/${encodeURIComponent(cb.dataset.id)}/enabled`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: cb.checked }) }); });
    $('#srcList').querySelectorAll('[data-retry]').forEach((b) => b.onclick = async () => { b.textContent = '…'; await fetch(`/api/sources/${encodeURIComponent(b.dataset.retry)}/retry`, { method: 'POST' }); setTimeout(loadSources, 6000); });
  }

  me().then((m) => { auth = m; if (!m.enabled || !m.authed) showLogin(); else start(); });
})();
