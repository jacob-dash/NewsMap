// "Send to Claude" on a work-board card (public/board.js, its right-click menu). NewsMap never calls Claude for this:
// it hands the card to Nova, whose /api/t3/jobs/new starts a T3 Code thread (waifu/app/t3_jobs.py), picks the model
// from its spoken name (t3.pick_model) and follows the thread like her other jobs, so she reports when it is done.
// The model is Opus 5.5 unless the card's note says otherwise, with a line such as "model: sonnet 5.5" or a phrase
// such as "use Fable"; "project: Flights" picks the T3 Code project (else "No project").
import { nova } from './nova-api.js';
import { noteById } from './notes.js';

export const DEFAULT_MODEL = 'Opus 5.5';
export const DEFAULT_PROJECT = 'No project';
const fail = (status, message) => Object.assign(new Error(message), { status });

// Only letters, digits, spaces, dots and dashes reach Nova, and not many of them.
const clean = (v, max) => String(v || '').replace(/[^\p{L}\p{N} .\-_]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const MODEL_LINE = /^[ \t]*(?:model|claude)[ \t]*[:=][ \t]*(.+)$/im;
const PROJECT_LINE = /^[ \t]*project[ \t]*[:=][ \t]*(.+)$/im;
// A model named in a sentence only counts after a word that asks for it ("use Sonnet", "run it on Fable 5.2"), so a
// card about Haiku's costs is not sent to Haiku.
const MODEL_PHRASE = /\b(?:use|using|run(?:\s+it)?\s+(?:on|with)|send(?:\s+it)?\s+to|on\s+model)\s+(?:claude\s+)?((?:fable|opus|sonnet|haiku|mythos)(?:\s*\d+(?:\.\d+)?)?)\b/i;

function readText(text) {
  const out = {};
  const m = String(text || '').match(MODEL_LINE) || String(text || '').match(MODEL_PHRASE);
  // Only up to a remark: 'sonnet 5.5 (cheaper)' or 'haiku; it is short' is the model alone.
  if (m) out.model = clean(m[1].split(/[;,(]|\s[-–]\s/)[0], 40);
  const p = String(text || '').match(PROJECT_LINE);
  if (p) out.project = clean(p[1], 80);
  return out;
}

// What a card would be sent with: { model, project, fromNote } (fromNote: the model came from the card's note).
// The card's own text counts first; a card copied from a note also looks at that note as it is now.
export function claudeTarget(card) {
  const own = readText(card?.body);
  let linked = {};
  if (card?.noteId && (!own.model || !own.project)) { try { linked = readText(noteById(card.noteId)?.body); } catch { /* notes unreadable */ } }
  const model = own.model || linked.model, project = own.project || linked.project;
  return { model: model || DEFAULT_MODEL, project: project || DEFAULT_PROJECT, fromNote: Boolean(model) };
}

// The message the thread starts with: the card's title and text, without the lines that only steer the send.
export function claudePrompt(card) {
  const body = String(card?.body || '').split('\n').filter((l) => !/^[ \t]*(?:model|claude|project)[ \t]*[:=]/i.test(l)).join('\n').trim();
  return `${String(card?.title || '').trim()}${body ? `\n\n${body}` : ''}\n\n(Sent from a card on the NewsMap work board.)`;
}

const DOWN = 'Nova could not be reached. Check that she is running, then try again.';
export async function sendToClaude(card) {
  const target = claudeTarget(card);
  let r;
  try { r = await nova('/api/t3/jobs/new', { method: 'POST', body: { project: target.project, message: claudePrompt(card), model: target.model }, timeout: 120_000 }); }
  catch { throw fail(503, DOWN); }
  if (r.ok && r.json?.ok) {
    const message = String(r.json.message || 'Started.').slice(0, 300);
    return { ok: true, message, threadId: message.match(/\(id ([A-Za-z0-9_:.-]+)\)/)?.[1] || null, ...target };
  }
  if ((r.status === 404 || r.status === 405) && !r.json?.error) throw fail(501, 'This Nova cannot start threads from NewsMap yet. She can after her next restart.');
  if (r.json?.error) throw fail(r.status === 409 || r.status === 400 ? 409 : 502, `Nova: ${String(r.json.error).slice(0, 300)}`);
  throw fail(503, DOWN);
}
