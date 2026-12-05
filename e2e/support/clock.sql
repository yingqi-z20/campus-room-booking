-- Installed only into end-to-end databases: app_now() runs on the wall clock shifted by an
-- offset the tests can move (see support/db.ts), so a run always starts on a Monday morning.
CREATE TABLE _e2e_clock (id boolean PRIMARY KEY DEFAULT true CHECK (id), offset_ms bigint NOT NULL);
INSERT INTO _e2e_clock (id, offset_ms) VALUES (true, 0);
CREATE OR REPLACE FUNCTION app_now() RETURNS timestamptz
  LANGUAGE sql STABLE
  AS $$ SELECT clock_timestamp() + (SELECT offset_ms FROM _e2e_clock WHERE id) * interval '1 millisecond' $$;
