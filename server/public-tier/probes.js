// The public tier's readiness (/readyz on the probe port).
//
// Ready = the feed is in memory. The database is not part of it: every replica reads the same PostgreSQL, so a
// readiness that asked it would take every replica out of the Service together during a database restart, although
// the map, the events and the live stream keep working from memory (only archive search and the pipeline's status
// need the database). The answer says how the database looked last (`db`), and a check of it is started in the
// background, never awaited: the probe must answer at once (the kubelet's default timeout is 1 s; the check takes up
// to 2 s when the database is away).
export function createReadiness({ feed, dbState, ping }) {
  let checking = null;
  return function readiness() {
    if (!checking) checking = Promise.resolve().then(ping).catch(() => false).finally(() => { checking = null; });
    const ok = Boolean(feed.loaded);
    return { status: ok ? 200 : 503, body: { ok, db: Boolean(dbState.ok) } };
  };
}
