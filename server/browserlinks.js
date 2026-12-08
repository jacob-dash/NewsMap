// Links to keep, gathered from the tabs open right now in every browser on this PC: the plus button on the anime
// page. A running browser keeps its open tabs in a session file under the user's profile; that file is read as it
// is (never written, so the browser is not disturbed) and only the page each open tab is showing is looked at.
// History, bookmarks, closed tabs and the pages a tab went through before are left out on purpose: the button
// adds what is open, not everything that ever was. Private windows are not written to disk and so are not seen.
// Nothing leaves this machine.
import fs from 'node:fs';
import path from 'node:path';

const LOCAL = process.env.LOCALAPPDATA || '', ROAMING = process.env.APPDATA || '', HOME = process.env.USERPROFILE || '';
const MAX_FILE = 400 * 1024 * 1024;
const dirs = (p) => { try { return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(p, d.name)); } catch { return []; } };
const files = (p) => { try { return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => path.join(p, d.name)); } catch { return []; } };
const has = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

const CHROMIUM = [['Chrome', LOCAL, 'Google/Chrome/User Data'], ['Chrome Beta', LOCAL, 'Google/Chrome Beta/User Data'], ['Edge', LOCAL, 'Microsoft/Edge/User Data'], ['Brave', LOCAL, 'BraveSoftware/Brave-Browser/User Data'],
  ['Vivaldi', LOCAL, 'Vivaldi/User Data'], ['Chromium', LOCAL, 'Chromium/User Data'], ['Thorium', LOCAL, 'Thorium/User Data'], ['Yandex', LOCAL, 'Yandex/YandexBrowser/User Data'], ['Opera', ROAMING, 'Opera Software']];
const NAMES = { firefox: 'Firefox', librewolf: 'LibreWolf', mullvadbrowser: 'Mullvad Browser', waterfox: 'Waterfox', zen: 'Zen', floorp: 'Floorp', torbrowser: 'Tor Browser' };

// Every profile of a browser that is running now: [browser name, 'chromium' | 'firefox', session files to try].
export function browserProfiles() {
  const out = [];
  for (const [name, root, rel] of CHROMIUM) {
    if (!root) continue;
    const base = path.join(root, rel);
    for (const dir of dirs(base)) {
      // Chromium holds "lockfile" for as long as it runs and Windows removes it when it stops, crash or not.
      if (!has(path.join(base, 'lockfile')) && !has(path.join(dir, 'lockfile'))) continue;
      // Session_<time> is the open windows (Tabs_<time> is the recently closed list), newest first. The browser
      // keeps the one it is writing closed to everyone else and starts a new one every few minutes of use, so
      // the newest that can be read is the open tabs as they were at that last changeover.
      const live = files(path.join(dir, 'Sessions')).filter((f) => /^Session_\d+$/.test(path.basename(f)))
        .sort((x, y) => y.length - x.length || (x < y ? 1 : -1));
      if (live.length) out.push([name, 'chromium', live]);
    }
  }
  // Firefox and everything built on it keeps the same layout under its own folder name.
  const fox = [];
  for (const vendor of dirs(ROAMING)) for (const base of [vendor, ...dirs(vendor)]) for (const profile of dirs(path.join(base, 'Profiles'))) fox.push([path.basename(base), profile]);
  for (const base of [path.join(HOME, 'Desktop'), LOCAL]) for (const app of dirs(base)) fox.push([path.basename(app).replace(/\s+/g, ''), path.join(app, 'Browser/TorBrowser/Data/Browser/profile.default')]);
  for (const [folder, profile] of fox) {
    // recovery.jsonlz4 is there only while the browser runs; a clean exit replaces it with sessionstore.jsonlz4.
    const live = path.join(profile, 'sessionstore-backups', 'recovery.jsonlz4');
    if (has(live)) out.push([NAMES[folder.toLowerCase()] || folder, 'firefox', [live]]);
  }
  return out;
}

// Firefox writes its open tabs as "mozLz40\0" + size + one LZ4 block.
export function mozLz4(buf) {
  if (buf.length < 12 || buf.toString('latin1', 0, 8) !== 'mozLz40\0') return buf;
  const size = buf.readUInt32LE(8); if (size > MAX_FILE) return buf;
  const out = Buffer.allocUnsafe(size); let i = 12, o = 0;
  try {
    while (i < buf.length && o < size) {
      const token = buf[i++]; let lit = token >> 4;
      if (lit === 15) { let b; do { b = buf[i++]; lit += b; } while (b === 255); }
      buf.copy(out, o, i, i + lit); i += lit; o += lit;
      if (i >= buf.length) break;
      const offset = buf[i] | (buf[i + 1] << 8); i += 2; if (!offset) break;
      let len = (token & 15) + 4;
      if ((token & 15) === 15) { let b; do { b = buf[i++]; len += b; } while (b === 255); }
      for (let k = 0; k < len && o < size; k++, o++) out[o] = out[o - offset];
    }
  } catch { /* a cut-off file: use what was read */ }
  return out.subarray(0, o);
}

// The address each open tab is showing, from a Chromium session file: "SNSS", a version, then a log of commands
// (two bytes of length, one of kind, the rest its data) that is replayed here the way the browser replays it.
export function chromiumOpenTabs(buf) {
  if (buf.length < 8 || buf.toString('latin1', 0, 4) !== 'SNSS') return [];
  const tabs = new Map(), shut = new Set();
  const tab = (id) => { let t = tabs.get(id); if (!t) tabs.set(id, t = { win: null, at: -1, navs: new Map() }); return t; };
  const shift = (t, keep) => { const next = new Map(); for (const [i, url] of t.navs) { const j = keep(i); if (j >= 0) next.set(j, url); } t.navs = next; };
  for (let i = 8; i + 3 <= buf.length;) {
    const size = buf.readUInt16LE(i), kind = buf[i + 2], p = i + 3, end = i + 2 + size;
    if (!size || end > buf.length) break;
    i = end;
    const int = (n) => (p + n * 4 + 4 <= end ? buf.readInt32LE(p + n * 4) : 0);
    if (kind === 0) tab(int(1)).win = int(0); // tab placed in a window
    else if (kind === 6 && p + 16 <= end) { // a page in a tab's back/forward list: tab, position, address
      const len = int(3); if (len > 0 && p + 16 + len <= end) tab(int(1)).navs.set(int(2), buf.toString('utf8', p + 16, p + 16 + len));
    } else if (kind === 7) tab(int(0)).at = int(1); // which of those pages the tab is on
    else if (kind === 5) { const t = tab(int(0)), from = int(1); shift(t, (n) => (n < from ? n : -1)); }
    else if (kind === 11) { const t = tab(int(0)), cut = int(1); t.at = Math.max(-1, t.at - cut); shift(t, (n) => n - cut); }
    else if (kind === 24) {
      const t = tab(int(0)), from = int(1), cut = int(2);
      if (t.at >= from + cut) t.at -= cut; else if (t.at >= from) t.at = from - 1;
      shift(t, (n) => (n < from ? n : n < from + cut ? -1 : n - cut));
    } else if (kind === 16) tabs.delete(int(0)); // tab closed
    else if (kind === 17) shut.add(int(0)); // window closed
  }
  const out = [];
  for (const t of tabs.values()) {
    if (shut.has(t.win) || !t.navs.size) continue;
    out.push(t.navs.get(t.at) ?? t.navs.get(Math.max(...t.navs.keys())));
  }
  return out;
}

// The same from a Firefox session: each tab lists its pages and says which one it is on (counted from 1).
export function firefoxOpenTabs(buf) {
  let state; try { state = JSON.parse(mozLz4(buf).toString('utf8')); } catch { return []; }
  const out = [];
  for (const win of Array.isArray(state?.windows) ? state.windows : []) for (const t of Array.isArray(win?.tabs) ? win.tabs : []) {
    const list = Array.isArray(t?.entries) ? t.entries : [], url = (list[(t.index || list.length) - 1] || list[list.length - 1])?.url;
    if (typeof url === 'string') out.push(url);
  }
  return out;
}

const GALLERY = /nhentai\.(?:net|to|xxx)\/g\/(\d{1,8})(?!\d)/;
const VIDEO = /^https?:\/\/(?:www\.)?xvideos\.(?:com|es|red)\/(video[.\w]{3,24})\/([\w\-.%]{0,160})/;

export function collectBrowserLinks() {
  const galleries = new Set(), videos = new Map(), browsers = new Map();
  for (const [name, kind, list] of browserProfiles()) {
    const mine = browsers.get(name) || { name, galleries: new Set(), videos: new Set() }; browsers.set(name, mine);
    let urls = [];
    for (const file of list) {
      try { if (fs.statSync(file).size > MAX_FILE) continue; const raw = fs.readFileSync(file); urls = kind === 'firefox' ? firefoxOpenTabs(raw) : chromiumOpenTabs(raw); break; } catch { /* in use by the browser: try the one before */ }
    }
    for (const url of urls) {
      const g = GALLERY.exec(url), v = VIDEO.exec(url);
      if (g) { galleries.add(g[1]); mine.galleries.add(g[1]); }
      if (v) { if (!videos.has(v[1])) videos.set(v[1], `https://www.xvideos.com/${v[1]}/${v[2]}`); mine.videos.add(v[1]); }
    }
  }
  return { galleries: [...galleries], videos: [...videos.values()],
    browsers: [...browsers.values()].map((b) => ({ name: b.name, galleries: b.galleries.size, videos: b.videos.size })) };
}
