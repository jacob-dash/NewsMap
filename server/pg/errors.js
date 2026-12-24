// Unhandled errors and 500s of the Windows server and the public tier, one row per distinct problem, in the table
// sphere_errors of this database (sphere-errors.js; Nova tells the owner about a new one). No error text is kept: it
// could quote a note, a card or a headline.
import path from 'node:path';
import { DATA_DIR, ROOT } from '../config.js';
import { buildInfo } from '../sphere-kit.js';
import { createErrors, pgStore } from '../sphere-errors.js';
import { getPool } from './conn.js';

const memory = process.env.NEWSMAP_STORE === 'memory';
export const errors = createErrors({
  app: 'newsmap', messages: false, root: ROOT,
  store: memory ? null : pgStore((text, params) => getPool().query(text, params)),
  build: memory ? null : buildInfo(ROOT).commit,
  // The public tier's pods have no data folder to keep a crash's last rows in.
  spool: process.env.NEWSMAP_ROLE === 'newsmap-public' ? null : path.join(DATA_DIR, 'errors.spool'),
});

// `route`: the template; an Express request knows its own.
export function reportRequest(err, req, route = req?.route?.path) {
  errors.report(err, { method: req?.method, route: typeof route === 'string' ? route : '/other', traceparent: req?.headers?.traceparent });
}
