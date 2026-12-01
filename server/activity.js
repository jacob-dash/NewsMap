// The activity log: while NewsMap runs, one timestamped line is appended to activity.log in a dedicated private
// GitHub repo, committed and pushed, at random intervals of 4 to 16 hours (a fresh random delay is drawn after
// every entry). The repo lives in its own clone outside
// this project (%LOCALAPPDATA%\NewsMap\activity-log by default) and every git command is pinned to that clone
// after checking that it really is that repo, so NewsMap's own repo and the other project repos are never touched.
// The author is the global git user.name/user.email (the address linked to the GitHub account); credentials are
// whatever the machine already has (Git Credential Manager, then the gh CLI) and nothing is stored here.
// The time of the next entry is saved (inside the clone's .git folder, so it is never committed) and a restart
// simply waits for it, so restarts do not add commits; while NewsMap is off nothing runs, and an entry that came
// due in the meantime is written once on the next start. Offline or any other failure is one log line and a retry in half an hour. The timer is unref'd and dies with NewsMap.
// ACTIVITY_LOG=false turns it off; ACTIVITY_REPO (owner/name) and ACTIVITY_DIR override the defaults. No Claude tokens.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import dotenv from 'dotenv';
import { ROOT } from './config.js';

const HOUR = 3600_000;
const MIN_GAP_MS = 4 * HOUR;
const MAX_GAP_MS = 16 * HOUR;
const RETRY_MS = 30 * 60_000;
const FILE = 'activity.log';
const DIR = path.resolve((process.env.ACTIVITY_DIR || '').trim() || path.join(process.env.LOCALAPPDATA || os.homedir(), 'NewsMap', 'activity-log'));
const NEXT_FILE = path.join(DIR, '.git', 'newsmap-next-run');
const nextGap = () => MIN_GAP_MS + Math.floor(Math.random() * (MAX_GAP_MS - MIN_GAP_MS));
// When the next entry is due: the saved time, provided it is 4 to 16 hours after the last entry. A missing or
// implausible value (first run, clock change, hand edit) falls back to the shortest gap after the last entry.
function dueAt(last) {
  let at = NaN;
  try { at = Number(fs.readFileSync(NEXT_FILE, 'utf8').trim()); } catch { /* not saved yet */ }
  return Number.isFinite(at) && at >= last + MIN_GAP_MS - 60_000 && at <= last + MAX_GAP_MS + 60_000 ? at : last + MIN_GAP_MS;
}
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
let timer = null, repo = (process.env.ACTIVITY_REPO || '').trim();

// The ordinary user environment minus everything from NewsMap's .env, and with every interactive prompt disabled:
// a missing credential is a failed run, never a login window.
function childEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GH_PROMPT_DISABLED: '1' };
  try { for (const k of Object.keys(dotenv.parse(fs.readFileSync(path.join(ROOT, '.env'))))) delete env[k]; } catch { /* no .env */ }
  return env;
}

const run = (cmd, args, cwd) => new Promise((resolve, reject) => {
  execFile(cmd, args, { cwd, env: childEnv(), windowsHide: true, timeout: 90_000 }, (e, out, err) => {
    if (!e) return resolve(String(out).trim());
    const line = String(err || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean).pop();
    reject(new Error(`${cmd} ${args.find((a) => !a.startsWith('-') && !a.includes('=') && !same(a, DIR)) || ''}: ${line || e.code || e.message}`));
  });
});
// The gh helper is added after the configured ones, so the Credential Manager is asked first.
const GIT_BASE = ['-c', 'credential.helper=!gh auth git-credential', '-c', 'core.autocrlf=false'];
const git = (...args) => run('git', [...GIT_BASE, '-C', DIR, ...args]);

async function repoName() {
  if (!repo) repo = `${await run('gh', ['api', 'user', '--jq', '.login'])}/activity-log`;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`bad ACTIVITY_REPO "${repo}"`);
  return repo;
}

// Makes sure DIR is a clone of the activity repo and nothing else. First run: the private repo is created (with a
// README, so it has a default branch) when it does not exist yet, then cloned.
async function ensureClone() {
  if (same(DIR, ROOT) || !path.relative(ROOT, DIR).startsWith('..')) throw new Error('ACTIVITY_DIR must be outside the NewsMap folder');
  if (!fs.existsSync(path.join(DIR, '.git'))) {
    const name = await repoName();
    if (fs.existsSync(DIR) && fs.readdirSync(DIR).length) throw new Error(`${DIR} exists and is not a clone`);
    const exists = await run('gh', ['repo', 'view', name, '--json', 'visibility', '--jq', '.visibility']).catch(() => null);
    if (exists === null) {
      await run('gh', ['repo', 'create', name, '--private', '--add-readme', '--description', 'Activity log']);
      console.log(`[activity] created private repo ${name}`);
    } else if (exists !== 'PRIVATE') throw new Error(`${name} exists but is ${exists.toLowerCase()}, not private`);
    fs.mkdirSync(path.dirname(DIR), { recursive: true });
    await run('git', [...GIT_BASE, 'clone', '--quiet', `https://github.com/${name}.git`, DIR]);
    console.log(`[activity] cloned ${name} to ${DIR}`);
  }
  const top = await git('rev-parse', '--show-toplevel');
  if (!same(top, DIR)) throw new Error(`${DIR} is inside another repo (${top}); refusing`);
  const origin = (await git('remote', 'get-url', 'origin')).replace(/\.git$/, '').toLowerCase();
  const want = repo ? repo.toLowerCase() : 'activity-log';
  if (!origin.startsWith('https://github.com/') || !origin.endsWith(`/${want.split('/').pop()}`) || (repo && !origin.endsWith(`/${want}`))) throw new Error(`${DIR} points at ${origin}; refusing`);
}

async function tick() {
  let next = RETRY_MS;
  try {
    await ensureClone();
    const last = (Number(await git('log', '-1', '--format=%ct', '--', FILE)) || 0) * 1000;
    const due = dueAt(last);
    if (Date.now() < due) {
      // Not due yet. If the last entry never reached GitHub (the push failed last time), send it now.
      if (Number(await git('rev-list', '--count', '@{u}..HEAD')) > 0) {
        await git('push', '--quiet');
        console.log('[activity] pushed the entry that was waiting');
      } else console.log(`[activity] last entry ${((Date.now() - last) / HOUR).toFixed(1)}h ago, next due ${new Date(due).toISOString().slice(0, 16)}Z; skipping`);
      next = Math.max(60_000, due - Date.now());
    } else {
      await git('pull', '--ff-only', '--quiet'); // also the offline check: nothing is committed when this fails
      // The global git identity, or else (a Windows user with no .gitconfig) the author of the repo's last commit.
      const name = await run('git', ['config', '--global', 'user.name']).catch(() => '') || await git('log', '-1', '--format=%an').catch(() => '');
      const email = await run('git', ['config', '--global', 'user.email']).catch(() => '') || await git('log', '-1', '--format=%ae').catch(() => '');
      if (!email) throw new Error('no git user.email (global or from the last commit)');
      const stamp = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
      fs.appendFileSync(path.join(DIR, FILE), `${stamp} newsmap running\n`);
      await git('add', '--', FILE);
      await git('-c', `user.name=${name || email.split('@')[0]}`, '-c', `user.email=${email}`, 'commit', '--quiet', '-m', `log: ${stamp.slice(0, 16).replace('T', ' ')} UTC`, '--', FILE);
      // A fresh random delay for the next entry, saved before the push: if the push fails the entry stays
      // committed and the half-hour retry above sends it without writing another.
      const gap = nextGap();
      fs.writeFileSync(NEXT_FILE, String(Date.now() + gap));
      await git('push', '--quiet');
      next = gap;
      console.log(`[activity] logged and pushed ${stamp}`);
    }
  } catch (e) { console.warn(`[activity] skipped: ${e.message}`); }
  console.log(`[activity] next check in ${next < HOUR ? `${Math.round(next / 60_000)} min` : `${(next / HOUR).toFixed(1)} h`}`);
  timer = setTimeout(tick, next);
  timer.unref();
}

export function startActivity() {
  if (process.env.ACTIVITY_LOG === 'false' || timer) return;
  // A short wait so the network is up after a boot and a quick restart does nothing at all.
  timer = setTimeout(tick, 90_000);
  timer.unref();
}

export function stopActivity() {
  clearTimeout(timer);
  timer = null;
}
