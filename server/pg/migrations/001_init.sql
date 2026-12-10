-- NewsMap on PostgreSQL. Times are integer ms where the app already used them (last_seen_ms, ts), JSON is jsonb.

-- The live events, one row each, written by the pipeline (store.js flush). data = the whole event.
CREATE TABLE events (
  id           text PRIMARY KEY,
  last_seen_ms bigint NOT NULL,
  data         jsonb  NOT NULL
);

-- What the public tier serves: each live event trimmed to what the map and the live stream carry (stream.js wire()),
-- with a sequence number per change, so a reader asks only for rows newer than the last one it has. A removed event
-- keeps a row with deleted = true (and no wire) for an hour, so readers learn it went.
CREATE SEQUENCE event_wire_seq;
CREATE TABLE event_wire (
  id           text PRIMARY KEY,
  seq          bigint  NOT NULL,
  last_seen_ms bigint  NOT NULL,
  changed_ms   bigint  NOT NULL,
  deleted      boolean NOT NULL DEFAULT false,
  wire         jsonb
);
CREATE INDEX event_wire_seq_idx ON event_wire (seq);

-- Events that aged out of the live store (was data/archive/YYYY-MM-DD.jsonl[.gz]). day = the day the event started
-- (UTC). hay = lower-cased headline, summary, place, country and category, for the archive search.
CREATE TABLE archive (
  id          text   PRIMARY KEY,
  day         date   NOT NULL,
  archived_ms bigint NOT NULL,
  hay         text   NOT NULL,
  data        jsonb  NOT NULL
);
CREATE INDEX archive_day_idx ON archive (day DESC, archived_ms DESC);

-- Small state: queues, source yields, the public status, and the JSON files the server used to keep in data/
-- (key 'doc:<file name>').
CREATE TABLE kv (
  key        text   PRIMARY KEY,
  value      jsonb  NOT NULL,
  updated_ms bigint NOT NULL
);

-- n keeps insertion order (the cache drops its oldest entries first).
CREATE TABLE translations (
  text text PRIMARY KEY,
  en   text NOT NULL,
  n    bigserial
);

CREATE TABLE ship_static (
  mmsi bigint PRIMARY KEY,
  data jsonb  NOT NULL
);

CREATE TABLE geocache (
  key  text  PRIMARY KEY,
  data jsonb NOT NULL
);

-- Feed item ids already handled (was data/seen.txt): the 64-bit key seen.js keeps in memory, and the time in seconds.
CREATE TABLE seen (
  k  bigint  PRIMARY KEY,
  ts integer NOT NULL
);
CREATE INDEX seen_ts_idx ON seen (ts);
