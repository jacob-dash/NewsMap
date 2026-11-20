// Links to keep, gathered from every browser on this PC: the plus button on the anime page. Each browser keeps its
// history, bookmarks and open tabs in files under the user's profile; those files are read as they are (never
// written, never opened as a database, so a running browser is not disturbed) and searched for the two kinds of
// address the vault archives. Nothing else in them is looked at, and nothing leaves this machine.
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

// Every browser profile found: [browser name, the files in it worth reading].
export function browserProfiles() {
  const out = [];
  for (const [name, root, rel] of CHROMIUM) {
    if (!root) continue;
    for (const dir of dirs(path.join(root, rel))) {
      if (!has(path.join(dir, 'History')) && !has(path.join(dir, 'Bookmarks'))) continue;
      out.push([name, [path.join(dir, 'History'), path.join(dir, 'History-wal'), path.join(dir, 'Bookmarks'), ...files(path.join(dir, 'Sessions'))]]);
    }
  }
  // Firefox and everything built on it keeps the same layout under its own folder name.
  const fox = [];
  for (const vendor of dirs(ROAMING)) for (const base of [vendor, ...dirs(vendor)]) for (const profile of dirs(path.join(base, 'Profiles'))) if (has(path.join(profile, 'places.sqlite'))) fox.push([path.basename(base), profile]);
  for (const base of [path.join(HOME, 'Desktop'), LOCAL]) for (const app of dirs(base)) { const p = path.join(app, 'Browser/TorBrowser/Data/Browser/profile.default'); if (has(path.join(p, 'places.sqlite'))) fox.push([path.basename(app).replace(/\s+/g, ''), p]); }
  for (const [folder, profile] of fox) {
    out.push([NAMES[folder.toLowerCase()] || folder, [path.join(profile, 'places.sqlite'), path.join(profile, 'places.sqlite-wal'), path.join(profile, 'sessionstore.jsonlz4'), ...files(path.join(profile, 'sessionstore-backups'))]]);
  }
  return out;
}

// Firefox writes its open tabs as "mozLz40\0" + size + one LZ4 block.
function mozLz4(buf) {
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

const GALLERY = /nhentai\.(?:net|to|xxx)\/g\/(\d{1,8})(?!\d)/g;
const VIDEO = /https?:\/\/(?:www\.)?xvideos\.(?:com|es|red)\/(video[.\w]{3,24})\/([\w\-.%]{0,160})/g;

export function collectBrowserLinks() {
  const galleries = new Set(), videos = new Map(), browsers = new Map();
  for (const [name, list] of browserProfiles()) {
    const mine = browsers.get(name) || { name, galleries: new Set(), videos: new Set() }; browsers.set(name, mine);
    for (const file of list) {
      let text;
      try { if (fs.statSync(file).size > MAX_FILE) continue; const raw = fs.readFileSync(file); text = (file.endsWith('lz4') ? mozLz4(raw) : raw).toString('latin1'); } catch { continue; }
      for (const m of text.matchAll(GALLERY)) { galleries.add(m[1]); mine.galleries.add(m[1]); }
      // Session files store addresses with escaped slashes; history stores them plainly.
      for (const m of (text.includes('xvideos') ? text.replace(/\\\//g, '/') : '').matchAll(VIDEO)) { if (!videos.has(m[1])) videos.set(m[1], `https://www.xvideos.com/${m[1]}/${m[2]}`); mine.videos.add(m[1]); }
    }
  }
  return { galleries: [...galleries], videos: [...videos.values()],
    browsers: [...browsers.values()].map((b) => ({ name: b.name, galleries: b.galleries.size, videos: b.videos.size })) };
}
