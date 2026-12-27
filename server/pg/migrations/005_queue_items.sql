-- The items waiting for triage, one row each (server/queue-rows.js), so a save writes only what changed. Until 2026-12-27
-- they were one kv row, 'queues', written whole (4 MB) every 15 s: 73 % of all the WAL on the server.
-- n: the row's number, given once per item. q: queue | wideQueue | candidates. pos: the order within q; an item put
-- between two others gets a number between theirs, so its neighbours are not rewritten.
CREATE TABLE IF NOT EXISTS queue_items (
  n    bigint PRIMARY KEY,
  q    text   NOT NULL,
  pos  double precision NOT NULL,
  data jsonb  NOT NULL
);
