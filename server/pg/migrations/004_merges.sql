-- Events folded into another one, whole, so a wrong merge can be undone (store.js mergeEvents/undoMerge). id: the event
-- that went; data: that event, what the kept one looked like before, and what it took over. Kept 14 days.
CREATE TABLE IF NOT EXISTS merges (
  id text PRIMARY KEY,
  keep_id text NOT NULL,
  at_ms bigint NOT NULL,
  made_by text,
  headline text, -- of the event that went
  into_headline text,
  data jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS merges_at ON merges (at_ms DESC);
