// "Test your rules": up to 10 texts and one set of rules, checked on our own server only, behind every normal check.
// The web routes without a key: start a test, read where it is, leave. The texts and the rules are never saved or
// logged; a row in rule_tests has only numbers. Nothing here ever goes to OpenRouter.
import { notFoundTest, ownUnavailable, testRunning, tooManyTests, type Answer } from "./answers.js";
import { pool } from "./db.js";
import { createTest, dropTest, readTest, UUID, type GateTest } from "./gate.js";
import { testLimit, validateRuleTest } from "./limits.js";
import { describeError } from "./log.js";
import { giveBack, take } from "./speed.js";

// Where a test is, as the page sees it: the gate's view without the models. Why one failed uses the words of checks,
// plus test_expired: it ended long ago and its results are gone.
export type TestError = "too_long" | "server_stopped" | "model_error" | "test_expired" | "left";
export type TestState = Omit<GateTest, "id" | "error"> & { error: TestError | null };

type Status = "running" | "done" | "failed" | "left";
type Row = { text_count: number; rule_count: number; status: Status };

function stateFromGate({ id, error, ...rest }: GateTest): { id: string } & TestState {
  return { id, ...rest, error: error === "server_down" ? "server_stopped" : error };
}

// Only for a test the gate no longer has: there are no results to show.
function ended(id: string, total: number, error: TestError): Answer {
  const state: TestState = { state: "failed", place: 0, waitSeconds: 0, secondsLeft: 0, total, results: [], error };
  return { status: 200, body: { id, ...state } };
}

// Always from 'running', so a late answer can't change a test that has ended. Returns whether this call ended it.
async function endRow(id: string, status: Exclude<Status, "running">): Promise<boolean> {
  const { rowCount } = await pool.query(
    "UPDATE rule_tests SET status = $2, ended_at = now() WHERE id = $1 AND status = 'running'",
    [id, status],
  );
  return rowCount === 1;
}

// A visitor who closed the page leaves a row that would stay 'running' for ever. A test ends within 10 minutes.
// Never throws: the request carries on.
async function sweepLeftBehind(): Promise<void> {
  try {
    await pool.query(
      "UPDATE rule_tests SET status = 'left', ended_at = now() WHERE status = 'running' AND created_at < now() - interval '15 minutes'",
    );
  } catch (err) {
    console.error("Failed to mark old running tests as left:", describeError(err));
  }
}

// The one taken from the hourly limit goes back. Never throws: the visitor still gets the real answer.
async function giveBackStart(bucketId: string, windowStart: Date): Promise<void> {
  try {
    await giveBack(bucketId, windowStart);
  } catch (err) {
    console.error("Failed to give a test back to the hourly limit:", describeError(err));
  }
}

// POST /web/tests. Order: validate, take one from the hourly limit, then our own server, then the row. Only a test that
// really starts keeps what was taken. visitor is the code the gate knows, bucketId the visitor's bucket for this limit.
export async function startRuleTest(body: unknown, visitor: string, bucketId: string): Promise<Answer> {
  const validation = validateRuleTest(body);
  if (!validation.ok) {
    const { status, error, message } = validation.error;
    return { status, body: { error, message } };
  }
  const { texts, rules } = validation.value;

  // Taken before the gate is asked, so requests at the same moment can't pass the limit.
  const taken = await take(bucketId, { max: testLimit.perHour, window: "hour" });
  if (!taken.ok) return tooManyTests(taken.retryAfterSeconds, testLimit.perHour);
  let started = false;
  try {
    await sweepLeftBehind();
    const created = await createTest(texts, rules, visitor);
    if (created.kind === "test_running") return testRunning();
    if (created.kind === "busy") return ownUnavailable("busy", created.waitSeconds);
    if (created.kind === "down") return ownUnavailable("server_down");
    const { test } = created;
    try {
      await pool.query("INSERT INTO rule_tests (id, text_count, rule_count) VALUES ($1, $2, $3)", [test.id, texts.length, rules.length]);
    } catch (err) {
      // A test without a row must not run: tell the gate to drop it, then answer 500.
      await dropTest(test.id);
      throw err;
    }
    started = true;
    return { status: 202, body: stateFromGate(test) };
  } finally {
    if (!started) await giveBackStart(bucketId, taken.windowStart);
  }
}

// The row of a test, or null for a bad or unknown id.
async function findRow(id: string): Promise<Row | null> {
  if (!UUID.test(id)) return null;
  const { rows } = await pool.query<Row>("SELECT text_count, rule_count, status FROM rule_tests WHERE id = $1", [id]);
  return rows[0] ?? null;
}

// GET /web/tests/:id.
export async function readRuleTest(rawId: string): Promise<Answer> {
  const row = await findRow(rawId);
  if (!row) return notFoundTest();
  const id = rawId.toLowerCase();
  // The visitor left; there is nothing more to show.
  if (row.status === "left") return ended(id, row.text_count, "left");

  const read = await readTest(id, row.text_count, row.rule_count);
  // Maybe only a hiccup: the row is not touched, and the page asks again.
  if (read.kind === "unreachable") return { status: 503, body: { error: "server_unreachable" } };
  if (read.kind === "unknown") {
    // Our server restarted or forgot the test.
    if (await endRow(id, "failed")) return ended(id, row.text_count, "server_stopped");
    const now = await findRow(id);
    return ended(id, row.text_count, now?.status === "left" ? "left" : "test_expired");
  }
  const { state } = read.test;
  if (state === "done" || state === "failed") await endRow(id, state);
  return { status: 200, body: stateFromGate(read.test) };
}

// DELETE /web/tests/:id: the visitor leaves.
export async function leaveRuleTest(rawId: string): Promise<Answer> {
  if (!(await findRow(rawId))) return notFoundTest();
  const id = rawId.toLowerCase();
  // If the gate can't be told, it drops the test by itself once nobody asks about it.
  await dropTest(id);
  await endRow(id, "left");
  return { status: 200, body: { id, left: true } };
}
