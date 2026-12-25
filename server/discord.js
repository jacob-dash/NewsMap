// Nova's Discord bridge is a separate program that puts her in a Discord call: nova-bridge.exe, a Rust program built
// from the discord folder of NOVA_DIR (its build.bat) into %LOCALAPPDATA%\waifu\discord-bridge, which starts
// bridge.mjs from that folder with Node only for the length of a call. Where the .exe has not been built,
// bridge.mjs is run as the whole bridge, as it was before there was one. NewsMap only keeps it running: started with no window at any point, stopped again when NewsMap
// quits (here on a normal exit; scripts/stop-services.ps1 covers a forced one), and never doubled: a copy that is
// already running, however it was started, is left as it is. The bridge keeps its own log, bridge.log in
// %LOCALAPPDATA%\waifu\discord-bridge, and that stays the one place to read. Its token and settings are in
// %LOCALAPPDATA%\waifu\discord.env; this file reads only whether they are filled in, never logs them, and passes
// nothing from NewsMap's own .env on. DISCORD_BRIDGE_AUTOSTART=false leaves the bridge alone; DISCORD_BRIDGE_DIR
// overrides the folder. No Claude tokens here.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFile } from 'node:child_process';
import dotenv from 'dotenv';
import { config, DATA_DIR, ROOT } from './config.js';
import { writeFileAtomicSync } from './util.js';
import { takeLock, dropLock, alive } from './pidlock.js';
import { Supervisor } from './supervisor.js';

const DIR = (process.env.DISCORD_BRIDGE_DIR || '').trim() || (config.nova.dir ? path.join(config.nova.dir, 'discord') : '');
const ENABLED = (process.env.DISCORD_BRIDGE_AUTOSTART ?? 'true') !== 'false' && Boolean(DIR);
const SCRIPT = path.join(DIR, 'bridge.mjs');
// The same places bridge.mjs itself uses.
const HOME = path.join(process.env.LOCALAPPDATA || os.homedir(), 'waifu');
const WORK = path.join(HOME, 'discord-bridge');
const ENV_FILE = path.join(HOME, 'discord.env');
const LOG_FILE = path.join(WORK, 'bridge.log');
const EXE = path.join(WORK, 'nova-bridge.exe'); // the bridge itself, once built
const LOCK = path.join(WORK, 'bridge.pid'); // written by the bridge: whichever copy is running
const PID_FILE = path.join(DATA_DIR, 'discord.pid'); // written here: the copy NewsMap started
const START_LOCK = `${PID_FILE}.starting`; // held by the NewsMap that is starting the bridge, for those few moments
// child: the copy this process started. adopted: a copy an earlier NewsMap started that is still up.
// foreign: a copy somebody else started (run.bat, a terminal); watched so no second one starts, never stopped.
let child = null, adopted = 0, foreign = 0, polls = 0, said = '', lastError = '', startedAt = null;

// The shared policy; its alert only goes to the log, since the bridge is what would deliver it.
const sup = new Supervisor({ name: 'The Discord bridge', stableMs: 60_000, alert: () => console.warn('[discord] keeps crashing: restarts paused') });
const readNum = (file) => { try { const n = Number(fs.readFileSync(file, 'utf8').trim()); return Number.isInteger(n) && n > 0 ? n : 0; } catch { return 0; } };
// Only while the file still names that copy: a second NewsMap's bridge that gave up at once (the running bridge holds
// bridge.pid) used to remove the file of the copy that is running.
const dropPid = (pid) => { if (pid && readNum(PID_FILE) === pid) { try { fs.unlinkSync(PID_FILE); } catch { /* already gone */ } } };
const clock = () => new Date().toTimeString().slice(0, 8);
// One line per change of state, not one per check.
const say = (text, warn = false) => { if (text !== said) { said = text; (warn ? console.warn : console.log)(`[discord] ${text}`); } };

// The process ids of every running bridge (its test modes and its call helper do not count), or null when the list could not be
// read, in which case nothing is started, so a failed check can never produce a second copy.
const scan = () => new Promise((resolve) => {
  if (process.platform !== 'win32') { const pid = readNum(LOCK); resolve(pid && alive(pid) ? [pid] : []); return; }
  const ps = `(@(Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='nova-bridge.exe'" -ErrorAction Stop | Where-Object { ($_.Name -eq 'nova-bridge.exe' -or $_.CommandLine -match 'bridge\\.mjs') -and $_.CommandLine -notmatch '--(selftest|vadtest|leavetest|voicetest|splittest|helper)' } | ForEach-Object { $_.ProcessId }) -join ',') + ';'`;
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 30_000 }, (e, out) => {
    const text = String(out).trim();
    resolve(e || !/^[\d,]*;$/.test(text) ? null : text.slice(0, -1).split(',').filter(Boolean).map(Number));
  });
});

// Why the bridge cannot be started yet, or '' when it can. The bridge would say the same and exit, but nobody
// would see it: what it prints before it opens its log goes nowhere when there is no window.
function problem() {
  if (!fs.existsSync(SCRIPT)) return `${SCRIPT} is missing`;
  if (!fs.existsSync(path.join(WORK, 'node_modules'))) return `its packages are not installed; run ${path.join(DIR, 'run.bat')} once`;
  let set;
  try { set = dotenv.parse(fs.readFileSync(ENV_FILE)); } catch { return `${ENV_FILE} is missing; run ${path.join(DIR, 'run.bat')} once and fill it in`; }
  if (/^(|0|false|no|off)$/i.test((set.DISCORD_ENABLED || '').trim())) return `switched off (DISCORD_ENABLED in ${ENV_FILE})`;
  // Either account will do: the bot she is written to on, or the user account she takes calls on.
  if (!((set.DISCORD_TOKEN || '').trim() || (set.DISCORD_BOT_TOKEN || '').trim()) || !/^\d{15,22}$/.test((set.DISCORD_OWNER_ID || '').trim())) return `DISCORD_BOT_TOKEN (or DISCORD_TOKEN) or DISCORD_OWNER_ID is not filled in in ${ENV_FILE}`;
  return '';
}

// The bridge is only a client of Nova and gives up at once without her, so it is started after her port answers.
const novaUp = () => new Promise((resolve) => {
  let where = { host: '127.0.0.1', port: 8777 };
  try { const j = JSON.parse(fs.readFileSync(path.join(path.dirname(DIR), 'config.json'), 'utf8')); where = { host: String(j.host || where.host), port: Number(j.port) || where.port }; } catch { /* her defaults */ }
  const s = net.connect(where);
  s.setTimeout(1500);
  s.once('connect', () => { s.destroy(); resolve(true); });
  s.once('timeout', () => { s.destroy(); resolve(false); });
  s.once('error', () => resolve(false));
});

// The ordinary user environment, minus everything NewsMap loaded from its own .env (keys, session secret) and
// minus the two switches above, which the bridge would otherwise read as settings of its own.
function childEnv() {
  const env = { ...process.env };
  try { for (const k of Object.keys(dotenv.parse(fs.readFileSync(path.join(ROOT, '.env'))))) delete env[k]; } catch { /* no .env */ }
  delete env.NM_QUIET_STDOUT; delete env.DISCORD_BRIDGE_AUTOSTART; delete env.DISCORD_BRIDGE_DIR;
  return env;
}

async function launch() {
  const again = (ms) => setTimeout(launch, ms).unref();
  if (child) return;
  // A copy that is already known: a cheap look is enough most of the time, with a full check every tenth time
  // in case its process id has since been given to something else.
  const known = adopted || foreign;
  if (known && ++polls % 10 && alive(known) && readNum(LOCK) === known) return again(30_000);
  // Nothing known: the cheap reasons not to start come before the process scan (a PowerShell child), which otherwise
  // ran every minute while the bridge was switched off and every 10 s while Nova was down.
  if (!known) {
    const why = problem();
    if (why) { lastError = why; say(`not started: ${why}`, true); return again(60_000); }
    if (!await novaUp()) { say('waiting for Nova before starting the bridge'); return again(10_000); }
    if (child) return;
  }
  const before = readNum(PID_FILE);
  const found = await scan();
  if (child) return;
  if (found === null) { say('could not list processes; not starting the bridge', true); return again(60_000); }
  if (found.length) {
    const mine = readNum(PID_FILE);
    adopted = found.includes(mine) ? mine : 0;
    foreign = adopted ? 0 : found[0];
    if (!adopted && mine) dropPid(mine);
    say(adopted ? `already running (PID ${adopted}, started by an earlier NewsMap); keeping it` : `already running (PID ${foreign}, not started by NewsMap); leaving it alone`);
    return again(30_000);
  }
  adopted = 0; foreign = 0; polls = 0;
  const why = problem();
  if (why) { lastError = why; say(`not started: ${why}`, true); return again(60_000); }
  if (!await novaUp()) { say('waiting for Nova before starting the bridge'); return again(10_000); }
  if (child) return;
  if (!sup.mayStart()) { lastError = 'it keeps crashing; restarts are paused for a while'; return again(60_000); }
  // Two NewsMaps starting at the same moment both got this far: the process list (about a second to read) held no
  // bridge for either, and both started one. Only one can take discord.pid.starting, held from here until
  // discord.pid is written; a copy that wrote discord.pid since the list was read is found by reading it once more,
  // and the next look at the process list adopts its bridge.
  try { if (!takeLock(START_LOCK, { staleMs: 120_000 })) return again(5_000); } catch { /* no lock to be had (data folder not writable): start it as before */ }
  try { return startIt(before, again); } finally { dropLock(START_LOCK); }
}
function startIt(before, again) {
  const now = readNum(PID_FILE);
  if (now && now !== before && alive(now)) return again(5_000);
  let fd;
  try {
    // The bridge moves a large log aside when it starts; done here first, so the file opened below stays the log.
    try { if (fs.statSync(LOG_FILE).size > 512e3) fs.renameSync(LOG_FILE, `${LOG_FILE}.old`); } catch { /* no log yet */ }
    fd = fs.openSync(LOG_FILE, 'a');
    fs.writeSync(fd, `${clock()} ---- started by NewsMap, with no window ----\n`);
  } catch (e) { lastError = `cannot open ${LOG_FILE}: ${e.message}`; say(lastError, true); return again(60_000); }
  // windowsHide gives the bridge a console that is never shown, and what it starts in turn (ffmpeg, the speech
  // recogniser, its hidden browser) shares that one, so no window appears for any of them either. The bridge
  // writes each line of its log itself, so its ordinary output is dropped; only what Node prints when it
  // crashes goes to the log from here.
  const began = Date.now();
  // The Rust bridge is told where its folder is and which Node to start for a call; both read as its settings.
  const rust = fs.existsSync(EXE);
  const program = rust ? EXE : process.execPath;
  const c = spawn(program, rust ? [] : [SCRIPT], { cwd: DIR, env: { ...childEnv(), NOVA_DISCORD_DIR: DIR, DISCORD_NODE: process.execPath }, windowsHide: true, stdio: ['ignore', 'ignore', fd] });
  fs.closeSync(fd);
  child = c; startedAt = new Date(began).toISOString(); sup.started(began);
  const ended = (text) => {
    if (child !== c) return;
    child = null; dropPid(c.pid);
    // A bridge that keeps giving up at once (Discord refusing the token, say) is retried more and more slowly.
    const wait = sup.exited() / 1000;
    lastError = `${text} after ${Math.round((Date.now() - began) / 1000)} s`;
    say(`${lastError}; see ${LOG_FILE}; trying again in ${wait} s`, true);
    again(wait * 1000);
  };
  c.once('error', (e) => ended(`cannot start ${program}: ${e.code || e.message}`));
  c.once('exit', (code) => ended(`the bridge stopped (${code})`));
  if (c.pid) {
    try { writeFileAtomicSync(PID_FILE, String(c.pid)); } catch { /* it still runs; only the hand-over to a later NewsMap is lost */ }
    lastError = '';
    say(`started (PID ${c.pid}), no window, log ${LOG_FILE}`);
  }
}

// Ends the copy NewsMap started, with everything it started in turn. A copy started by hand is not touched.
function stop() {
  const pid = child?.pid || adopted;
  child = null; adopted = 0;
  if (!pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 10_000 });
  else { try { process.kill(pid); } catch { /* already gone */ } }
  dropPid(pid);
  // Ended this way the bridge cannot clear its own lock.
  if (readNum(LOCK) === pid) { try { fs.unlinkSync(LOCK); } catch { /* already gone */ } }
}

// `leave`: no exit hook that stops it (the keeper, which on Windows takes it along anyway when it ends).
export function startDiscord({ leave = false } = {}) {
  if (!ENABLED) return;
  if (leave) { launch(); return; }
  process.once('exit', stop);
  // Closing the console NewsMap runs in arrives as SIGHUP; turn it into an ordinary exit so the line above runs.
  process.once('SIGHUP', () => process.exit(129));
  launch();
}
export const discordStatus = () => ({ enabled: ENABLED, running: Boolean(child || adopted || foreign), managed: Boolean(child || adopted), pid: child?.pid || adopted || foreign || null, startedAt, log: LOG_FILE, lastError });
