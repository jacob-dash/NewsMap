// Anime calendar: what airs this week, from AniList's public GraphQL API, plus the viewer's own list when an AniList
// account is connected (OAuth2). Nothing here touches Claude: the data is cached on disk and refreshed every
// ANIME_REFRESH_HOURS, so a week of schedule costs AniList about ten requests.
//
// One account: the app is personal, so the AniList token is kept server-side in data/anilist.json and the list is
// shown to every browser that opens the map (connect, disconnect, progress and status changes all go through here).
//
// This module is the only AniList client on the PC. AnimeViewer (anime.spherein.space) and Nova used to open
// data/anilist.json themselves and each ran their own queries, caches and rate-limit handling, so one watched episode
// was written twice and each app's copy of the list went stale after another app's write. They now ask these routes as
// this PC (Host localhost, see auth.js thisPc): one token holder, one request gate (gql below), one list cache that
// every write updates in place, and one markWatched rule.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config, DATA_DIR } from './config.js';
import { watchStatus } from './watch.js';
import { readSecret, writeSecret } from './secret-store.js';
import { allowInlineStyle } from './security.js';
import { readDoc, writeDocSoon } from './pg/ready.js';

const API = 'https://graphql.anilist.co';
const AUTHORIZE = 'https://anilist.co/api/v2/oauth/authorize';
const TOKEN = 'https://anilist.co/api/v2/oauth/token';
const TOKEN_FILE = path.join(DATA_DIR, 'anilist.json');
const STATE_COOKIE = 'nm_anilist';
const STATUSES = ['CURRENT', 'PLANNING', 'COMPLETED', 'PAUSED', 'DROPPED', 'REPEATING'];
const stateSecret = crypto.randomBytes(32); // OAuth state only lives ten minutes, so a per-process key is enough

const MEDIA_FIELDS = `id idMal isAdult title { romaji english native } format episodes duration status season seasonYear
  popularity averageScore genres description(asHtml: false) siteUrl countryOfOrigin
  coverImage { large extraLarge color } bannerImage studios(isMain: true) { nodes { name } }
  nextAiringEpisode { episode airingAt }`;

const SCHEDULE_QUERY = `query ($page: Int, $from: Int, $to: Int) {
  Page(page: $page, perPage: 50) {
    pageInfo { hasNextPage }
    airingSchedules(airingAt_greater: $from, airingAt_lesser: $to, sort: TIME) { id airingAt episode media { ${MEDIA_FIELDS} } }
  }
}`;
// The full card: related seasons and AniList's recommendations with their covers (NewsMap's popup and AnimeViewer's show page).
const SMALL_FIELDS = 'id type format isAdult seasonYear averageScore title { romaji english } coverImage { medium large }';
const MEDIA_QUERY = `query ($id: Int) { Media(id: $id, type: ANIME) { ${MEDIA_FIELDS}
  relations { edges { relationType node { ${SMALL_FIELDS} } } }
  recommendations(sort: RATING_DESC, perPage: 14) { nodes { mediaRecommendation { ${SMALL_FIELDS} } } } } }`;
// The account's Watching and Rewatching shows with full cards (descriptions, banners): AnimeViewer's Continue row.
const WATCHING_QUERY = `query ($userId: Int) { MediaListCollection(userId: $userId, type: ANIME, status_in: [CURRENT, REPEATING]) {
  lists { entries { id status progress updatedAt media { ${MEDIA_FIELDS} } } } } }`;
// What AnimeViewer needs to find a wide picture for a show with no banner (it tries Kitsu and YouTube itself).
const ART_QUERY = `query ($ids: [Int]) { Page(perPage: 50) { media(id_in: $ids, type: ANIME) { id idMal bannerImage
  trailer { id site } relations { edges { relationType node { type bannerImage } } } } } }`;
// isAdult is left out when adult titles are allowed: AniList reads isAdult: null as true and returns adult titles only.
const SEARCH_QUERY = (adult) => `query ($q: String) { Page(page: 1, perPage: 20) { media(search: $q, type: ANIME, sort: SEARCH_MATCH${adult ? '' : ', isAdult: false'}) { ${MEDIA_FIELDS} } } }`;
const SEASON_QUERY = `query ($page: Int, $season: MediaSeason, $year: Int) { Page(page: $page, perPage: 50) { pageInfo { hasNextPage }
  media(season: $season, seasonYear: $year, type: ANIME, sort: POPULARITY_DESC, format_in: [TV, TV_SHORT, ONA, MOVIE, OVA, SPECIAL]) { ${MEDIA_FIELDS} } } }`;
const STATS_QUERY = `query ($id: Int) { User(id: $id) { statistics { anime { count episodesWatched minutesWatched meanScore } } } }`;
const ACTIVITY_QUERY = `query ($id: Int, $page: Int) { Page(page: $page, perPage: 50) { pageInfo { hasNextPage }
  activities(userId: $id, type: ANIME_LIST, sort: ID_DESC) { ... on ListActivity { id createdAt status progress media { id title { romaji english } duration coverImage { large } } } } } }`;
const VIEWER_QUERY = `query { Viewer { id name avatar { medium } siteUrl } }`;
const LIST_QUERY = `query ($userId: Int) {
  MediaListCollection(userId: $userId, type: ANIME) {
    lists { name status entries { id status progress score(format: POINT_10_DECIMAL) updatedAt
      media { id isAdult title { romaji english native } synonyms format episodes status season seasonYear siteUrl averageScore genres bannerImage coverImage { large extraLarge color } nextAiringEpisode { episode airingAt } } } }
  }
}`;
const SAVE_MUTATION = `mutation ($mediaId: Int, $status: MediaListStatus, $progress: Int) {
  SaveMediaListEntry(mediaId: $mediaId, status: $status, progress: $progress) { id status progress }
}`;
const DELETE_MUTATION = `mutation ($id: Int) { DeleteMediaListEntry(id: $id) { deleted } }`;


// The week's schedule is kv row 'doc:anime-schedule.json' in PostgreSQL (a file until 2026-12-09). The AniList token
// stays a sealed file (secret-store.js): secrets are not kept in the database.
let schedule = (() => { try { return readDoc('anime-schedule.json'); } catch { return null; } })(); // { items, fetchedAt, from, to }
let account = readSecret(TOKEN_FILE); // { accessToken, expiresAt, user: { id, name, avatar, url } }
let listCache = null; // { at, lists }
let listVersion = 0; // bumped on every write, so the calendar knows when to refetch
export const getListVersion = () => listVersion;
let lastError = null, refreshing = null;
const mediaCache = new Map(); // id -> { at, media }
const searchCache = new Map(); // query -> { at, results }

export const animeEnabled = () => config.anime.enabled;
export const animeConfigured = () => Boolean(config.anime.clientId && config.anime.clientSecret);

// ---- GraphQL ----
// Every AniList request on this PC goes through here. At most GQL_PARALLEL at a time; when AniList says the minute's
// allowance is nearly used (X-RateLimit-Remaining) or answers 429, every caller waits until it resets instead of each
// app finding out on its own. A 429 is retried once after the wait (AniList did not act on it, so a write is safe too).
const GQL_PARALLEL = 4, GQL_LOW = 3;
const gate = { active: 0, queue: [], pausedUntil: 0, calls: 0, limited: 0, remaining: null };
export const _gate = gate; // tests
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function acquire() {
  if (gate.active >= GQL_PARALLEL) await new Promise((r) => gate.queue.push(r));
  else gate.active++;
  for (let wait = gate.pausedUntil - Date.now(); wait > 0; wait = gate.pausedUntil - Date.now()) await sleep(Math.min(wait, 60_000));
}
function release() { const next = gate.queue.shift(); if (next) next(); else gate.active--; } // a waiter takes the slot over
export let fetchImpl = (...a) => fetch(...a);
export const _setFetch = (f) => { fetchImpl = f; }; // tests
async function gql(query, variables = {}, token = null, retry = true) {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': config.userAgent };
  if (token) headers.Authorization = `Bearer ${token}`;
  await acquire();
  let r, j;
  try {
    gate.calls++;
    r = await fetchImpl(API, { method: 'POST', headers, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(20_000) });
    j = await r.json().catch(() => ({}));
    const left = Number(r.headers.get('x-ratelimit-remaining') ?? NaN), reset = Number(r.headers.get('x-ratelimit-reset') ?? NaN);
    if (Number.isFinite(left)) gate.remaining = left;
    if (r.status === 429) {
      gate.limited++;
      const after = Math.min(120, Math.max(1, Number(r.headers.get('retry-after')) || 60));
      gate.pausedUntil = Math.max(gate.pausedUntil, Date.now() + after * 1000);
      console.warn(`[anime] AniList rate limit: every AniList request waits ${after} s`);
    } else if (Number.isFinite(left) && left <= GQL_LOW && Number.isFinite(reset) && reset * 1000 > Date.now()) {
      gate.pausedUntil = Math.max(gate.pausedUntil, Math.min(reset * 1000, Date.now() + 60_000));
    }
  } finally { release(); }
  if (r.status === 429) {
    if (retry) return gql(query, variables, token, false);
    throw Object.assign(new Error('AniList rate limit'), { status: 429 });
  }
  if (!r.ok || j.errors?.length) {
    const msg = j.errors?.map((e) => e.message).join('; ') || `HTTP ${r.status}`;
    const err = new Error(msg); err.status = r.status; throw err;
  }
  return j.data;
}

// ---- Shaping ----
// AniList descriptions carry light HTML and a trailing "(Source: ...)" credit; the popup wants plain text.
export function cleanDescription(s) {
  return String(s || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&#039;|&#39;/g, "'").replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/\s*\((Source|Written by)[^)]*\)\s*$/i, '').replace(/\n{3,}/g, '\n\n').trim();
}
// AniList's values end up in style attributes and links on the page: a colour must be a plain hex colour and an
// address must be https, whatever the API returns.
const hexColor = (c) => (/^#[0-9a-f]{3,8}$/i.test(String(c || '')) ? c : '');
const httpsUrl = (u, fallback = '') => { try { return new URL(u).protocol === 'https:' ? String(u) : fallback; } catch { return fallback; } };
export function shapeMedia(m, { full = false } = {}) {
  if (!m) return null;
  const desc = cleanDescription(m.description);
  return {
    id: m.id, mal: m.idMal || null, adult: Boolean(m.isAdult),
    title: m.title?.english || m.title?.romaji || m.title?.native || `#${m.id}`, romaji: m.title?.romaji || '', native: m.title?.native || '',
    format: m.format || '', episodes: m.episodes || null, duration: m.duration || null, mediaStatus: m.status || '', season: m.season && m.seasonYear ? `${m.season[0]}${m.season.slice(1).toLowerCase()} ${m.seasonYear}` : '',
    popularity: m.popularity || 0, score: m.averageScore || null, genres: m.genres || [], origin: m.countryOfOrigin || '',
    cover: m.coverImage?.large || '', coverLarge: m.coverImage?.extraLarge || m.coverImage?.large || '', color: hexColor(m.coverImage?.color), banner: m.bannerImage || '',
    studio: m.studios?.nodes?.map((n) => n.name).filter(Boolean).join(', ') || '',
    description: full ? desc : desc.slice(0, 700) + (desc.length > 700 ? '…' : ''),
    url: httpsUrl(m.siteUrl, `https://anilist.co/anime/${Number(m.id) || ''}`),
    ...(m.synonyms ? { synonyms: m.synonyms.filter(Boolean) } : {}),
    next: m.nextAiringEpisode ? { episode: m.nextAiringEpisode.episode, at: m.nextAiringEpisode.airingAt } : null,
    relations: full ? (m.relations?.edges || []).filter((e) => ['PREQUEL', 'SEQUEL', 'PARENT', 'SIDE_STORY', 'ALTERNATIVE'].includes(e.relationType) && e.node?.format !== 'MANGA' && e.node?.format !== 'NOVEL' && e.node?.format !== 'ONE_SHOT')
      .map((e) => ({ kind: e.relationType.toLowerCase().replace('_', ' '), id: e.node.id, title: e.node.title?.english || e.node.title?.romaji || '' })) : undefined,
    ...(full ? { related: relatedOf(m), recommended: recommendedOf(m) } : {}),
  };
}
// Small cards for the show page's "Related" and "Recommended" rows (anime only, with covers).
const RELATION_ORDER = ['PREQUEL', 'SEQUEL', 'PARENT', 'SIDE_STORY', 'SPIN_OFF', 'ALTERNATIVE', 'SUMMARY', 'OTHER'];
const smallCard = (n, kind = '') => ({ id: n.id, title: n.title?.english || n.title?.romaji || '', format: n.format || '', season: n.seasonYear ? String(n.seasonYear) : '',
  score: n.averageScore || null, adult: Boolean(n.isAdult), cover: httpsUrl(n.coverImage?.medium), coverLarge: httpsUrl(n.coverImage?.large), kind });
const order = (t) => { const i = RELATION_ORDER.indexOf(t); return i < 0 ? 99 : i; };
function relatedOf(m) {
  return (m.relations?.edges || []).filter((e) => e.node?.id && e.node.type === 'ANIME').sort((a, b) => order(a.relationType) - order(b.relationType))
    .slice(0, 16).map((e) => smallCard(e.node, e.relationType.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase())));
}
const recommendedOf = (m) => (m.recommendations?.nodes || []).map((n) => n.mediaRecommendation).filter((n) => n?.id).slice(0, 14).map((n) => smallCard(n));

// ---- Weekly schedule ----
// A day back (so "aired this morning" still shows) through eight days ahead. ~350 episodes a week in season, 50 a page.
async function fetchSchedule() {
  const now = Math.floor(Date.now() / 1000), from = now - 86400, to = now + 8 * 86400;
  const items = [];
  for (let page = 1; page <= 12; page++) {
    const d = await gql(SCHEDULE_QUERY, { page, from, to });
    for (const s of d.Page.airingSchedules || []) {
      if (!s.media || (s.media.isAdult && !config.anime.adult)) continue;
      items.push({ ...shapeMedia(s.media), scheduleId: s.id, episode: s.episode, airingAt: s.airingAt });
    }
    if (!d.Page.pageInfo?.hasNextPage) break;
  }
  items.sort((a, b) => a.airingAt - b.airingAt);
  return { items, fetchedAt: new Date().toISOString(), from, to };
}
export function refreshSchedule() {
  if (refreshing) return refreshing;
  refreshing = fetchSchedule().then((s) => { schedule = s; lastError = null; writeDocSoon('anime-schedule.json', s); console.log(`[anime] schedule: ${s.items.length} episodes this week`); return s; })
    .catch((e) => { lastError = e.message; console.warn(`[anime] schedule refresh failed: ${e.message}`); })
    .finally(() => { refreshing = null; });
  return refreshing;
}
export function getSchedule() {
  const now = Math.floor(Date.now() / 1000);
  // Entries in the file that already aired more than a day ago are dropped on read; the refresh will top up the far end.
  const items = (schedule?.items || []).filter((i) => i.airingAt > now - 86400 && (config.anime.adult || !i.adult));
  return { items, fetchedAt: schedule?.fetchedAt || null, error: lastError, stale: !schedule || Date.now() - Date.parse(schedule.fetchedAt) > 2 * config.anime.refreshHours * 3600_000 };
}

// Callers asking for the same thing at the same moment (the calendar, AnimeViewer and the watch detector often do)
// share one AniList request.
const inflight = new Map();
function once(key, make) {
  if (inflight.has(key)) return inflight.get(key);
  const p = make().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

export async function getMedia(id) {
  const hit = mediaCache.get(id);
  if (hit && Date.now() - hit.at < 6 * 3600_000) return hit.media;
  return once(`media:${id}`, async () => {
    const d = await gql(MEDIA_QUERY, { id });
    if (!d.Media) throw Object.assign(new Error('Not found'), { status: 404 });
    const media = shapeMedia(d.Media, { full: true });
    mediaCache.set(id, { at: Date.now(), media });
    if (mediaCache.size > 500) mediaCache.delete(mediaCache.keys().next().value);
    return media;
  });
}

// Banner sources for shows without one (AnimeViewer's wide pictures): the banner, the MAL id (for Kitsu), the
// YouTube trailer and the prequel's or parent's banner. Up to 50 ids in one request.
const artCache = new Map(); // id -> { at, art }
export async function getArtSources(ids) {
  const want = [...new Set(ids)].filter((i) => Number.isInteger(i) && i > 0).slice(0, 50);
  const now = Date.now(), out = {}, missing = [];
  for (const id of want) { const hit = artCache.get(id); if (hit && now - hit.at < 6 * 3600_000) out[id] = hit.art; else missing.push(id); }
  if (missing.length) {
    const d = await once(`art:${missing.join(',')}`, () => gql(ART_QUERY, { ids: missing }));
    for (const m of d.Page?.media || []) {
      const prequel = (m.relations?.edges || []).find((e) => ['PREQUEL', 'PARENT'].includes(e.relationType) && e.node?.type === 'ANIME' && e.node.bannerImage);
      const t = m.trailer?.site === 'youtube' && /^[\w-]{6,20}$/.test(m.trailer.id || '') ? m.trailer.id : '';
      const art = { banner: httpsUrl(m.bannerImage), mal: m.idMal || null, youtube: t, prequelBanner: httpsUrl(prequel?.node.bannerImage) };
      artCache.set(m.id, { at: now, art }); out[m.id] = art;
    }
    while (artCache.size > 2000) artCache.delete(artCache.keys().next().value);
  }
  return out;
}

// Title search across all of AniList (not just the week or the list), so a recommendation can be looked up and added.
export async function searchAnime(q) {
  const key = q.toLowerCase();
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.results;
  return once(`search:${key}`, async () => {
    const d = await gql(SEARCH_QUERY(config.anime.adult), { q });
    const results = (d.Page?.media || []).filter((m) => !m.isAdult || config.anime.adult).map((m) => shapeMedia(m));
    searchCache.set(key, { at: Date.now(), results });
    if (searchCache.size > 200) searchCache.delete(searchCache.keys().next().value);
    return results;
  });
}

// ---- A whole season (for planning the next one) ----
export const SEASONS = ['WINTER', 'SPRING', 'SUMMER', 'FALL'];
const seasonCache = new Map(); // "FALL-2026" -> { at, items }
export async function getSeason(season, year) {
  if (!SEASONS.includes(season) || !Number.isInteger(year) || year < 1960 || year > new Date().getFullYear() + 3) throw Object.assign(new Error('bad season'), { status: 400 });
  const key = `${season}-${year}`, hit = seasonCache.get(key);
  if (hit && Date.now() - hit.at < 6 * 3600_000) return hit.items;
  return once(`season:${key}`, async () => {
    const items = [];
    for (let page = 1; page <= 3; page++) {
      const d = await gql(SEASON_QUERY, { page, season, year });
      for (const m of d.Page?.media || []) items.push(shapeMedia(m));
      if (!d.Page?.pageInfo?.hasNextPage) break;
    }
    seasonCache.set(key, { at: Date.now(), items });
    if (seasonCache.size > 12) seasonCache.delete(seasonCache.keys().next().value);
    return items;
  });
}

// ---- Watch history and stats, from the account's own AniList activity (no local log needed) ----
// "5" is one episode, "3 - 5" is three; finishing a show is logged as "completed" with no number.
export function episodesIn(status, progress) {
  if (/completed/i.test(status || '')) return 1;
  if (!/episode/i.test(status || '')) return 0;
  const m = String(progress || '').match(/(\d+)(?:\s*-\s*(\d+))?/);
  return m ? (m[2] ? Math.max(1, Number(m[2]) - Number(m[1]) + 1) : 1) : 0;
}
const BULK_EPISODES = 26;
export function weekStart(ms) { const d = new Date(ms); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return d.getTime(); } // Monday, local time
export function summariseActivity(activities, now = Date.now(), weeksBack = 12) {
  const weeks = []; const d = new Date(weekStart(now));
  for (let i = 0; i < weeksBack; i++) { weeks.unshift({ start: d.getTime(), episodes: 0, minutes: 0 }); d.setDate(d.getDate() - 7); }
  const byStart = new Map(weeks.map((w) => [w.start, w]));
  const recent = [];
  for (const a of activities) {
    if (!a?.media || !a.createdAt) continue;
    const eps = episodesIn(a.status, a.progress), at = a.createdAt * 1000;
    const w = byStart.get(weekStart(at));
    // One entry covering dozens of episodes is a list edit (catching a long show up), not a week's viewing.
    if (w && eps && eps <= BULK_EPISODES) { w.episodes += eps; w.minutes += eps * (a.media.duration || 24); }
    if (recent.length < 40) recent.push({ at, id: a.media.id, title: a.media.title?.english || a.media.title?.romaji || `#${a.media.id}`, cover: a.media.coverImage?.large || '', status: a.status || '', progress: a.progress || '', episodes: eps });
  }
  return { weeks, recent };
}
let statsCache = null; // { at, version, data }
export async function getStats() {
  const t = token(); if (!t) throw Object.assign(new Error('AniList is not connected'), { status: 401 });
  if (statsCache && statsCache.version === listVersion && Date.now() - statsCache.at < 10 * 60_000) return statsCache.data;
  const totals = (await gql(STATS_QUERY, { id: account.user.id }, t)).User?.statistics?.anime || {};
  const activities = [];
  for (let page = 1; page <= 6; page++) {
    const d = await gql(ACTIVITY_QUERY, { id: account.user.id, page }, t);
    activities.push(...(d.Page?.activities || []));
    // Twelve weeks is all the chart shows; stop once the pages reach further back than that.
    const oldest = activities[activities.length - 1]?.createdAt;
    if (!d.Page?.pageInfo?.hasNextPage || (oldest && oldest * 1000 < Date.now() - 13 * 7 * 86400_000)) break;
  }
  const data = { totals: { titles: totals.count || 0, episodes: totals.episodesWatched || 0, minutes: totals.minutesWatched || 0, meanScore: totals.meanScore || 0 }, ...summariseActivity(activities), at: new Date().toISOString() };
  statsCache = { at: Date.now(), version: listVersion, data };
  return data;
}

// ---- The viewer's account ----
export function accountInfo() {
  const expired = account?.expiresAt ? Date.parse(account.expiresAt) < Date.now() : false;
  return { configured: animeConfigured(), connected: Boolean(account?.accessToken) && !expired, expired, user: account?.user || null, redirectUri: config.anime.redirectUri };
}
const token = () => (account?.accessToken && !(account.expiresAt && Date.parse(account.expiresAt) < Date.now()) ? account.accessToken : null);

export async function getLists({ force = false } = {}) {
  const t = token(); if (!t) return { lists: [], connected: false };
  if (!force && listCache && Date.now() - listCache.at < 10 * 60_000) return { lists: listCache.lists, connected: true, at: listCache.at, version: listCache.version };
  return once('lists', async () => {
    const version = listVersion; // the list as of this write count: a page holding an older one fetches again
    const d = await gql(LIST_QUERY, { userId: account.user.id }, t);
    // score is the owner's own score (out of 10); avg is AniList's average (out of 100), which shapeMedia calls score.
    const lists = (d.MediaListCollection?.lists || []).map((l) => ({
      name: l.name, status: l.status,
      entries: (l.entries || []).filter((e) => e.media && (!e.media.isAdult || config.anime.adult)).map((e) => {
        const m = shapeMedia(e.media);
        return { ...m, avg: m.score, entryId: e.id, status: e.status, progress: e.progress || 0, score: e.score || 0, updatedAt: e.updatedAt || 0 };
      }),
    }));
    listCache = { at: Date.now(), lists, version };
    return { lists, connected: true, at: listCache.at, version };
  });
}
// The Watching and Rewatching shows with full cards, newest activity first.
let watchingCache = null; // { at, version, data }
export async function getWatching({ force = false } = {}) {
  const t = token(); if (!t) return { connected: false, entries: [] };
  if (!force && watchingCache && watchingCache.version === listVersion && Date.now() - watchingCache.at < 5 * 60_000) return watchingCache.data;
  return once('watching', async () => {
    const version = listVersion;
    const d = await gql(WATCHING_QUERY, { userId: account.user.id }, t);
    const entries = [];
    for (const l of d.MediaListCollection?.lists || []) {
      for (const e of l.entries || []) {
        if (e.media && (!e.media.isAdult || config.anime.adult)) entries.push({ ...shapeMedia(e.media, { full: true }), entryId: e.id, status: e.status, progress: e.progress || 0, updatedAt: e.updatedAt || 0 });
      }
    }
    entries.sort((a, b) => b.updatedAt - a.updatedAt);
    const data = { connected: true, entries };
    watchingCache = { at: Date.now(), version, data };
    return data;
  });
}
// After a write: the cached list takes the new progress at once (so the next caller, often another app marking the
// same episode, sees it without a refetch). A status change moves the entry between lists, so the list is fetched again.
function afterSave(mediaId, saved, statusChanged) {
  listVersion++;
  if (!listCache) return;
  if (statusChanged) { listCache = null; return; }
  let found = false;
  for (const l of listCache.lists) for (const e of l.entries) if (e.id === mediaId) { found = true; e.progress = saved.progress ?? e.progress; e.updatedAt = Math.floor(Date.now() / 1000); }
  if (!found) listCache = null; else listCache.version = listVersion;
}
export async function saveEntry({ mediaId, status, progress }) {
  const t = token(); if (!t) throw Object.assign(new Error('AniList is not connected'), { status: 401 });
  const vars = { mediaId };
  if (status) { if (!STATUSES.includes(status)) throw Object.assign(new Error('bad status'), { status: 400 }); vars.status = status; }
  if (progress != null) {
    if (!Number.isSafeInteger(progress) || progress < 0 || progress > 100000) throw Object.assign(new Error('Invalid episode progress'), { status: 400 });
    vars.progress = progress;
  }
  const before = findEntry(mediaId);
  const d = await gql(SAVE_MUTATION, vars, t);
  afterSave(mediaId, d.SaveMediaListEntry || {}, !before || (d.SaveMediaListEntry?.status && d.SaveMediaListEntry.status !== before.status));
  return d.SaveMediaListEntry;
}
export async function removeEntry(entryId) {
  const t = token(); if (!t) throw Object.assign(new Error('AniList is not connected'), { status: 401 });
  const d = await gql(DELETE_MUTATION, { id: entryId }, t);
  listCache = null; listVersion++;
  return d.DeleteMediaListEntry;
}
const findEntry = (mediaId) => { for (const l of listCache?.lists || []) for (const e of l.entries) if (e.id === mediaId && l.status) return e; return null; };

// "This episode was watched", from any app: the watch detector (window titles), AnimeViewer's player (at 85 %) and
// NewsMap's calendar all come here, so the rule is the same everywhere and the second report of an episode is a no-op:
//   - progress only moves up, never down;
//   - the last episode makes the show Completed (unless it already is, or is being rewatched);
//   - a show not on the list, or Planning/Paused/Dropped, becomes Watching.
// Reports for the same show run one after another, so two apps marking the same episode write to AniList once.
const marking = new Map(); // mediaId -> promise
export function markWatched(mediaId, episode) {
  if (!Number.isInteger(mediaId) || mediaId <= 0) return Promise.reject(Object.assign(new Error('bad id'), { status: 400 }));
  if (!Number.isSafeInteger(episode) || episode <= 0 || episode > 100000) return Promise.reject(Object.assign(new Error('Invalid episode'), { status: 400 }));
  const run = (marking.get(mediaId) || Promise.resolve()).catch(() => {}).then(() => markOnce(mediaId, episode));
  marking.set(mediaId, run);
  run.finally(() => { if (marking.get(mediaId) === run) marking.delete(mediaId); }).catch(() => {});
  return run;
}
async function markOnce(mediaId, episode) {
  if (!token()) throw Object.assign(new Error('AniList is not connected'), { status: 409 });
  await getLists();
  const entry = findEntry(mediaId);
  const total = entry?.episodes || (await getMedia(mediaId).catch(() => null))?.episodes || 0;
  const finished = Boolean(total) && episode >= total;
  if (entry && episode <= entry.progress && !(finished && entry.status !== 'COMPLETED' && entry.status !== 'REPEATING')) {
    return { changed: false, progress: entry.progress, status: entry.status, listed: true };
  }
  const status = finished ? 'COMPLETED' : (!entry || ['PLANNING', 'PAUSED', 'DROPPED'].includes(entry.status)) ? 'CURRENT' : undefined;
  const saved = await saveEntry({ mediaId, progress: Math.max(episode, entry?.progress || 0), status });
  return { changed: true, progress: saved?.progress, status: saved?.status, listed: Boolean(entry) };
}
export function disconnect() { account = null; listCache = null; watchingCache = null; listVersion++; fs.promises.unlink(TOKEN_FILE).catch(() => {}); }

// ---- OAuth2 (authorization code; AniList issues year-long tokens and no refresh is needed) ----
const sign = (p) => `${p}.${crypto.createHmac('sha256', stateSecret).update(p).digest('base64url')}`;
const verify = (tok) => { const i = String(tok || '').lastIndexOf('.'); if (i < 0) return null; const p = tok.slice(0, i); return sign(p) === tok ? p : null; };
const cookieOf = (req, name) => { for (const part of String(req.headers.cookie || '').split(';')) { const i = part.indexOf('='); if (i > 0 && part.slice(0, i).trim() === name) { try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return ''; } } } return ''; };
const secure = config.publicUrl.startsWith('https://');
const setCookie = (res, value, maxAge) => res.append('Set-Cookie', `${STATE_COOKIE}=${value}; Path=/auth; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}; Max-Age=${maxAge}`);
const PAGE_CSS = 'body{margin:0;min-height:100vh;display:grid;place-items:center;background:#1b1a18;color:#ece8e1;font:15px/1.5 system-ui,sans-serif}div{max-width:420px;padding:28px;border:1px solid #3a3834;border-radius:12px;background:#22211e}h1{font-size:17px;margin:0 0 8px}p{margin:0 0 14px;color:#b8b2a8}a{color:#d97757}code{background:#2a2926;padding:1px 5px;border-radius:4px}';
const page = (res, status, title, body) => { allowInlineStyle(res, PAGE_CSS); return res.status(status).type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>${PAGE_CSS}</style><div><h1>${title}</h1><p>${body}</p><a href="/#anime">Back to the calendar</a></div>`); };

export function connectStart(req, res) {
  if (!animeConfigured()) return page(res, 503, 'AniList is not configured', 'Set <code>ANILIST_CLIENT_ID</code> and <code>ANILIST_CLIENT_SECRET</code> in <code>.env</code> and restart.');
  const state = crypto.randomBytes(16).toString('hex');
  setCookie(res, sign(state), 600);
  res.redirect(`${AUTHORIZE}?${new URLSearchParams({ client_id: config.anime.clientId, redirect_uri: config.anime.redirectUri, response_type: 'code', state })}`);
}
export async function connectCallback(req, res) {
  const expected = verify(cookieOf(req, STATE_COOKIE));
  setCookie(res, '', 0);
  if (req.query.error) return page(res, 400, 'AniList sign-in cancelled', `AniList said: <code>${String(req.query.error).replace(/[<>&]/g, '')}</code>.`);
  if (!req.query.code || !expected || String(req.query.state || '') !== expected) return page(res, 400, 'Sign-in expired', 'The AniList login did not match this browser session. Start again from the calendar.');
  try {
    const r = await fetch(TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': config.userAgent }, signal: AbortSignal.timeout(20_000),
      body: JSON.stringify({ grant_type: 'authorization_code', client_id: config.anime.clientId, client_secret: config.anime.clientSecret, redirect_uri: config.anime.redirectUri, code: String(req.query.code) }) });
    const tok = await r.json().catch(() => ({}));
    if (!r.ok || !tok.access_token) throw new Error(tok.hint || tok.message || tok.error || `token HTTP ${r.status}`);
    const v = await gql(VIEWER_QUERY, {}, tok.access_token);
    account = { accessToken: tok.access_token, expiresAt: tok.expires_in ? new Date(Date.now() + tok.expires_in * 1000).toISOString() : null, user: { id: v.Viewer.id, name: v.Viewer.name, avatar: v.Viewer.avatar?.medium || '', url: httpsUrl(v.Viewer.siteUrl) } };
    listCache = null;
    writeSecret(TOKEN_FILE, account);
    console.log(`[anime] AniList connected: ${account.user.name}`);
    res.redirect('/#anime');
  } catch (e) {
    console.log(`[anime] AniList callback failed: ${e.message}`);
    page(res, 502, 'AniList sign-in failed', `AniList did not complete the login: <code>${String(e.message).replace(/[<>&]/g, '')}</code>. Check that the app's redirect URL is exactly <code>${config.anime.redirectUri}</code>.`);
  }
}

export function animeStatus() {
  const s = getSchedule();
  return { enabled: animeEnabled(), configured: animeConfigured(), episodes: s.items.length, fetchedAt: s.fetchedAt, error: lastError, account: accountInfo().user?.name || null, watch: watchStatus(),
    anilist: { requests: gate.calls, rateLimited: gate.limited, remaining: gate.remaining, waiting: gate.queue.length, pausedFor: Math.max(0, Math.round((gate.pausedUntil - Date.now()) / 1000)) } };
}

export function startAnime() {
  if (!animeEnabled()) return;
  const tick = () => refreshSchedule();
  if (!schedule || Date.now() - Date.parse(schedule.fetchedAt) > config.anime.refreshHours * 3600_000) setTimeout(tick, 3000);
  setInterval(tick, config.anime.refreshHours * 3600_000).unref();
}
