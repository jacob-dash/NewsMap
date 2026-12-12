// A call to Nova's local API (her app/server.py on loopback). Her /api wants her local key, rewritten at each of her
// starts (waifu/app/local_token.py), so it is read again for every call. Used by the schedule and the work board.
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';

export async function nova(pathname, { method = 'GET', query, body, timeout = 20_000 } = {}) {
  const cfg = JSON.parse(await fs.readFile(path.join(config.nova.dir, 'config.json'), 'utf8'));
  const base = `http://127.0.0.1:${Number(cfg.port) || 8777}`;
  const url = new URL(base + pathname);
  for (const [k, v] of Object.entries(query || {})) url.searchParams.set(k, v);
  const token = (await fs.readFile(path.join(process.env.LOCALAPPDATA || '', 'waifu', 'nova-local.token'), 'utf8').catch(() => '')).trim();
  const headers = { ...(token ? { 'X-Nova-Token': token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) };
  const r = await fetch(url, { method, signal: AbortSignal.timeout(timeout), redirect: 'error', headers, body: body ? JSON.stringify(body) : undefined });
  return { base, status: r.status, ok: r.ok, json: await r.json().catch(() => null) };
}
