# NewsMap: notes for agents

A live, AI-triaged world news map. Machine-specific facts (ports, tasks, paths, secrets, rollback files) are in the
owner's private notes (SPHERE.md); this file holds only what is true wherever the repo is checked out.

## What runs from this repo
- **Windows pipeline and owner app** (`server/index.js`, edge on 3000 -> Anubis -> node on 3001): ingest, triage,
  brief, the owner's desktop agent (admin, notes, clipboard, desktop, walls, anime), the vault host and the
  keep-alive of the owner's other local apps. It is the only writer of the PostgreSQL state (advisory lock; a second
  copy waits).
- **Public tier** (`server/public-tier/server.js`), served from k3s: read-only map/events/archive/brief/stream from
  PostgreSQL and Valkey; signed-in and non-GET requests are passed back to the Windows app. Its image is built from
  `Dockerfile`, which copies only the files that tier needs: a new import in `server/public-tier/` needs a COPY line.
- `/healthz` (node server and public tier) answers `{ ok, problems, build }`; `build` comes from sphere-kit's
  `buildInfo` (SPHERE_BUILD in the image, else git).
- Unhandled errors and 500s of both are recorded in the table `sphere_errors` without their text (`server/pg/errors.js`; a
  handler that answers 500 itself calls `reportRequest`). `server/sphere-errors.js` is generated from the gateway repo's
  `clients/`: change it there. Test: `SPHERE_TEST_DATABASE_URL=<throwaway db> npm test`.

## Tests
- `npm test` (= `node scripts/test.mjs`) runs the suite from an empty temp folder with an in-memory store.
  One file: `node scripts/test.mjs test/x.test.js`.
- **Never run `node --test` on test files from the repo folder**: `ROOT` is the cwd, so a test that imports the store
  loads the live data, rewrites `data/seen.txt` and starts a real model call that keeps the runner from exiting.
- `npm run lint` (ESLint, zero warnings). `.githooks/pre-commit` runs lint and tests; `.githooks/pre-push` runs
  them again on the tree being pushed (skip with `SPHERE_CHECKS=off`).
- `npm run smoke` hits a running server; never point it at the live one without asking.

## Rules
- The live folder runs from **master**. Commit to master, or to a short-lived branch merged back to master. Never
  leave the live folder on a side branch.
- Restart with `npm run restart` (also restarts the vault engine and the Discord bridge; Nova is kept). Never kill
  the node process and start it by hand.
- Port 3001 answers only `Host: localhost:3000` (403 otherwise). The cluster ports (PORT+10) treat every caller as
  a visitor; a pod that needs owner routes sends the cluster key header, never anything else.
- NewsMap is the **only AniList client** on the machine. Other apps call its `/api/anime/*` routes; never add a second
  client or hand out the token.
- Model calls go through `server/llm.js` `askModel` (cost-capped, priced into the usage file). Do not call a model
  API or CLI directly from elsewhere.
- Server logs are mostly empty (stdout is captured per day by the launcher): read `/api/status` (`llm`, `usage`) on
  3001 with `Host: localhost:3000`.
- Memory or CPU questions: use the built-in heap sampler and `scripts/heap-summary.mjs` before rewriting anything.
- No personal data in the repo (names, emails, machine paths, secret locations); a privacy guard checks commits and
  pushes. Do not bypass it.

## Deploy and roll back (pointers)
- Windows app: commit, then `npm run restart`.
- Going back to code from before 2026-12-27 (it reads the queues from one kv row): first `node scripts/pg-import-legacy.mjs
  queues-copy` (writes that row; safe while NewsMap runs and after a crash), then check out the old code, then `npm run
  restart`, whose last save writes the row once more. Coming forward again needs nothing.
- Public tier: build and apply with the k8s kit's `scripts/apply-newsmap.sh` (sphere-server); cutover and rollback
  with its `cutover-newsmap.ps1 [-Rollback]`. Details in SPHERE.md.

## Bugs and regressions
- Before fixing a bug, write a test that fails because of it, then fix it and watch the test pass. Keep the test.
- For a production incident, reproduce it locally from the live state (a copy of the data, never the live store) before changing code, and call it fixed only when that same reproduction is clean.
