/* Admin page: pipeline, models, traffic, elections, happenings and sources. Everything comes from login-protected endpoints. */
(() => {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ago = (iso) => { const d = (Date.now() - Date.parse(iso)) / 1000; if (d < 60) return 'just now'; if (d < 3600) return `${Math.floor(d / 60)}m ago`; if (d < 86400) return `${Math.floor(d / 3600)}h ago`; return `${Math.floor(d / 86400)}d ago`; };
  const fmt = (n) => { n = Number(n || 0); return n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n); };

  let status = null, sources = null, srcQuery = '', srcFilter = 'all', timers = [], auth = null, srcDirty = true;
  const body = $('#adminBody'), loginBox = $('#login');
  const views = {
    overview: ['Overview', 'Monitor the news pipeline and connected services.'],
    models: ['AI models', 'Model assignments and processing activity.'],
    integrations: ['Integrations', 'Connection health across your data services.'],
    usage: ['Usage & costs', 'Token consumption and estimated API spend.'],
    sources: ['Sources', 'Manage feeds, review health and retry failed requests.'],
    security: ['Security', 'Administrator access and sign-in protection.'],
  };
  let activeView = Object.hasOwn(views, location.hash.slice(1)) ? location.hash.slice(1) : 'overview';
  function applyView() {
    $('#pageTitle').textContent = views[activeView][0]; $('#pageDescription').textContent = views[activeView][1];
    for (const b of $('#adminNav').querySelectorAll('button')) { b.classList.toggle('active', b.dataset.view === activeView); if (b.dataset.view === activeView) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); }
    $('#adminMetrics').classList.toggle('hidden', activeView !== 'overview');
    $('#securityOverview').classList.toggle('hidden', activeView !== 'security');
    if ($('#hugeCard')) $('#hugeCard').classList.toggle('hidden', activeView !== 'overview');
    if ($('#mergeCard')) $('#mergeCard').classList.toggle('hidden', activeView !== 'overview');
    if ($('#srcCard')) $('#srcCard').classList.toggle('hidden', activeView !== 'sources');
    const cards = $('#cards');
    if (cards) cards.dataset.view = activeView;
    if (cards) for (const card of cards.children) {
      const title = card.querySelector('h4')?.firstChild?.textContent.trim();
      const kind = title?.startsWith('Pipeline') ? 'overview' : title === 'Models' ? 'models' : title === 'Token usage' ? 'usage' : 'integrations';
      card.classList.toggle('hidden', kind !== activeView && !(activeView === 'overview' && kind === 'integrations'));
    }
  }
  $('#adminNav').onclick = (e) => { const b = e.target.closest('[data-view]'); if (b) { activeView = b.dataset.view; history.replaceState(null, '', `#${activeView}`); applyView(); loadMerges(); loadHuge(); } };
  // ---- Auth ----
  // NewsMap has no sign-in of its own: the owner is this PC (localhost, the desktop app) or a spherein.space gateway
  // session. Signing in and out happen at the gateway.
  async function me() { try { return await (await fetch('/api/me')).json(); } catch { return { authed: false }; } }
  function showLogin(note) {
    $('#adminWorkspace').classList.add('hidden');
    loginBox.classList.remove('hidden'); body.innerHTML = ''; $('#logout').classList.add('hidden'); $('#adminUser').classList.add('hidden');
    const err = $('#loginErr'); if (note) { err.textContent = note; err.classList.remove('hidden'); } else err.classList.add('hidden');
    $('#loginOauth').innerHTML = auth?.sphere ? '<a class="btn oauth sphere" href="/.sphere/login"><span>Sign in with spherein.space</span></a>' : '';
    $('#loginIntro').textContent = auth?.sphere ? 'NewsMap admin' : 'Sign in through spherein.space, or open this page on the PC that runs NewsMap (localhost).';
  }

  // ---- Data ----
  async function get(url) { const r = await fetch(url); if (r.status === 401) { stop(); showLogin('Session expired, sign in again.'); throw new Error('401'); } if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); }
  async function loadStatus() {
    const indicator = $('.live-label');
    try { status = await get('/api/status'); render(); indicator.innerHTML = '<i class="status-dot"></i> LIVE'; indicator.title = 'Receiving updates'; }
    catch { indicator.textContent = 'UPDATES PAUSED'; indicator.title = 'Could not reach the server. Retrying automatically.'; }
  }
  async function loadSources() { if (document.activeElement?.id === 'srcQ') return; try { sources = await get('/api/sources'); srcDirty = true; render(); } catch { /* ditto */ } }
  // Huge news (server/huge.js): the two switches, a test of each way, and what was sent.
  let hugeNote = '', hugeBusy = false;
  async function loadHuge(given) {
    const card = $('#hugeCard');
    if (!card || activeView !== 'overview' || (hugeBusy && !given)) return;
    let h = given; if (!h) { try { h = await get('/api/admin/huge'); } catch { return; } }
    if (!h.enabled) { card.innerHTML = ''; return; }
    const sw = (key, on, text) => `<label class="sw" title="${text}"><input type="checkbox" data-huge="${key}" ${on ? 'checked' : ''}/><i></i></label>`;
    const test = (what, text, off) => `<button class="btn sm" type="button" data-huge-test="${what}" ${off || hugeBusy ? 'disabled' : ''}>${text}</button>`;
    const call = (c) => (!c ? '' : c.placed ? ' · Nova asked to ring' : ` · no call: ${esc(c.why || 'not placed')}`);
    card.innerHTML = `<div class="card wide"><h4>Huge news</h4><div class="row-list">
      <div class="r">${sw('messages', h.on.messages, 'Discord message from Nova')}<span class="n">Discord message</span><span class="d">${test('message', 'Send a test')}</span></div>
      <div class="r">${sw('calls', h.on.calls, 'Nova rings you on Discord for the very biggest')}<span class="n">Discord call${h.ring.ready ? '' : ` <span class="dim">${esc(h.ring.why)}</span>`}</span><span class="d">${test('call', 'Ring me now', !h.ring.ready)}</span></div>
      ${h.alerts.map((a) => `<div class="r"><span class="pill">${ago(new Date(a.at).toISOString())}</span><span class="n">${a.eventId ? `<a href="/e/${encodeURIComponent(a.eventId)}">${esc(a.about)}</a>` : esc(a.about)}</span><span class="d">${a.after} min after the first report${a.told ? '' : ' · no message sent'}${call(a.call)}${a.corrected ? ' · taken back' : ''}</span></div>`).join('')}</div>
      ${hugeNote ? `<div class="err-line">${esc(hugeNote)}</div>` : ''}</div>`;
    const send = async (url, payload) => { const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || 'That did not work.'); return j; };
    card.querySelectorAll('[data-huge]').forEach((cb) => cb.onchange = async () => {
      try { hugeNote = ''; loadHuge(await send('/api/admin/huge', { [cb.dataset.huge]: cb.checked })); } catch (e) { hugeNote = e.message; loadHuge(); }
    });
    card.querySelectorAll('[data-huge-test]').forEach((b) => b.onclick = async () => {
      hugeBusy = true; hugeNote = ''; card.querySelectorAll('[data-huge-test]').forEach((x) => { x.disabled = true; }); b.textContent = b.dataset.hugeTest === 'call' ? 'Ringing…' : 'Sending…';
      try { await send('/api/admin/huge/test', { what: b.dataset.hugeTest }); hugeNote = b.dataset.hugeTest === 'call' ? 'Nova has it and should ring now' : 'Sent'; } catch (e) { hugeNote = e.message; }
      hugeBusy = false; loadHuge();
    });
  }
  // The last merges, each with an Undo button (the event that went comes back; the two are not joined again).
  async function loadMerges() {
    const card = $('#mergeCard');
    if (!card || activeView !== 'overview' || card.contains(document.activeElement)) return;
    let list; try { list = (await get('/api/admin/merges')).merges; } catch { return; }
    card.innerHTML = `<div class="card wide"><h4>Merged events<span class="r">last ${list.length}, kept 14 days</span></h4><div class="row-list src-list">${list.map((m) => `<div class="r"><span class="pill">${m.by === 'model' ? 'model' : 'same headline'}</span><span class="n" title="${esc(m.headline)} -> ${esc(m.into)}">${esc(m.headline)} <span class="dim">into</span> ${esc(m.into)}</span><span class="d">${ago(m.at)} <button class="link rt" type="button" data-undo="${esc(m.id)}">undo</button></span></div>`).join('') || '<div class="sys-note">None yet.</div>'}</div></div>`;
    card.querySelectorAll('[data-undo]').forEach((b) => b.onclick = async () => {
      b.disabled = true; b.textContent = '…';
      const r = await fetch(`/api/admin/merges/${encodeURIComponent(b.dataset.undo)}/undo`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => null);
      if (r?.ok) { b.blur(); loadMerges(); } else { b.disabled = false; b.textContent = 'failed, try again'; }
    });
  }
  function start() {
    // Sent here by a signed-in-only page (the vault): go back to it once the session exists.
    const next = new URLSearchParams(location.search).get('next');
    // Parsed, so "/vault/../x" or "%2e%2e" is resolved before the check rather than slipping past it.
    let to = null; try { to = next && new URL(next, location.origin); } catch { /* not an address */ }
    if (to && next.startsWith('/') && !next.startsWith('//') && !next.includes('\\') && to.origin === location.origin && to.pathname.startsWith('/vault/')) { location.replace(to.pathname + to.search + to.hash); return; }
    if (status === null) fetch('/api/status').then((r) => r.json()).then((s) => $('#vaultLink')?.classList.toggle('hidden', !s.vault?.enabled)).catch(() => {});
    $('#adminWorkspace').classList.remove('hidden');
    loginBox.classList.add('hidden'); $('#logout').classList.toggle('hidden', auth?.user?.via !== 'spherein.space'); stop(); loadStatus().then(() => { loadMerges(); loadHuge(); }); loadSources();
    const u = $('#adminUser'); if (auth?.user) { u.textContent = auth.user.via === 'this PC' ? 'this PC' : `${auth.user.name} · ${auth.user.via}`; u.classList.remove('hidden'); }
    // The status read is the heaviest the server answers; a hidden admin tab does not ask for it every five seconds.
    timers = [setInterval(() => { if (!document.hidden) loadStatus(); }, 5000), setInterval(() => { if (!document.hidden) loadSources(); }, 30_000), setInterval(() => { if (!document.hidden) { loadMerges(); loadHuge(); } }, 60_000)];
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && timers.length) loadStatus(); });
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
  // Cloudflare Tunnel: whether the public site can reach this PC. cloudflared runs hidden from a scheduled task.
  function tunnelCard(tu) {
    if (!tu?.enabled) return '';
    const state = tu.state === 'up' ? st('ok', `${tu.connections} connection${tu.connections === 1 ? '' : 's'}`)
      : tu.state === 'degraded' ? st('warn', 'reconnecting', 'cloudflared is running but has no edge connections; it retries on its own')
      : tu.state === 'down' ? st('bad', tu.error ? tu.error.slice(0, 48) : 'not running', tu.error || 'cloudflared is not answering')
      : st('dim', 'checking');
    const since = tu.state === 'up' ? (tu.lastOk ? `checked ${ago(tu.lastOk)}` : '') : tu.downSince ? `down since ${ago(tu.downSince)}` : '';
    return `<div class="card"><h4>Tunnel<span class="r">${tu.state === 'up' ? 'online' : tu.state === 'pending' ? 'checking' : tu.state === 'degraded' ? 'reconnecting' : 'offline'}</span></h4><div class="row-list">
        <div class="r"><span class="pill">Cloudflare</span><span class="n">${esc(tu.host || 'cloudflared')}</span><span class="d">${state}</span></div>
        <div class="r"><span class="pill">Task</span><span class="n">${esc(tu.task)}</span><span class="d">${since ? st('dim', since) : ''}${tu.lastStart ? ` ${st('dim', `restarted ${ago(tu.lastStart)}`)}` : ''}</span></div></div>
        <div class="sys-note">cloudflared runs with no window from the <code>${esc(tu.task)}</code> scheduled task. NewsMap reads its loopback readiness check every 30 s${tu.autostart ? ' and starts the task again if cloudflared stops answering' : ''}. Set in <code>.env</code> (<code>TUNNEL_*</code>).</div></div>`;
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
  const ls = (k) => { try { return localStorage.getItem(`nm.admin.${k}`) === '1'; } catch { return false; } };
  document.addEventListener('toggle', (e) => { if (e.target.classList?.contains('usage-more')) { try { localStorage.setItem('nm.admin.usageOpen', e.target.open ? '1' : '0'); } catch { /* private mode */ } } }, true);
  const STAGE = { screen: 'Screen', desk: 'Desk · trusted', 'desk-wide': 'Desk · wide net', merge: 'Merge check', translate: 'Translate', locate: 'Locate', ask: 'Ask' };
  function usageCard(u) {
    if (!u) return '';
    const period = (label, r) => {
      const rows = r.rows.map((x) => `<tr><td>${STAGE[x.stage] || esc(x.stage)}<small>${esc(short(x.model))}</small></td><td>${fmt(x.calls)}</td><td>${fmt(x.items)}</td><td>${fmt(x.in + x.read + x.write)}<small>${x.read ? `${Math.round(100 * x.read / (x.in + x.read + x.write))}% cached` : ''}</small></td><td>${fmt(x.out)}</td><td>${x.items ? fmt(Math.round((x.in + x.read + x.write + x.out) / x.items)) : '—'}</td><td class="c">${usd(x.cost)}</td></tr>`).join('');
      const t = r.total;
      return `<div class="usage-period">${label ? `<div class="usage-h">${label}<b>${t.priced ? usd(t.cost) : `${fmt(t.in + t.read + t.out)} tokens`}</b></div>` : ''}
        ${rows ? `<table class="usage"><thead><tr><th>stage</th><th>calls</th><th>items</th><th>in</th><th>out</th><th>tok/item</th><th class="c">est.</th></tr></thead><tbody>${rows}</tbody></table>` : '<div class="sys-note">No calls.</div>'}</div>`;
    };
    const days = u.perDay.slice(-7);
    const max = Math.max(1e-9, ...days.map((d) => d.cost ?? d.tokens / 1e6));
    const bars = days.map((d) => { const v = d.cost ?? d.tokens / 1e6; return `<div title="${d.day}: ${d.cost == null ? `${fmt(d.tokens)} tokens` : usd(d.cost)}"><i style="height:${Math.max(2, Math.round(38 * v / max))}px"></i><span>${d.day.slice(5)}</span></div>`; }).join('');
    const proj = u.projectedMonthly == null ? '' : ` · about <b>${usd(u.projectedMonthly)}/month</b> at the ${u.daysCovered}-day average`;
    return `<div class="card wide"><h4>Token usage<span class="r">last hour ${u.lastHour.total.priced ? usd(u.lastHour.total.cost) : `${fmt(u.lastHour.total.in + u.lastHour.total.read + u.lastHour.total.out)} tokens`}</span></h4>
      <div class="usage-grid">${period('Today', u.today)}${period('Yesterday', u.yesterday)}</div>
      <div class="usage-days">${bars}</div>
      <details class="usage-more"${ls('usageOpen') ? ' open' : ''}><summary>Last ${u.daysCovered} day${u.daysCovered === 1 ? '' : 's'} by stage<b>${u.week.total.priced ? usd(u.week.total.cost) : `${fmt(u.week.total.in + u.week.total.read + u.week.total.out)} tokens`}</b></summary>${period('', u.week)}</details>
      <div class="sys-note">Estimates at list prices per model (input, output, cache read, cache write); "in" counts cached tokens, which cost a tenth. Booked per call in <code>data/usage.json</code>, so it survives restarts${proj}.</div></div>`;
  }
  let resuming = false, resumeNote = '';
  const STATE = { ok: ['ok', 'ok'], quiet: ['dim', 'quiet'], hiccup: ['warn', 'retrying'], failing: ['bad', 'failing'], dead: ['bad', 'dead'], pending: ['dim', 'pending'] };
  function render() {
    const s = status; if (!s) { body.innerHTML = '<div class="empty">Loading…</div>'; return; }
    $('#adminSub').textContent = `${s.events} events · ${s.clients} viewer${s.clients === 1 ? '' : 's'} · updated ${ago(s.now)}`;
    const stt = s.stats, pm = stt.perModel || {};
    $('#anubisState').textContent = s.auth?.anubis ? 'Enabled' : 'Not configured';
    $('#anubisDescription').textContent = s.auth?.anubis ? 'Anubis proof-of-work verifies browsers before they reach the app.' : 'Anubis is not enabled on this instance.';
    $('#adminMetrics').innerHTML = [['Live events', fmt(s.events), 'Currently on the map'], ['Connected viewers', fmt(s.clients), 'Active map sessions'], ['Queued items', fmt((s.mainQueue || 0) + (s.wideQueue || 0)), 'Awaiting processing'], ['Sources enabled', `${s.sources?.enabled || 0} / ${s.sources?.total || 0}`, 'Connected news feeds']].map(([label, value, hint]) => `<div class="metric"><span>${label}</span><strong>${value}</strong><small>${hint}</small></div>`).join('');
    const mode = s.triage.mode === 'claude' ? '<span class="pill ok">Claude</span>' : s.triage.mode === 'backoff' ? '<span class="pill warn">paused</span>' : '<span class="pill bad">keyword mode</span>';
    const modelGroups = new Map();
    // Where each job goes right now (Claude within today's budget, else the gateway; see server/llm.js).
    const r = s.llm?.routes || {};
    const roles = s.llm ? [['Screen', r.fast], ['Merge, translate, locate', r.extra || r.fast], ['Desk', r.desk], ['Desk / wide net', r.deskWide], ['Pin review', r.review || 'off (budget)'], ['Morning brief', r.brief]] : [['Screen', s.stage1Model], ['Desk / trusted', s.model], ['Desk / wide net', s.deskModelWide]];
    for (const [role, model] of roles) {
      if (!modelGroups.has(model)) modelGroups.set(model, []);
      modelGroups.get(model).push(role);
    }
    const models = [...modelGroups].map(([model, roles]) => {
      const v = pm[model];
      const usage = v ? `${fmt(v.calls)} calls / ${fmt(v.items)} items / ${fmt(v.inputTokens + v.cacheRead)} in / ${fmt(v.outputTokens)} out` : 'no pipeline calls yet';
      return `<div class="r"><span class="pill">${esc(short(model) || 'Not configured')}</span><span class="n">${roles.map(esc).join(' / ')}</span><span class="d">${usage}</span></div>`;
    }).join('');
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
      return `<div class="srow${x.enabled ? '' : ' dis'}"><label class="sw" title="${x.enabled ? 'Enabled: click to stop polling' : 'Disabled: click to poll again'}"><input type="checkbox" data-id="${esc(x.id)}" ${x.enabled ? 'checked' : ''}/><i></i></label><span class="t">T${x.tier}</span><span class="nm" title="${esc(x.url)}${h.error ? `\n${esc(h.error)}` : ''}">${esc(x.name)}</span>${retry}${st(cls, detail, h.error || '')}</div>`;
    };
    const el = s.elections, an = s.anime;
    const animeCard = an ? `<div class="card"><h4>Anime<span class="r">${!an.enabled ? 'off' : an.configured ? 'AniList' : 'schedule only'}</span></h4><div class="row-list">
        <div class="r"><span class="pill">Week</span><span class="n">AniList airing schedule</span><span class="d">${an.error ? st('bad', an.error.slice(0, 48), an.error) : an.fetchedAt ? st('ok', `${an.episodes} episodes · ${ago(an.fetchedAt)}`) : st('dim', 'pending')}</span></div>
        <div class="r"><span class="pill">Account</span><span class="n">${an.account ? esc(an.account) : 'not connected'}</span><span class="d">${an.account ? st('ok', 'connected') : an.configured ? st('dim', 'connect from the calendar') : st('dim', 'no client in .env')}</span></div></div>
        <div class="sys-note">Keyless schedule, refreshed every couple of hours; the list needs an AniList client (<code>ANILIST_CLIENT_ID</code> / <code>ANILIST_CLIENT_SECRET</code>). No Claude tokens.</div></div>` : '';
    const fg = s.figures;
    const figState = !fg ? '' : fg.refreshing ? st('dim', 'reading the profile…') : fg.error ? st('bad', fg.error.slice(0, 60), fg.error) : fg.fetchedAt ? st('ok', `${fg.counts.owned} owned · ${fg.counts.ordered} ordered · ${fg.counts.wished} wished · ${ago(fg.fetchedAt)}`) : st('dim', fg.user ? 'first read pending' : 'no profile set');
    const figuresCard = fg ? `<div class="card"><h4>Figures<span class="r">${fg.user ? 'MyFigureCollection' : 'off'}</span></h4><div class="row-list">
        <div class="r"><span class="pill">Profile</span><span class="n"><form id="mfcForm" class="inline-form" autocomplete="off"><input id="mfcUser" value="${esc(fg.user || '')}" placeholder="MFC username" maxlength="40" spellcheck="false" /><button class="btn sm" type="submit">Save</button></form></span></div>
        <div class="r"><span class="pill">Read</span><span class="n">Collection</span><span class="d">${figState}${fg.user ? ` <button class="btn sm" type="button" id="mfcRefresh" ${fg.refreshing ? 'disabled' : ''}>Refresh</button>` : ''}</span></div></div>
        <div id="mfcNote" class="err-line hidden"></div>
        <div class="sys-note">Read every ${fg.refreshHours} hours through the installed Edge, in a window parked off-screen for a few seconds, because MyFigureCollection refuses plain requests. Items the site hides from signed-out visitors are not included. No Claude tokens.</div></div>` : '';
    // Re-rendering must not eat what is being typed into the username box.
    const typing = document.activeElement?.id === 'mfcUser' ? { value: $('#mfcUser').value, at: $('#mfcUser').selectionStart } : null;
    if (!$('#cards')) body.innerHTML = '<div id="cards" class="admin-grid"></div><div id="hugeCard"></div><div id="mergeCard"></div><div id="srcCard"></div>';
    const expanded = [...body.querySelectorAll('details[data-detail][open]')].map((d) => d.dataset.detail);
    $('#cards').innerHTML = `
      <div class="card"><h4>Pipeline ${mode}<span class="r">last triage ${stt.lastTriageAt ? ago(stt.lastTriageAt) : 'never'}</span></h4>
        ${kv([['Ingested', fmt(stt.ingested)], ['Screened', fmt(stt.screened)], ['Shortlisted', fmt(stt.shortlisted)], ['Shown', fmt(stt.shown)]])}
        <details class="admin-more" data-detail="pipeline"><summary>Filtering &amp; processing details</summary>${kv([['Noise', fmt(stt.noise)], ['Repeats', fmt(stt.repeats)], ['Pre-filtered', fmt(stt.prefiltered)], ['Capped', fmt(stt.capped)], ['Attached', fmt(stt.attached)], ['Junk', fmt(stt.junk)], ['Merged', fmt(stt.merged)], ['Located', fmt(stt.located)]])}</details>
        <div class="sys-note">Queues: ${s.mainQueue} curated · ${s.wideQueue} wide net · ${s.candidates} shortlist. Min score ${s.minScore}.${s.triage.reason ? ` ${esc(s.triage.reason)}.` : ''}</div>
        ${stt.lastError ? `<div class="err-line">${esc(stt.lastError)}</div>` : ''}
        ${s.triage.mode !== 'claude' && !/no API key/.test(s.triage.reason || '') ? `<div class="ai-resume" style="margin-top:8px;color:var(--muted);font-size:12px"><button class="btn sm" type="button" id="aiResume" ${resuming ? 'disabled' : ''}>${resuming ? 'Retrying…' : 'Retry now'}</button>${resumeNote ? ` ${esc(resumeNote)}` : ''}</div>` : ''}
      </div>
      <div class="card"><h4>Models<span class="r">${stt.apiCalls} calls · ${stt.apiErrors} errors</span></h4><div class="row-list">${models}</div>
        <div class="sys-note">${s.llm ? `Claude today <b>${usd(s.llm.spentToday)}</b> of ${usd(s.llm.caps.pipeline)} (extras up to ${usd(s.llm.caps.extras)}, brief up to ${usd(s.llm.caps.brief)}, review up to ${usd(s.llm.caps.review)}), priced at API rates${s.llm.claude.pausedUntil ? ` · Claude paused after an error: ${esc(s.llm.claude.lastError || '')}` : ''}. ` : ''}Configured in <code>.env</code>; restart to apply.</div></div>
      ${tunnelCard(s.tunnel)}
      ${trafficCard(s.traffic)}
      ${happeningsCard(s.happenings)}
      ${el ? `<div class="card"><h4>Elections<span class="r">${el.enabled ? `${el.count} in window` : 'off'}</span></h4><div class="row-list"><div class="r"><span class="pill">Calendar</span><span class="n">${esc(el.source)}</span><span class="d">${el.lastError ? st('bad', el.lastError.slice(0, 48), el.lastError) : el.lastOk ? st('ok', `updated ${ago(el.lastOk)}`) : st('dim', 'pending')}</span></div></div><div class="sys-note">14 days back to 60 days ahead, refreshed every few hours. Status comes from the dates; headlines on the map supply the live picture.</div></div>` : ''}
      ${animeCard}
      ${figuresCard}
      ${usageCard(s.usage)}`;
    for (const [i, note] of [...$('#cards').querySelectorAll('.card > .sys-note')].entries()) {
      const details = document.createElement('details');
      details.className = 'admin-more'; details.dataset.detail = `note-${i}`;
      const summary = document.createElement('summary'); summary.textContent = 'Configuration & notes';
      note.replaceWith(details); details.append(summary, note);
    }
    for (const d of body.querySelectorAll('details[data-detail]')) d.open = expanded.includes(d.dataset.detail);
    if (typing && $('#mfcUser')) { const box = $('#mfcUser'); box.value = typing.value; box.focus(); box.setSelectionRange(typing.at, typing.at); }
    const figSend = async (url, payload) => {
      const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }); const j = await r.json().catch(() => ({}));
      if (!r.ok) { const n = $('#mfcNote'); n.textContent = j.error || 'That did not work.'; n.classList.remove('hidden'); return; }
      $('#mfcUser')?.blur(); loadStatus(); setTimeout(loadStatus, 15_000); setTimeout(loadStatus, 40_000);
    };
    if ($('#mfcForm')) $('#mfcForm').onsubmit = (e) => { e.preventDefault(); figSend('/api/figures/settings', { user: $('#mfcUser').value.trim() }); };
    if ($('#aiResume')) $('#aiResume').onclick = async () => {
      resuming = true; resumeNote = ''; render();
      try {
        const r = await fetch('/api/admin/ai/resume', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); const j = await r.json().catch(() => ({}));
        resumeNote = !r.ok ? (j.error || 'That did not work.') : j.triage?.mode === 'claude' ? '' : `Still paused: ${j.lastError || j.triage?.reason || 'the API refused'}`;
      } catch { resumeNote = 'Could not reach the server.'; }
      resuming = false; await loadStatus(); render();
    };
    if ($('#mfcRefresh')) $('#mfcRefresh').onclick = () => figSend('/api/figures/refresh', {});
    applyView();
    if (!srcDirty && $('#srcList')) return;
    srcDirty = false;
    const keep = $('#srcList')?.scrollTop || 0;
    $('#srcCard').innerHTML = `<div class="card wide"><h4>Sources<span class="r">${sum.enabled}/${sum.total} enabled · ${sum.ok || 0} ok · ${sum.hiccup || 0} retrying · ${(sum.failing || 0) + (sum.dead || 0)} failing</span></h4>
        ${kv([['Tier 1', byTier[0], 'breaking'], ['Tier 2', byTier[1], 'majors'], ['Tier 3', byTier[2], 'wide'], ['Tier 4', byTier[3], 'discovered'], ['Official', src.filter((x) => x.id.startsWith('off:')).length], ['Telegram', src.filter((x) => x.type === 'telegram').length]])}
        <div class="src-tools" style="margin-top:12px"><input id="srcQ" placeholder="Filter sources" value="${esc(srcQuery)}"/><select id="srcF"><option value="all">all</option><option value="problems">failing (${(sum.failing || 0) + (sum.dead || 0)})</option><option value="hiccup">retrying (${sum.hiccup || 0})</option><option value="dead">dead (${sum.dead || 0})</option><option value="quiet">quiet (${sum.quiet || 0})</option><option value="disabled">disabled</option><option value="official">official</option><option value="regional">regional</option><option value="telegram">telegram</option><option value="1">tier 1</option><option value="2">tier 2</option><option value="3">tier 3</option><option value="4">tier 4</option></select></div>
        <div id="srcList" class="src-list">${src.length ? shown.map(srow).join('') + (shown.length === 400 ? '<div class="sys-note">Showing first 400; narrow the filter.</div>' : '') : '<div class="sys-note">Loading sources…</div>'}</div>
        <div class="sys-note">A failed fetch is retried once a moment later, then backed off. <b>retrying</b> = one miss after working fine; <b>failing</b> = two or more in a row; <b>dead</b> = never worked, parked and re-checked once a day; <b>quiet</b> = a wide-net feed whose last 300+ items never reached the map, polled every few hours and ranked lower until one does. Retry polls a source right now.</div>
      </div>`;
    $('#srcList').scrollTop = keep;
    applyView();
    const sq = $('#srcQ'), sf = $('#srcF'); sf.value = srcFilter;
    sq.oninput = () => { srcQuery = sq.value; srcDirty = true; const pos = sq.selectionStart; render(); const n = $('#srcQ'); n.focus(); n.setSelectionRange(pos, pos); };
    sf.onchange = () => { srcFilter = sf.value; srcDirty = true; render(); };
    $('#srcList').querySelectorAll('input[type=checkbox]').forEach((cb) => cb.onchange = () => { const x = src.find((y) => y.id === cb.dataset.id); if (x) x.enabled = cb.checked; fetch(`/api/sources/${encodeURIComponent(cb.dataset.id)}/enabled`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: cb.checked }) }); });
    $('#srcList').querySelectorAll('[data-retry]').forEach((b) => b.onclick = async () => { b.textContent = '…'; await fetch(`/api/sources/${encodeURIComponent(b.dataset.retry)}/retry`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); setTimeout(loadSources, 6000); });
  }

  me().then((m) => { auth = m; if (!m.authed) showLogin(); else start(); });
})();
