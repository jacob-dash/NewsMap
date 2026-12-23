-- Word index for the archive search: finds "floods" for "flooding" and ranks events that match most of the words
-- (state.js archiveNear). About 1.5 s and 5 MB for 34,000 events.
CREATE INDEX IF NOT EXISTS archive_words ON archive USING gin (to_tsvector('english'::regconfig, hay));
