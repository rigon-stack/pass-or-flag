-- For "Test your rules". Safe to run again. It runs before the deploy, and it only adds a table, so the code that is
-- live then keeps working.

-- One row per test, and only numbers about it: never a text, a rule, a result or anything about the visitor. The id is
-- the gate's. Tests are not checks, so they never go into that table.
CREATE TABLE IF NOT EXISTS rule_tests (
  id         UUID        PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at   TIMESTAMPTZ,
  text_count SMALLINT    NOT NULL,
  rule_count SMALLINT    NOT NULL,
  status     TEXT        NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed', 'left'))
);
-- For the deletion after 90 days.
CREATE INDEX IF NOT EXISTS rule_tests_created_at ON rule_tests (created_at);
