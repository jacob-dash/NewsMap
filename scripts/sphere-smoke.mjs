// Real worker, throwaway in-memory store: never reads or modifies the live news map.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const keyFile = process.env.SPHERE_KEY_FILE;
if (!keyFile) throw new Error('Set SPHERE_KEY_FILE before this smoke test');
const previous = process.cwd();
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'newsmap-sphere-smoke-'));
process.env.NEWSMAP_STORE = 'memory';
process.chdir(folder);
try {
  const { config } = await import('../server/config.js');
  Object.assign(config.sphere, { enabled: true, keyFile });
  config.claude.mode = 'off';
  const { askModel, llmStatus } = await import('../server/llm.js');
  const { z } = await import('zod');
  const started = Date.now();
  const result = await askModel({ stage: 'sphere-smoke', system: 'Locate where the event happened. Return place and country (ISO two-letter code).', prompt: 'Flooding in Kharkiv, Ukraine, displaces residents.', schema: z.object({ place: z.string(), country: z.string() }), maxTokens: 128 });
  if (result.data.country !== 'UA' || !/kharkiv/i.test(result.data.place)) throw new Error('Location smoke test failed');
  console.log('Location:', JSON.stringify(result.data), `${Date.now() - started} ms`);
  const { deskCall } = await import('../server/triage.js');
  const batch = [
    ['Kharkiv', 'Missile strike kills 12 in Kharkiv, Ukraine, local officials report'],
    ['Osaka', 'Earthquake damages buildings in Osaka, Japan, injuring 20'],
    ['Lima', 'Floods in Lima, Peru, force 500 residents to evacuate'],
  ].map(([id, title]) => ({ id, title, source: 'Synthetic smoke test', trust: 3, text: title, ts: new Date().toISOString(), s1: { score: 90 } }));
  const desk = await deskCall(batch, 'trusted');
  if (!desk || desk.results.length !== 3) throw new Error('Desk did not return all three synthetic events');
  console.log('Desk:', JSON.stringify(desk.results.map((r) => ({ id: r.id, headline: r.headline, location: r.location, model: r.model }))));
  console.log('Routes:', JSON.stringify(llmStatus().routes));
} finally {
  process.chdir(previous);
  fs.rmSync(folder, { recursive: true, force: true });
}
