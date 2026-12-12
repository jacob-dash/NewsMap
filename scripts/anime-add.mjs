// npm run anime:add: put a show on the AniList list as Watching, through the running NewsMap.
//   npm run anime:add -- "<title>"            search AniList; saved only when the match is not in doubt
//   npm run anime:add -- --id <AniList id>    that exact show (also moves it to Watching from another status)
//   add --dry-run to see what would be saved without saving it
// NewsMap is the only AniList client on the PC, so this asks its /api/anime routes on loopback as "this PC" and never
// sees the token. The server bumps its list version on the save, and an open anime page fetches the list again within
// a few seconds (public/anime.js loadNow), so the show appears under Watching without a restart.
// Exit code: 0 saved or already Watching, 2 nothing saved because a choice is needed, 1 anything else.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LABELS = { CURRENT: 'Watching', REPEATING: 'Rewatching', PLANNING: 'Planning', COMPLETED: 'Completed', PAUSED: 'Paused', DROPPED: 'Dropped' };
const plain = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const names = (m) => [m.title, m.romaji, m.native, ...(m.synonyms || [])].filter(Boolean);
const line = (m, entry) => `${m.title}${m.romaji && m.romaji !== m.title ? ` / ${m.romaji}` : ''} (AniList id ${m.id}; ${[m.format, m.season, m.episodes ? `${m.episodes} episodes` : '', m.mediaStatus === 'NOT_YET_RELEASED' ? 'not out yet' : '', entry ? `on the list as ${LABELS[entry.status] || entry.status}` : 'not on the list'].filter(Boolean).join(', ')})`;

// The one show a title means, or null when it is in doubt: the only result, or the only one whose name is the title.
export function pick(found, title) {
  if (found.length === 1) return found[0];
  const want = plain(title), exact = found.filter((m) => names(m).some((n) => plain(n) === want));
  return exact.length === 1 ? exact[0] : null;
}

// call(method, path, body) -> { status, json }. Returns { code, text, saved?, mediaId? }.
export async function addWatching({ call, title = '', mediaId = null, dryRun = false }) {
  const ask = async (method, route, body) => {
    let r;
    try { r = await call(method, route, body); } catch { throw new Error('NewsMap is not running, so the anime list cannot be reached. Nothing was saved.'); }
    if (r.status === 200) return r.json || {};
    if (r.status === 404) return null;
    const detail = String(r.json?.error || `HTTP ${r.status}`);
    if (detail === 'login required') throw new Error('NewsMap did not take this request as coming from this PC. Nothing was saved.');
    if (r.status === 429 || /rate limit/i.test(detail)) throw new Error('AniList is rate limiting requests right now. Try again in a minute. Nothing was saved.');
    throw new Error(`AniList refused the request: ${detail}`);
  };
  const entries = async () => {
    const l = await ask('GET', '/api/anime/list');
    if (!l?.connected) throw new Error('No AniList account is connected in NewsMap (or its sign-in expired). Connect one from its anime calendar.');
    const mine = new Map();
    for (const list of l.lists || []) for (const e of list.entries || []) if (!mine.has(e.id) || list.status === e.status) mine.set(e.id, e);
    return mine;
  };

  title = String(title || '').trim();
  if (mediaId != null && (!Number.isInteger(mediaId) || mediaId <= 0)) return { code: 1, text: 'That is not an AniList id. Nothing was saved.' };
  if (!mediaId && title.length < 2) return { code: 1, text: 'Give a title to search for, or --id <AniList id>. Nothing was saved.' };
  const mine = await entries();

  let media;
  if (mediaId) {
    media = await ask('GET', `/api/anime/media/${mediaId}`);
    if (!media?.id) return { code: 1, text: `AniList has no anime with id ${mediaId}. Nothing was saved.` };
  } else {
    const found = ((await ask('GET', `/api/anime/search?q=${encodeURIComponent(title.slice(0, 100))}&n=6`))?.results || []).filter((m) => m?.id);
    if (!found.length) return { code: 1, text: `AniList has no anime matching '${title}'. Nothing was saved.` };
    media = pick(found, title);
    if (!media) return { code: 2, text: [`AniList has ${found.length} possible matches for '${title}', and nothing was saved. Run it again with --id <AniList id> for the one you mean:`, ...found.map((m) => `- ${line(m, mine.get(m.id))}`)].join('\n') };
    const entry = mine.get(media.id);
    if (entry && entry.status !== 'CURRENT') return { code: 2, mediaId: media.id, text: `Matched ${line(media, entry)}. It is already on the list (episode ${entry.progress || 0}), so nothing was changed. To move it to Watching, run it again with --id ${media.id}.` };
  }

  const entry = mine.get(media.id);
  if (entry?.status === 'CURRENT') return { code: 0, mediaId: media.id, saved: false, text: `Matched ${line(media, entry)}. It is already under Watching, so nothing was changed.` };
  if (dryRun) return { code: 0, mediaId: media.id, saved: false, text: `Dry run: would ${entry ? `move from ${LABELS[entry.status] || entry.status} to` : 'add under'} Watching: ${line(media, entry)}. Nothing was saved.` };

  const saved = await ask('POST', '/api/anime/entry', { mediaId: media.id, status: 'CURRENT' });
  if (saved?.status !== 'CURRENT') return { code: 1, mediaId: media.id, text: `AniList answered, but did not confirm that ${media.title} was saved under Watching. Check the list.` };
  // Read the list back, as the anime page will: the show has to be there under Watching.
  const shown = (await entries()).get(media.id)?.status === 'CURRENT';
  const what = entry ? `Moved ${media.title} (AniList id ${media.id}) from ${LABELS[entry.status] || entry.status} to Watching.` : `Added ${media.title} (AniList id ${media.id}) under Watching.`;
  return { code: shown ? 0 : 1, mediaId: media.id, saved: true, text: shown ? `${what} The list shows it; an open anime page picks it up within a few seconds.` : `${what} AniList confirmed the save, but the list read back from NewsMap does not show it yet. Check the list.` };
}

// A caller for the running NewsMap: its node port on loopback, with the Host name it takes as this PC.
export function caller(base, host) {
  const u = new URL(base);
  return (method, route, body) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const r = http.request({ host: u.hostname, port: u.port || 80, path: route, method, timeout: 60_000, headers: { Host: host || u.host, Accept: 'application/json', ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) } }, (res) => {
      let b = ''; res.setEncoding('utf8'); res.on('data', (d) => { b += d; });
      res.on('end', () => { let json = null; try { json = JSON.parse(b); } catch { /* not JSON: the status says enough */ } resolve({ status: res.statusCode, json }); });
    });
    r.on('timeout', () => r.destroy(new Error('timeout'))); r.on('error', reject); r.end(data);
  });
}

// Where the server listens, from the repo's .env (PORT and PUBLIC_URL only; nothing else in it is read into memory).
function target() {
  const env = {};
  try {
    for (const l of fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.env'), 'utf8').replace(/^﻿/, '').split(/\r?\n/)) {
      const m = /^(PORT|PUBLIC_URL)\s*=\s*(.*)$/.exec(l); if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
    }
  } catch { /* no .env: the defaults */ }
  const port = process.env.PORT || env.PORT || '3000';
  let host = `localhost:${port}`;
  try { const p = new URL(process.env.PUBLIC_URL || env.PUBLIC_URL); if (['localhost', '127.0.0.1'].includes(p.hostname)) host = p.host; } catch { /* no public URL */ }
  return { base: process.env.NEWSMAP_URL || `http://127.0.0.1:${port}`, host: process.env.NEWSMAP_URL ? '' : host };
}

async function main(argv) {
  const words = []; let mediaId = null, dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') dryRun = true;
    else if (argv[i] === '--id') mediaId = /^\d+$/.test(argv[i + 1] || '') ? Number(argv[++i]) : NaN;
    else if (argv[i] === '--help' || argv[i] === '-h') { console.log('npm run anime:add -- "<title>" | --id <AniList id> [--dry-run]\nAdds the show to the AniList list as Watching, through the running NewsMap.'); return 0; }
    else words.push(argv[i]);
  }
  const { base, host } = target();
  try {
    const r = await addWatching({ call: caller(base, host), title: words.join(' '), mediaId, dryRun });
    console.log(r.text); return r.code;
  } catch (e) { console.error(e.message); return 1; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
