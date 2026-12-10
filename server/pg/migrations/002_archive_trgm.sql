-- Trigram index for the archive search (hay LIKE '%word%'). pg_trgm is a trusted extension, so the database owner can
-- add it; where that is refused the search still works, by scanning the days asked for.
DO $$ BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
EXCEPTION WHEN insufficient_privilege OR undefined_file OR feature_not_supported THEN
  RAISE NOTICE 'pg_trgm is not available: the archive search runs without its index';
END $$;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    CREATE INDEX IF NOT EXISTS archive_hay_trgm ON archive USING gin (hay gin_trgm_ops);
  END IF;
END $$;
