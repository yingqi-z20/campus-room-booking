-- Installed only into test databases: a controllable clock behind app_now().
CREATE TABLE _test_clock (id boolean PRIMARY KEY DEFAULT true CHECK (id), at timestamptz);
INSERT INTO _test_clock (id, at) VALUES (true, NULL);
CREATE OR REPLACE FUNCTION app_now() RETURNS timestamptz
  LANGUAGE sql STABLE
  AS $$ SELECT coalesce((SELECT at FROM _test_clock WHERE id), clock_timestamp()) $$;
