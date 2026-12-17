// The browser check's pass running out under an open page (2026-12-17): a tab left open on this PC past its Anubis
// pass kept the HTML it had, but every API call from then on got Anubis's challenge page, so the schedule showed
// "Unexpected token '<', "<!doctype "... is not valid JSON" and the brief stopped updating until a manual reload.
// public/pass.js reloads the page once (the reload takes the check and earns a new pass).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, '..', 'public', 'pass.js'), 'utf8');

// Runs pass.js in a bare page. reply(url) gives the content type the fake network answers with.
function page({ reply = () => 'application/json', hidden = false, now = 1_000_000, stored = {} } = {}) {
  const calls = { reloads: 0, listeners: {} };
  const store = { ...stored };
  const ctx = {
    location: { href: 'http://localhost:3000/', origin: 'http://localhost:3000', reload: () => { calls.reloads++; } },
    document: {
      get visibilityState() { return hidden ? 'hidden' : 'visible'; },
      addEventListener: (ev, fn) => { (calls.listeners[ev] ||= []).push(fn); },
    },
    sessionStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); } },
    Date: { now: () => now },
    URL,
    fetch: async (input) => {
      const url = typeof input === 'string' ? input : input.url;
      return { ok: true, status: 200, url, headers: { get: (h) => (h.toLowerCase() === 'content-type' ? reply(url) : null) } };
    },
  };
  ctx.window = ctx;
  vm.runInNewContext(src, ctx);
  return { ctx, calls, store, show: () => { hidden = false; for (const fn of calls.listeners.visibilitychange || []) fn(); } };
}

const tick = () => new Promise((r) => setImmediate(r));

test('an API call answered with the challenge page reloads the page once', async () => {
  const { ctx, calls } = page({ reply: (u) => (u.includes('/api/') ? 'text/html; charset=utf-8' : 'application/json') });
  const r = await ctx.fetch('/api/schedule?start=2026-12-14');
  assert.equal(r.status, 200, 'the reply itself still reaches the caller');
  await tick();
  assert.equal(calls.reloads, 1);
  await ctx.fetch('/api/digest');
  await tick();
  assert.equal(calls.reloads, 1, 'a second challenge right after does not reload again');
});

test('JSON answers, other origins and non-API paths never reload', async () => {
  const { ctx, calls } = page({ reply: (u) => (u.startsWith('/api/') ? 'application/json' : 'text/html') });
  await ctx.fetch('/api/digest');
  await ctx.fetch('/streamwall/');
  await ctx.fetch('https://example.org/api/x');
  await tick();
  assert.equal(calls.reloads, 0);
});

test('a reload in the last minute is not repeated (no loop when the check itself keeps failing)', async () => {
  const { ctx, calls } = page({ reply: () => 'text/html', now: 1_000_000, stored: { 'nm-pass-reload': String(1_000_000 - 30_000) } });
  await ctx.fetch('/api/digest');
  await tick();
  assert.equal(calls.reloads, 0);
});

test('a hidden tab waits until it is shown', async () => {
  const p = page({ reply: () => 'text/html', hidden: true });
  await p.ctx.fetch('/api/netguard');
  await tick();
  assert.equal(p.calls.reloads, 0);
  p.show();
  assert.equal(p.calls.reloads, 1);
});
