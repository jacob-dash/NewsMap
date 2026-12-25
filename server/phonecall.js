// Rings the owner's phone. Only huge.js uses this: callOwner() takes no text and no number, just what kind of event it is
// and which countries, and says it in fixed words, so nothing from a headline is ever spoken and nothing else can have
// something read out. The number called is the one in the file, whatever a caller passes.
//
// Everything about the account is in one JSON file outside the repository, HUGE_CALL_FILE:
//   { "accountSid": "AC...", "keySid": "SK...", "keySecret": "...", "from": "+1...", "to": "+1..." }
// (a Twilio API key that may only make and read calls). Without the file there is no call, and the admin page says so.
import fs from 'node:fs';
import { countryName } from './gazetteer.js';

const API = 'https://api.twilio.com';
const NUMBER = /^\+[1-9]\d{7,14}$/;
const RING_SECONDS = 50; // long enough to wake somebody, short of most voicemail

export function readAccount(file) {
  if (!file) return { ok: false, why: 'no phone service set up' };
  let c;
  try { c = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) || {}; } catch (e) { return { ok: false, why: e.code === 'ENOENT' ? 'no phone service set up' : 'the phone settings file cannot be read' }; }
  const bad = !/^AC[0-9a-f]{32}$/i.test(c.accountSid) ? 'accountSid' : !/^SK[0-9a-f]{32}$/i.test(c.keySid) ? 'keySid' : typeof c.keySecret !== 'string' || c.keySecret.length < 16 ? 'keySecret' : !NUMBER.test(c.from) ? 'from' : !NUMBER.test(c.to) ? 'to' : '';
  return bad ? { ok: false, why: `the phone settings file has no valid "${bad}"` } : { ok: true, ...c };
}

const SPOKEN = { leader: 'A leader has been killed, captured or overthrown', war: 'A new war or a major attack has begun', nuclear: 'There is a nuclear event', attack: 'There is an attack with hundreds of dead' };
// The words of the call: fixed ones, plus country names from our own list.
export function spoken({ kind, countries = [], test = false }) {
  const places = countries.filter((c) => /^[A-Z]{2}$/.test(c)).map(countryName).filter((n) => /^[\p{L} .'()-]{3,40}$/u.test(n)).slice(0, 3);
  const what = test ? 'This is a test call. Nothing has happened' : `${SPOKEN[kind] || 'Something very big has happened'}${places.length ? `. ${places.join('. ')}` : ''}. Several news agencies report it. The details are in your Discord messages`;
  return `This is Nova, from News Map. ${what}.`;
}
const xml = (s) => s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));

// Places one call. Answers { placed, id, why, again }: `again` only when it is certain that no call went out, so a caller
// may try once more without ringing twice. A lost answer counts as placed.
export async function callOwner(alert, { file, api = API } = {}) {
  const c = readAccount(file);
  if (!c.ok) return { placed: false, why: c.why, again: false };
  const body = new URLSearchParams({ To: c.to, From: c.from, Timeout: String(RING_SECONDS), Twiml: `<Response><Pause length="1"/><Say loop="3">${xml(spoken(alert))}</Say></Response>` });
  try {
    const res = await fetch(`${api}/2010-04-01/Accounts/${c.accountSid}/Calls.json`, { method: 'POST', redirect: 'error', headers: { Authorization: auth(c), 'Content-Type': 'application/x-www-form-urlencoded' }, body, signal: AbortSignal.timeout(20_000) });
    const status = res.status, j = await res.json().catch(() => ({}));
    if (status >= 200 && status < 300) return { placed: true, id: /^CA[0-9a-f]{32}$/i.test(j.sid) ? j.sid : '', why: '' };
    return { placed: false, why: `the phone service refused the call (${status}${Number.isInteger(j.code) ? `, code ${j.code}` : ''})`, again: status === 429 || status === 503 };
  } catch (e) {
    const code = e.cause?.code || e.code || '';
    if (['ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) return { placed: false, why: 'the phone service cannot be reached', again: true };
    return { placed: true, id: '', why: 'the phone service did not answer; the call may have gone out' };
  }
}
const auth = (c) => `Basic ${Buffer.from(`${c.keySid}:${c.keySecret}`).toString('base64')}`;

// How a call ended: queued, ringing, in-progress, completed, busy, no-answer, canceled, failed, or '' when unknown.
export async function callState(id, { file, api = API } = {}) {
  const c = readAccount(file);
  if (!c.ok || !/^CA[0-9a-f]{32}$/i.test(id)) return '';
  try {
    const j = await (await fetch(`${api}/2010-04-01/Accounts/${c.accountSid}/Calls/${id}.json`, { redirect: 'error', headers: { Authorization: auth(c) }, signal: AbortSignal.timeout(15_000) })).json();
    return /^[a-z-]{4,12}$/.test(j.status) ? j.status : '';
  } catch { return ''; }
}
