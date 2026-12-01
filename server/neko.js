// Opens an anime on 0neko in LibreWolf, on the PC NewsMap runs on. The page only sends an AniList id (and maybe an
// episode or a title); the address is built here, so this can never be made to launch anything else.
// LIBREWOLF_PATH overrides where librewolf.exe is looked for. No Claude tokens.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const NEKO = 'https://beta.0neko.cc';
// 0neko keys its pages by AniList id: /series/<id> is the show, /watch/<id>/<episode> plays one episode. Without a
// usable id the title search is the fallback. (0neko.cc redirects to beta.0neko.cc but drops the path.)
export function nekoUrl({ id, episode, title } = {}) {
  if (Number.isInteger(id) && id > 0) return Number.isInteger(episode) && episode > 0 ? `${NEKO}/watch/${id}/${episode}` : `${NEKO}/series/${id}`;
  const q = String(title || '').trim().slice(0, 200);
  return q ? `${NEKO}/search?q=${encodeURIComponent(q)}` : null;
}

export function findLibreWolf(env = process.env, exists = fs.existsSync) {
  const dirs = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA, env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')].filter(Boolean);
  const candidates = [(env.LIBREWOLF_PATH || '').trim(), ...dirs.map((d) => path.join(d, 'LibreWolf', 'librewolf.exe'))].filter(Boolean);
  return candidates.find((p) => exists(p)) || null;
}

// The ordinary user environment a browser needs, and nothing NewsMap loaded from its own .env (keys, secrets).
function childEnv() {
  const env = {};
  for (const k of ['PATH', 'PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'windir', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE', 'USERNAME', 'APPDATA', 'LOCALAPPDATA', 'HOME', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData']) if (process.env[k]) env[k] = process.env[k];
  return env;
}

// Resolves { opened, url, reason? }. opened:false leaves it to the page to open the address itself.
export function openInLibreWolf(target) {
  const url = nekoUrl(target);
  if (!url) return Promise.resolve({ opened: false, url: null, reason: 'nothing to open' });
  if (process.platform !== 'win32') return Promise.resolve({ opened: false, url, reason: 'Windows only' });
  const exe = findLibreWolf();
  if (!exe) return Promise.resolve({ opened: false, url, reason: 'LibreWolf not found' });
  return new Promise((resolve) => {
    // Detached with nothing inherited, so the browser outlives NewsMap. -new-tab joins a running LibreWolf.
    const c = spawn(exe, ['-new-tab', url], { env: childEnv(), detached: true, stdio: 'ignore' });
    c.once('error', (e) => { console.warn(`[neko] cannot start ${exe}: ${e.code || e.message}`); resolve({ opened: false, url, reason: 'LibreWolf did not start' }); });
    c.once('spawn', () => { c.unref(); resolve({ opened: true, url }); });
  });
}
