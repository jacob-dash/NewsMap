// Rings the owner on Discord, the way Nova rings for a reminder: her bridge (the discord folder of NOVA_DIR) reads its
// list of reminders every few seconds, posts one that is due in the owner's DM, rings that DM, says it when the owner
// picks up, and leaves. So a call is one reminder that is due now, added to that list. The bridge rings nobody but the owner.
//
// Only huge.js uses this. callOwner() takes no text, just what kind of event it is and which countries, and says it in
// fixed words, so nothing from a headline is ever spoken.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { countryName } from './gazetteer.js';

const WAIT_MS = 30 * 60_000, TEST_WAIT_MS = 40_000; // how long the bridge may take (it may be restarting) before the call is withdrawn
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SPOKEN = { leader: 'A leader has been killed, captured or overthrown', war: 'A new war or a major attack has begun', nuclear: 'There is a nuclear event', attack: 'There is an attack with hundreds of dead' };
// The words of the call, after Nova's own "this is your reminder": fixed ones, plus country names from our own list.
export function spoken({ kind, countries = [], test = false }) {
  if (test) return 'This is a test call from NewsMap. Nothing has happened.';
  const places = countries.filter((c) => /^[A-Z]{2}$/.test(c)).map(countryName).filter((n) => /^[\p{L} .'()-]{3,40}$/u.test(n)).slice(0, 3);
  return `Huge news from NewsMap. ${SPOKEN[kind] || 'Something very big has happened'}${places.length ? `: ${places.join(', ')}` : ''}. Several news outlets report it. The details are in your Discord messages.`;
}

// Whether there is a bridge to ring with.
export const canRing = (file) => (file && fs.existsSync(path.dirname(file)) ? { ok: true, why: '' } : { ok: false, why: "Nova's Discord bridge is not set up" });

function read(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const list = JSON.parse(raw.replace(/^\uFEFF/, ''));
  if (!Array.isArray(list)) throw new Error('not a list');
  return list;
}
// Reads, changes and writes the list in one go, whole or not at all: it also holds the owner's own reminders. Windows
// refuses the rename while the bridge has the file open, so it is tried a few times, each time from a fresh read.
async function change(file, how) {
  const partial = `${file}.newsmap.tmp`;
  for (let tries = 1; ; tries++) {
    try {
      fs.writeFileSync(partial, JSON.stringify(how(read(file)), null, 2));
      fs.renameSync(partial, file);
      return;
    } catch (e) {
      if (tries < 5 && ['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) { await sleep(50 * tries); continue; }
      try { fs.unlinkSync(partial); } catch { /* never written */ }
      throw e;
    }
  }
}

// Calls nobody waits for any more: left by a NewsMap that was restarted meanwhile, or that could not be withdrawn.
export async function sweepCalls(file, now = Date.now()) {
  const old = (r) => r?.newsmap && !(now - r.created < WAIT_MS);
  if (canRing(file).ok && read(file).some(old)) await change(file, (list) => list.filter((r) => !old(r)));
}

// Asks for one call. Answers { placed, why }: placed once the bridge has taken it off the list, which it does as it posts
// it, just before it rings; whether it could ring is only in the bridge's log. What it has not taken in time, or what
// stop() no longer wants, is withdrawn, so a bridge that comes back hours later does not ring for it.
export async function callOwner(alert, { file, waitMs = alert.test ? TEST_WAIT_MS : WAIT_MS, everyMs = 1000, stop = () => false } = {}) {
  const can = canRing(file);
  if (!can.ok) return { placed: false, why: can.why };
  const mark = crypto.randomUUID(), now = Date.now(), mine = (r) => r?.newsmap === mark;
  try {
    await change(file, (list) => [...list, { id: Math.max(0, ...list.map((r) => Number(r?.id) || 0)) + 1, text: spoken(alert), due: now, via: 'user', created: now, newsmap: mark }]);
  } catch { return { placed: false, why: "Nova's list of reminders cannot be read or written" }; }
  const waiting = () => { try { return !fs.existsSync(file) || read(file).some(mine); } catch { return true; } };
  while (waiting()) {
    const stopped = stop();
    if (stopped || Date.now() - now >= waitMs) {
      try { await change(file, (list) => list.filter((r) => !mine(r))); } catch { return { placed: false, why: "Nova's Discord bridge has not answered; it may still ring" }; }
      return { placed: false, why: stopped ? 'withdrawn before it rang' : "Nova's Discord bridge did not answer" };
    }
    await sleep(everyMs);
  }
  return { placed: true, why: '' };
}
