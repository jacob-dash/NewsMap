// Watch detection, the Taiga idea: find out what episode is on screen on this machine, match it to the connected
// AniList list, and once the same episode has been there for ANIME_WATCH_DELAY_SECONDS save the progress.
//
// Two sources, both local and free:
//   - Window titles of browsers and media players (one long-lived PowerShell child printing them every few seconds):
//     "Watch Frieren Episode 5 English Sub on Site", "[SubsPlease] Frieren - 05.mkv - mpv" and so on.
//   - LibreWolf's and Firefox's session store (sessionstore-backups/recovery.jsonlz4, rewritten by the browser every
//     15 s), which gives the selected tab's URL as well as its title. Sites whose tab title says nothing useful
//     (0neko shows "[Window Video] oneko") are identified from the URL instead; 0neko even puts the AniList id in it.
// Windows only.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { getLists, getMedia, saveEntry, searchAnime, accountInfo, getListVersion } from './anime.js';
import { mozLz4 } from './browserlinks.js';
import { nativeHelper } from './helper.js';

const POLL_SECONDS = 5, GONE_AFTER_MS = 30_000;
const state = { current: null, history: [], child: null, lastTick: null, error: null, titles: [], tabs: [] };

// ---- 1. Title parsing ----
const BROWSER_SUFFIX = /\s+[—–-]\s+(?:LibreWolf|Mozilla Firefox|Firefox(?: Nightly| Developer Edition)?|Google Chrome|Chromium|Brave|Vivaldi|Opera(?: GX)?|Microsoft[​\s]*Edge)\s*$/i;
const PLAYER_SUFFIX = /\s+[—–-]\s+(?:mpv|VLC media player|MPC-HC(?: x64)?|MPC-BE(?: x64)?|PotPlayer(?:Mini)?(?: 64 bit)?)\s*$/i;
const EDGE_NOISE = /\s+and \d+ more pages?|\s+[—–-]\s+(?:Personal|Work)\b/gi;
const AUDIO_NOISE = /\s+[—–-]\s+Audio (?:playing|muted)\s*$/i;
const JUNK = /\b(?:english|eng|japanese)?\s*(?:sub(?:bed|titled)?|dub(?:bed)?)\b|\bsub\/dub\b|\(sub\)|\(dub\)|\bonline\b|\bfor free\b|\bfree\b|\bfull\b|\bhd\b|\b1080p\b|\b720p\b|\bstreaming\b|\bstream\b|\bwatch now\b|\buncensored\b/gi;
const SITE_TAIL = /\s*(?:\bat\b|\bon\b)\s+[\w.-]+\s*$/i; // "... English Subbed at Gogoanime", "... on HiAnime.to"
const EP_PATTERNS = [
  /\bS(?:eason)?\s*(\d{1,2})\s*[-:.]?\s*E(?:p(?:isode)?\.?)?\s*(\d{1,4})\b/i, // S1E5, Season 1 Episode 5
  /\b(?:episode|épisode|episodio|folge|ep\.?)\s*(\d{1,4})\b/i, // Episode 5, Ep 5, Ep. 5
  /\s[-–—]\s*(\d{1,4})(?:v\d)?\b(?!\s*[-–—]?\s*\d)/, // "Frieren - 05"
  /\sE(\d{1,4})\b/, // " E05"
];
const clean = (s) => String(s || '').replace(JUNK, ' ').replace(/[\s\-–—:|·•]+$/g, '').replace(/^[\s\-–—:|·•]+/g, '').replace(/\s{2,}/g, ' ').trim();

export function parseFileName(name) {
  let t = String(name || '').replace(/\.(?:mkv|mp4|avi|webm|ts|m4v|mov|wmv|flv)$/i, '');
  t = t.replace(/\[[^\]]*\]/g, ' ').replace(/\([^)]*\)/g, ' '); // [SubsPlease], (1080p), [hash]
  t = t.replace(/\b(?:\d{3,4}p|x26[45]|h\.?26[45]|hevc|aac|flac|web(?:-?dl|rip)?|bd(?:rip)?|bluray|10bit|multi-?subs?)\b/gi, ' ').replace(/_/g, ' ').replace(/\s{2,}/g, ' ').trim();
  let m = t.match(/^(.*?)\s+[-–—]\s*(?:S(\d{1,2})\s*[Ex])?(\d{1,4})(?:v\d)?\b/i);
  if (m && m[1]) return { title: clean(m[1]), episode: Number(m[3]), season: m[2] ? Number(m[2]) : null };
  m = t.match(/^(.*?)\s+S(\d{1,2})E(\d{1,4})\b/i);
  if (m) return { title: clean(m[1]), episode: Number(m[3]), season: Number(m[2]) };
  m = t.match(/^(.*?)\s+(?:episode|ep\.?)\s*(\d{1,4})\b/i);
  if (m) return { title: clean(m[1]), episode: Number(m[2]), season: null };
  return null;
}

// A window title -> { title, episode, season } or null when it does not look like an episode of something.
export function parseTitle(raw, app = '') {
  let t = String(raw || '').replace(AUDIO_NOISE, '').replace(EDGE_NOISE, '').replace(BROWSER_SUFFIX, '').replace(PLAYER_SUFFIX, '').trim();
  if (!t) return null;
  if (/^(?:https?:\/\/|new tab|private browsing|blank page|untitled|speed dial|problem loading page)/i.test(t)) return null;
  if (/\.(?:mkv|mp4|avi|webm|ts|m4v)\b/i.test(t) || /^\[[^\]]+\]/.test(t) || /mpv|vlc|mpc/i.test(app)) return parseFileName(t);
  // Page titles: "Watch <show> Episode 5 English Sub online free on Site", "<show> Episode 5 - Site", "<show> | Ep 5 | Site"
  const segs = t.split(/\s*(?:\||•|·|\s[-–—]\s)\s*/).map((s) => s.trim()).filter(Boolean);
  for (let i = 0; i < segs.length; i++) {
    for (const re of EP_PATTERNS) {
      const m = segs[i].match(re); if (!m) continue;
      const season = m.length > 2 && m[2] != null ? Number(m[1]) : null, episode = Number(m.length > 2 && m[2] != null ? m[2] : m[1]);
      if (!episode || episode > 2000) continue;
      let title = segs[i].slice(0, m.index).replace(/^watch\s+/i, '').replace(SITE_TAIL, '');
      title = clean(title.replace(/\bseason\s*1\b/i, ''));
      if (title.length < 2 && i > 0) title = clean(segs[i - 1].replace(/^watch\s+/i, ''));
      if (title.length < 2) continue;
      return { title, episode, season };
    }
  }
  return null;
}

// A page URL -> { anilistId, episode } for sites that carry the id, or { title, episode } from a slug, or null.
const URL_RULES = [
  { site: '0neko', re: /0neko\.[a-z]+\/#?\/?watch\/(\d+)\/(\d+)/i, pick: (m) => ({ anilistId: Number(m[1]), episode: Number(m[2]) }) },
  // AnimeViewer (anime.spherein.space, or its local port 8796): /show/<AniList id>?ep=9. The tab title is only
  // "<show> · Anime", so the URL is the one place the episode shows up.
  { site: 'animeviewer', re: /^https?:\/\/(?:anime\.spherein\.space|(?:localhost|127\.0\.0\.1):8796)\/show\/(\d+)\?(?:[^#]*&)?ep=(\d+)/i, pick: (m) => ({ anilistId: Number(m[1]), episode: Number(m[2]) }) },
  // AnimeViewer playing an AnimDL show it could not tie to AniList: /watch?url=…&name=<show>&ep=3
  { site: 'animeviewer', re: /^https?:\/\/(?:anime\.spherein\.space|(?:localhost|127\.0\.0\.1):8796)\/watch\?([^#]*)/i, pick: (m) => { const q = new URLSearchParams(m[1]); const title = clean(q.get('name')); const episode = Number(q.get('ep')); return title.length >= 2 && episode > 0 ? { title, episode, season: null } : null; } },
];
export function parseUrl(url) {
  const u = String(url || '');
  for (const r of URL_RULES) { const m = u.match(r.re); if (m) { const p = r.pick(m); return p ? { site: r.site, ...p } : null; } }
  // Generic slugs: /watch/frieren-beyond-journeys-end-18542?ep=5, /sousou-no-frieren-episode-5, /watch/x#ep=5
  const ep = u.match(/(?:[?&#]|\/|-)(?:ep(?:isode)?)[-_=/]?(\d{1,4})(?![\d-])/i);
  if (!ep) return null;
  const slug = u.match(/\/(?:watch|anime|series|videos?|v)\/([a-z0-9][a-z0-9-]{2,})/i)?.[1] || u.match(/\/([a-z0-9][a-z0-9-]{2,})-(?:episode|ep)-\d+/i)?.[1];
  if (!slug) return null;
  const title = clean(slug.replace(/-\d{3,}$/, '').replace(/-(?:episode|ep)-\d+.*$/i, '').replace(/-/g, ' '));
  return title.length >= 2 ? { title, episode: Number(ep[1]), season: null } : null;
}

// ---- 2. Matching a parsed title to an AniList entry ----
const norm = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/(\d+)(?:st|nd|rd|th)\s+season/g, 'season $1').replace(/\bs(\d{1,2})\b/g, 'season $1').replace(/\bseason\s*1\b/g, '').replace(/\b(?:the|a|an)\b/g, '')
  .replace(/[^a-z0-9]+/g, '').trim();
const bigrams = (s) => { const out = new Map(); for (let i = 0; i < s.length - 1; i++) { const b = s.slice(i, i + 2); out.set(b, (out.get(b) || 0) + 1); } return out; };
export function similarity(a, b) {
  const x = norm(a), y = norm(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if ((x.includes(y) || y.includes(x)) && Math.min(x.length, y.length) / Math.max(x.length, y.length) >= 0.7) return 0.9;
  const A = bigrams(x), B = bigrams(y); let hit = 0;
  for (const [g, n] of A) hit += Math.min(n, B.get(g) || 0);
  return (2 * hit) / (Math.max(1, x.length - 1) + Math.max(1, y.length - 1));
}
const names = (m) => [m.title, m.romaji, m.native, ...(m.synonyms || [])].filter(Boolean);
const withSeason = (p) => (p.season && p.season > 1 ? `${p.title} season ${p.season}` : p.title);
const rank = (e) => ({ CURRENT: 0, REPEATING: 1, PAUSED: 2, PLANNING: 3, DROPPED: 4, COMPLETED: 5 })[e.status] ?? 6;
function bestOf(parsed, items) {
  let best = null;
  for (const it of items) {
    const score = Math.max(...names(it).map((n) => Math.max(similarity(withSeason(parsed), n), parsed.season ? 0 : similarity(parsed.title, n))));
    if (!best || score > best.score || (score === best.score && rank(it) < rank(best.item))) best = { item: it, score };
  }
  return best;
}
async function listEntries() {
  const { lists } = await getLists();
  const entries = []; const seen = new Set();
  for (const l of lists || []) for (const e of l.entries) if (!seen.has(e.id)) { seen.add(e.id); entries.push(e); }
  return entries;
}
export async function matchAnime(parsed) {
  if (parsed.anilistId) {
    const hit = (await listEntries()).find((e) => e.id === parsed.anilistId);
    if (hit) return { listed: true, score: 1, anime: hit };
    const media = await getMedia(parsed.anilistId);
    return media ? { listed: false, score: 1, anime: media } : null;
  }
  const b = bestOf(parsed, await listEntries());
  if (b && b.score >= 0.8) return { listed: true, score: b.score, anime: b.item };
  // Not on the list: ask AniList itself and keep the answer only when the names really line up.
  const results = await searchAnime(withSeason(parsed)).catch(() => []);
  const s = bestOf(parsed, results);
  if (s && s.score >= 0.75) return { listed: false, score: s.score, anime: s.item };
  return null;
}

// ---- 3a. Window titles (one PowerShell child, printing every few seconds; exits with us) ----
function startChild() {
  if (process.platform !== 'win32') { state.error = 'window titles are only read on Windows'; return; }
  state.child = true; // claimed while the helper is built
  nativeHelper().then((exe) => {
    // The small native helper when it could be built, else a PowerShell loop that prints the same lines.
    const apps = config.anime.watchApps;
    const ps = () => `$ErrorActionPreference='SilentlyContinue'; while ($true) { if (-not (Get-Process -Id ${process.pid})) { exit }; Get-Process -Name ${apps.map((a) => `'${a.replace(/'/g, "''")}'`).join(',')} | Where-Object { $_.MainWindowTitle } | ForEach-Object { $_.Name + [char]9 + $_.MainWindowTitle }; Write-Output '--'; Start-Sleep -Seconds ${POLL_SECONDS} }`;
    const [cmd, args] = exe ? [exe, ['titles', String(process.pid), String(POLL_SECONDS), apps.join(',')]] : ['powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps()]];
    readTitles(spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }));
  });
}
function readTitles(child) {
  state.child = child;
  let buf = '', batch = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1);
      if (line === '--') { tick(batch).catch((e) => { state.error = e.message; }); batch = []; }
      else if (line.includes('\t')) { const [app, ...rest] = line.split('\t'); batch.push({ app: app.toLowerCase(), title: rest.join('\t') }); }
    }
  });
  child.stderr.on('data', (d) => { state.error = String(d).trim().slice(0, 200); });
  child.on('exit', (code) => { state.child = null; if (!stopping) { console.warn(`[watch] title reader exited (${code}); restarting in 30 s`); setTimeout(startChild, 30_000).unref(); } });
}
let stopping = false;
process.on('exit', () => { stopping = true; state.child?.kill?.(); });

// ---- 3b. Firefox-family session stores: the selected tab's URL and title per window ----
// mozlz4 = 8-byte magic, 4-byte little-endian size, then one LZ4 block (decoded by browserlinks.js, which caps the
// size and copes with a file cut off mid-write).
export function readMozLz4(file) {
  const buf = fs.readFileSync(file);
  if (buf.subarray(0, 8).toString('latin1') !== 'mozLz40\0') throw new Error('not a mozlz4 file');
  return JSON.parse(mozLz4(buf).toString('utf8'));
}
const PROFILE_ROOTS = () => [['librewolf', path.join(process.env.APPDATA || '', 'librewolf', 'Profiles')], ['firefox', path.join(process.env.APPDATA || '', 'Mozilla', 'Firefox', 'Profiles')]];
const sessionCache = new Map(); // file -> { mtimeMs, tabs }
function sessionTabs(runningApps) {
  const out = [];
  for (const [app, root] of PROFILE_ROOTS()) {
    if (!runningApps.has(app)) continue; // a closed browser's last session must not count as watching
    let profiles = []; try { profiles = fs.readdirSync(root); } catch { continue; }
    for (const prof of profiles) {
      const f = path.join(root, prof, 'sessionstore-backups', 'recovery.jsonlz4');
      let st; try { st = fs.statSync(f); } catch { continue; }
      let c = sessionCache.get(f);
      if (!c || c.mtimeMs !== st.mtimeMs) {
        try {
          const j = readMozLz4(f);
          const tabs = (j.windows || []).map((w, wi) => { const t = w.tabs?.[w.selected - 1]; const e = t?.entries?.[t.index - 1]; return e ? { app, title: e.title || '', url: e.url || '', focused: wi + 1 === j.selectedWindow } : null; }).filter(Boolean);
          c = { mtimeMs: st.mtimeMs, tabs };
        } catch (e) { c = { mtimeMs: st.mtimeMs, tabs: [], error: e.message }; }
        sessionCache.set(f, c);
      }
      out.push(...c.tabs);
    }
  }
  return out.sort((a, b) => (b.focused ? 1 : 0) - (a.focused ? 1 : 0));
}

// ---- 4. The watching state machine ----
const isPlayer = (app) => /mpv|vlc|mpc|pot/i.test(app);
const isFirefoxFamily = (app) => /librewolf|firefox/i.test(app);
const keyOf = (hit) => (hit.anilistId ? `id:${hit.anilistId}|${hit.episode}` : `${isPlayer(hit.app) ? 'player' : 'browser'}|${norm(withSeason(hit))}|${hit.episode}`);
function detect(c) {
  const byUrl = c.url ? parseUrl(c.url) : null;
  if (byUrl?.anilistId) return { ...byUrl, title: byUrl.title || '', season: null };
  const byTitle = parseTitle(c.title, c.app);
  return byTitle || byUrl;
}
async function tick(titles, { noSessions = false } = {}) {
  state.lastTick = Date.now(); state.titles = titles;
  if (!accountInfo().connected) { state.current = null; return; }
  const running = new Set(titles.map((t) => t.app));
  const tabs = noSessions ? [] : sessionTabs(running); state.tabs = tabs;
  // Players first (a file on screen beats a tab), then Firefox-family tabs with URLs, then plain window titles.
  const cands = [...titles.filter((t) => isPlayer(t.app)), ...tabs, ...titles.filter((t) => !isPlayer(t.app) && !(isFirefoxFamily(t.app) && tabs.some((x) => x.app === t.app)))];
  let hit = null;
  for (const c of cands) { const p = detect(c); if (p) { hit = { ...p, app: c.app, raw: c.url ? `${c.title} · ${c.url}` : c.title }; break; } }
  const now = Date.now(), cur = state.current;
  if (!hit) { if (cur && now - cur.lastSeen > GONE_AFTER_MS) state.current = null; return; }
  const k = keyOf(hit);
  if (cur && cur.key === k) { cur.lastSeen = now; }
  else {
    state.current = { key: k, app: hit.app, raw: hit.raw, title: hit.title, episode: hit.episode, season: hit.season, anilistId: hit.anilistId || null, since: now, lastSeen: now, match: undefined, result: null, done: false };
    const mine = state.current;
    try { mine.match = await matchAnime(hit); } catch (e) { mine.match = null; mine.error = e.message; }
    if (mine.match === null) { mine.done = true; mine.result = 'unknown'; }
    if (mine.match && !mine.title) mine.title = mine.match.anime.title;
  }
  await maybeUpdate();
}
async function maybeUpdate() {
  const c = state.current; if (!c || c.done || !c.match) return;
  if (Date.now() - c.since < config.anime.watchDelaySeconds * 1000) return;
  if (!c.match.listed && !config.anime.trackNew) { c.result = 'unlisted'; return; } // waits for "Add" from the calendar
  await commit(c, c.match.listed ? 'updated' : 'added');
}
async function commit(c, result) {
  const a = c.match.anime;
  c.done = true;
  try {
    const total = a.episodes || 0, finished = total && c.episode >= total;
    // Progress already there (AnimeViewer marks it itself at 85 %) still needs the finale to flip the show to
    // Completed when it is not yet.
    if (c.match.listed && c.episode <= (a.progress || 0) && !(finished && a.status !== 'COMPLETED' && a.status !== 'REPEATING')) { c.result = 'already'; return; }
    const status = finished ? 'COMPLETED' : (!c.match.listed || ['PLANNING', 'PAUSED', 'DROPPED'].includes(a.status)) ? 'CURRENT' : undefined;
    const saved = await saveEntry({ mediaId: a.id, progress: Math.max(c.episode, a.progress || 0), status });
    c.result = result; c.saved = { progress: saved.progress, status: saved.status };
    console.log(`[watch] ${a.title}: episode ${c.episode} saved to AniList (${saved.status})`);
  } catch (e) { c.result = 'failed'; c.error = e.message; console.warn(`[watch] update failed: ${e.message}`); }
  state.history.unshift({ at: new Date().toISOString(), title: a.title, id: a.id, episode: c.episode, result: c.result, error: c.error });
  state.history.length = Math.min(state.history.length, 20);
}
// Buttons on the calendar's "now watching" bar.
// Skip a pending detection, or dismiss the bar once it is done (it stays hidden while that episode is on screen).
export function skipCurrent() { const c = state.current; if (c) { if (c.done) c.hidden = true; else { c.done = true; c.result = 'skipped'; } } return nowPayload(); }
export async function addCurrent() { const c = state.current; if (c && c.match && !c.done) await commit(c, 'added'); return nowPayload(); }

export function nowPayload() {
  const c = state.current;
  const delay = config.anime.watchDelaySeconds;
  return {
    enabled: config.anime.watch && process.platform === 'win32', listVersion: getListVersion(), reading: Boolean(state.child), lastTick: state.lastTick ? new Date(state.lastTick).toISOString() : null, error: state.error, delaySeconds: delay,
    current: c ? { app: c.app, raw: c.raw, title: c.title, episode: c.episode, season: c.season, since: new Date(c.since).toISOString(), updateAt: new Date(c.since + delay * 1000).toISOString(), done: c.done, hidden: Boolean(c.hidden), result: c.result, error: c.error || null, saved: c.saved || null,
      match: c.match ? { listed: c.match.listed, score: Math.round(c.match.score * 100) / 100, id: c.match.anime.id, title: c.match.anime.title, cover: c.match.anime.cover, episodes: c.match.anime.episodes, progress: c.match.anime.progress || 0, status: c.match.anime.status || null } : c.match } : null,
    history: state.history,
  };
}
// Dry run for a title or URL (the tests and a quick check from the shell): parse and match, no state change. With
// simulate: true it is fed through the real pipeline as if the browser showed it.
export async function testTitle(title, app = 'librewolf', { simulate = false, url = '' } = {}) {
  if (simulate) { await tick([{ app, title, url }], { noSessions: true }); return { simulated: true, ...nowPayload() }; }
  const parsed = detect({ app, title, url });
  if (!parsed) return { parsed: null, match: null };
  const m = accountInfo().connected ? await matchAnime(parsed).catch((e) => ({ error: e.message })) : null;
  return { parsed, match: m && m.anime ? { listed: m.listed, score: m.score, id: m.anime.id, title: m.anime.title, progress: m.anime.progress || 0, status: m.anime.status || null } : m };
}
export function watchStatus() { const p = nowPayload(); return { enabled: p.enabled, reading: p.reading, lastTick: p.lastTick, error: p.error, titles: state.titles.length, tabs: state.tabs.length, current: p.current ? `${p.current.title} ep ${p.current.episode} (${p.current.result || 'watching'})` : null, updates: state.history.length }; }

export function startWatch() {
  if (!config.anime.enabled || !config.anime.watch) return;
  startChild();
  setInterval(() => { maybeUpdate().catch(() => {}); }, 5000).unref();
}
