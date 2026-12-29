// "Test your rules" through a fake gate: the web routes, the hourly limit, the rows, and what is never saved or logged.
import { after, afterEach, before, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { FakeGate, GATE_SECRET, testView, type Raw } from "./fake-gate.js";
import { mockReservationQueries } from "./helpers.js";
import { everything, useOwnSchema } from "./own-schema.js";

const schema = await useOwnSchema();
const { app } = await import("../src/app.js");
const { pool } = await import("../src/db.js");
const { cleanup } = await import("../src/cleanup.js");
const { speedLimit, testLimit } = await import("../src/limits.js");
const { giveBack, take } = await import("../src/speed.js");

let server: Server;
let baseUrl: string;
let gate: FakeGate;
const realFetch = globalThis.fetch;
// In every text and rule, so any place it turns up in is a leak.
const MARKER = "zzsecret";
let logs: string[] = [];
let openRouterCalls = 0;

before(async () => {
  gate = await new FakeGate().start();
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  assert.equal(testLimit.perHour, 10);
  assert.equal(speedLimit.perMinute, 5);
  gate.reset();
  process.env.GATE_URL = gate.url;
  process.env.GATE_SECRET = GATE_SECRET;
  delete process.env.VERCEL;
  logs = [];
  openRouterCalls = 0;
  for (const name of ["log", "info", "warn", "error"] as const) {
    mock.method(console, name, (...args: unknown[]) => void logs.push(inspect(args, { depth: 10 })));
  }
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (!String(input).startsWith("https://openrouter.ai/")) return realFetch(input, init);
    openRouterCalls++;
    throw new Error("OpenRouter must not be called here");
  });
  await pool.query("DELETE FROM speed_limits");
  await pool.query("DELETE FROM rule_tests");
  // Fixed windows: starts counted right at the end of an hour or a minute could land in two of them.
  const now = new Date();
  const second = now.getUTCSeconds();
  if (now.getUTCMinutes() === 59 && second >= 30) await new Promise((r) => setTimeout(r, (61 - second) * 1000));
  else if (second >= 50) await new Promise((r) => setTimeout(r, (61 - second) * 1000));
});

afterEach(() => mock.restoreAll());

after(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  await gate.stop();
  await pool.end();
  await schema.drop();
});

type Body = Record<string, any>;
async function call(method: string, path: string, body?: unknown) {
  const res = await realFetch(baseUrl + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, body: (await res.json()) as Body };
}

const good = (texts = 2, rules = 2) => ({
  texts: Array.from({ length: texts }, (_, i) => `${MARKER} text ${i}`),
  rules: Array.from({ length: rules }, (_, i) => `no ${MARKER} ${i}`),
});
const start = (body: unknown = good()) => call("POST", "/web/tests", body);
const read = (id: string) => call("GET", `/web/tests/${id}`);
const rows = async () => (await pool.query("SELECT id, text_count, rule_count, status, ended_at IS NOT NULL AS ended FROM rule_tests ORDER BY created_at")).rows;
const counted = async () => (await pool.query("SELECT count FROM speed_limits")).rows.map((r) => r.count);
const pass = { result: "pass", broken: [] };
const flag = { result: "flag", broken: [1, 0] };

test("a test from start to done: the answers, the row, and nothing about OpenRouter", async () => {
  const made = await start({ ...good(), provider: "openrouter", expected: ["pass"] });
  assert.equal(made.status, 202);
  assert.equal(made.headers.get("cache-control"), "no-store");
  const id = made.body.id as string;
  assert.deepEqual(made.body, { id, state: "waiting", place: 1, waitSeconds: 3, secondsLeft: 9, total: 2, results: [], error: null });
  assert.deepEqual(await rows(), [{ id, text_count: 2, rule_count: 2, status: "running", ended: false }]);
  // Only the texts, the rules and a code for the visitor go to the gate.
  const sent = gate.seen.find((s) => s.method === "POST")!.body as Body;
  assert.deepEqual(Object.keys(sent).sort(), ["rules", "texts", "visitor"]);
  assert.match(sent.visitor, /^[0-9a-f]{64}$/);

  gate.setTest(id, { state: "running", place: 0, waitSeconds: 0, results: [flag] });
  const half = await read(id);
  assert.equal(half.headers.get("cache-control"), "no-store");
  assert.deepEqual([half.status, half.body.state, half.body.results], [200, "running", [flag]]);
  assert.equal((await rows())[0].status, "running");

  gate.setTest(id, { state: "done", place: 0, waitSeconds: 0, secondsLeft: 0, results: [flag, pass] });
  const done = await read(id.toUpperCase());
  assert.deepEqual(done.body, { id, state: "done", place: 0, waitSeconds: 0, secondsLeft: 0, total: 2, results: [flag, pass], error: null });
  assert.deepEqual(await rows(), [{ id, text_count: 2, rule_count: 2, status: "done", ended: true }]);
  assert.equal(openRouterCalls, 0);
});

test("10 texts and 500 characters are fine, more is 413, and the message names the place", async () => {
  assert.equal((await start(good(10, 8))).status, 202);
  const long = "😀".repeat(500);
  assert.equal((await start({ texts: [long, "x".repeat(500)], rules: ["r".repeat(500)] })).status, 202);
  await pool.query("DELETE FROM speed_limits");

  for (const [body, message] of [
    [good(11), "texts must contain at most 10 texts"],
    [{ texts: ["a", "b", "c", `${long}x`], rules: ["r"] }, "texts[3] must be at most 500 characters"],
    [good(1, 9), "rules must contain at most 8 rules"],
    [{ texts: ["a"], rules: ["r", "r".repeat(501)] }, "rules[1] must be at most 500 characters"],
  ] as const) {
    const answer = await start(body);
    assert.deepEqual([answer.status, answer.body], [413, { error: "input_too_large", message }]);
  }
  for (const body of [
    [],
    "{",
    {},
    { texts: ["a"] },
    { rules: ["r"] },
    { texts: [], rules: ["r"] },
    { texts: ["a"], rules: [] },
    { texts: "a", rules: ["r"] },
    { texts: ["a"], rules: "r" },
    { texts: ["a", ""], rules: ["r"] },
    { texts: ["  "], rules: ["r"] },
    { texts: [1], rules: ["r"] },
    { texts: [null], rules: ["r"] },
    { texts: ["a\u0000"], rules: ["r"] },
    { texts: ["\ud800"], rules: ["r"] },
    { texts: ["a"], rules: [""] },
    { texts: ["a"], rules: [1] },
    { texts: ["a"], rules: ["\udc00"] },
    // Both wrong and too long: the shape is reported.
    { texts: ["x".repeat(501)], rules: [1] },
  ]) {
    const answer = await start(body);
    assert.deepEqual([answer.status, answer.body.error], [400, "invalid_input"], JSON.stringify(body));
    assert.equal(answer.headers.get("cache-control"), "no-store");
  }
  // Bad input never takes one, and the gate is never asked.
  assert.deepEqual(await counted(), []);
  assert.equal(gate.count("POST", "/tests"), 2);
});

test("the 11th test in an hour is 429, also when 20 arrive at the same moment", async () => {
  const answers = await Promise.all(Array.from({ length: 20 }, () => start()));
  assert.equal(answers.filter((a) => a.status === 202).length, 10);
  const refused = answers.filter((a) => a.status === 429);
  assert.equal(refused.length, 10);
  for (const { body, headers } of refused) {
    const seconds = body.retryAfterSeconds;
    assert.deepEqual(body, { error: "too_many_tests", message: "Too many tests in one hour. Please try again later.", retryAfterSeconds: seconds, limit: 10 });
    assert.ok(Number.isInteger(seconds) && seconds >= 1 && seconds <= 3600);
    assert.equal(headers.get("retry-after"), String(seconds));
  }
  assert.equal(gate.count("POST", "/tests"), 10);
  assert.equal((await rows()).length, 10);
});

const REFUSED: [string, Raw, number, Body][] = [
  ["busy", { status: 503, body: { error: "busy", waitSeconds: 200 } }, 503, { error: "busy", waitSeconds: 200 }],
  ["not ready", { status: 503, body: { error: "not_ready" } }, 503, { error: "server_down" }],
  ["already running", { status: 429, body: { error: "test_running" } }, 429, { error: "test_running", message: "You already have a test running. Please wait until it is done." }],
  ["an old gate", { status: 404, body: { error: "not_found" } }, 503, { error: "server_down" }],
  ["nonsense", { status: 202, raw: `<html>${MARKER}</html>` }, 503, { error: "server_down" }],
];

for (const [name, raw, status, body] of REFUSED) {
  test(`${name}: the answer, no row, and the test is given back`, async () => {
    gate.createTestAnswer = raw;
    for (let i = 0; i < 11; i++) {
      const answer = await start();
      assert.deepEqual([answer.status, answer.body], [status, body]);
      assert.equal(answer.headers.get("retry-after"), name === "busy" ? "200" : null);
    }
    assert.deepEqual(await counted(), []);
    assert.deepEqual(await rows(), []);
    gate.createTestAnswer = null;
    assert.equal((await start()).status, 202);
    assert.deepEqual(await counted(), [1]);
    assert.equal(openRouterCalls, 0);
    assert.ok(!logs.join("\n").includes(MARKER));
  });
}

test("the last one is given back too, and only that one", async () => {
  for (let i = 0; i < 9; i++) assert.equal((await start()).status, 202);
  gate.createTestAnswer = { status: 503, body: { error: "busy", waitSeconds: 200 } };
  for (let i = 0; i < 3; i++) assert.equal((await start()).status, 503);
  assert.deepEqual(await counted(), [9]);
  gate.createTestAnswer = null;
  assert.equal((await start()).status, 202);
  assert.equal((await start()).status, 429);
});

test("giving back goes to the window it was taken from, also when a new hour has begun", async () => {
  const before = new Date(Math.floor(Date.now() / 3_600_000 - 1) * 3_600_000);
  await pool.query("INSERT INTO speed_limits (bucket, window_start, count) VALUES ('b', $1, 2)", [before]);
  const now = await take("b", { max: 10, window: "hour" });
  assert.ok(now.ok);
  await giveBack("b", before);
  assert.deepEqual((await counted()).sort(), [1, 1]);
  await giveBack("b", before);
  assert.deepEqual(await counted(), [1]);
  await giveBack("b", now.windowStart);
  assert.deepEqual(await counted(), []);
  await giveBack("b", now.windowStart); // nothing to give back to
  // A take and a give back at the same moment never lose each other.
  for (let i = 0; i < 5; i++) await take("c", { max: 100, window: "hour" });
  const taken = await take("c", { max: 100, window: "hour" });
  assert.ok(taken.ok);
  await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? giveBack("c", taken.windowStart) : take("c", { max: 100, window: "hour" }))));
  assert.deepEqual(await counted(), [6]);
});

test("when giving back fails it is logged, and the visitor still gets the real answer", async () => {
  mockReservationQueries(async (sql, run) => {
    if (sql.includes("FOR UPDATE")) throw new Error("the database is away");
    return run();
  });
  gate.createTestAnswer = { status: 503, body: { error: "busy", waitSeconds: 200 } };
  const answer = await start();
  assert.deepEqual([answer.status, answer.body], [503, { error: "busy", waitSeconds: 200 }]);
  assert.match(logs.join("\n"), /Failed to give a test back/);
});

test("a row that can't be saved: the gate drops the test, 500, and it is given back", async () => {
  await pool.query("ALTER TABLE rule_tests ADD CONSTRAINT refuse CHECK (false) NOT VALID");
  try {
    const answer = await start();
    assert.equal(answer.status, 500);
    assert.equal(gate.count("DELETE", "/tests/"), 1);
    assert.equal(gate.tests.size, 0);
    assert.deepEqual(await counted(), []);
    assert.ok(!logs.join("\n").includes(MARKER));
  } finally {
    await pool.query("ALTER TABLE rule_tests DROP CONSTRAINT refuse");
  }
});

test("10 tests in an hour don't touch the 5 checks a minute, and the other way round", async () => {
  const check = () => call("POST", "/web/checks", { text: "Hello there.", rules: ["be nice"] });
  for (let i = 0; i < 10; i++) assert.equal((await start()).status, 202);
  assert.equal((await start()).status, 429);
  for (let i = 0; i < 5; i++) assert.equal((await check()).status, 202);
  assert.equal((await check()).status, 429);
  await pool.query("DELETE FROM speed_limits");
  for (let i = 0; i < 6; i++) await check();
  for (let i = 0; i < 10; i++) assert.equal((await start()).status, 202);
  await pool.query("DELETE FROM checks");
});

test("our server down: 503, no row, and OpenRouter is never called", async () => {
  for (const url of ["", "http://127.0.0.1:1"]) {
    process.env.GATE_URL = url;
    const answer = await start();
    assert.deepEqual([answer.status, answer.body], [503, { error: "server_down" }]);
  }
  assert.deepEqual(await rows(), []);
  assert.deepEqual(await counted(), []);
  assert.equal(openRouterCalls, 0);
});

test("a test the gate has forgotten: what the answer says depends on the row", async () => {
  const forgotten = async (status: string) => {
    const { body } = await start();
    await pool.query("UPDATE rule_tests SET status = $2 WHERE id = $1", [body.id, status]);
    gate.tests.delete(body.id);
    const answer = await read(body.id);
    assert.equal(answer.status, 200);
    const { state, results, total } = answer.body;
    assert.deepEqual([state, results, total], ["failed", [], 2]);
    return { id: body.id as string, error: answer.body.error };
  };
  const running = await forgotten("running");
  assert.equal(running.error, "server_stopped");
  assert.equal((await pool.query("SELECT status FROM rule_tests WHERE id = $1", [running.id])).rows[0].status, "failed");
  assert.equal((await read(running.id)).body.error, "test_expired");
  assert.equal((await forgotten("done")).error, "test_expired");
  assert.equal((await forgotten("failed")).error, "test_expired");
  assert.equal((await forgotten("left")).error, "left");
});

test("a failed test: server_down becomes server_stopped, the others stay, and the results stay", async () => {
  for (const [error, shown] of [["server_down", "server_stopped"], ["too_long", "too_long"], ["model_error", "model_error"]]) {
    const { body } = await start();
    gate.setTest(body.id, { state: "failed", place: 0, results: [pass], error });
    const answer = await read(body.id);
    assert.deepEqual([answer.body.state, answer.body.error, answer.body.results], ["failed", shown, [pass]]);
    const row = await pool.query("SELECT status, ended_at FROM rule_tests WHERE id = $1", [body.id]);
    assert.equal(row.rows[0].status, "failed");
    assert.ok(row.rows[0].ended_at);
  }
});

test("leaving: the gate drops the test, the row is left, and a late answer can't change it", async () => {
  const { body } = await start();
  const gone = await call("DELETE", `/web/tests/${body.id}`);
  assert.deepEqual([gone.status, gone.body], [200, { id: body.id, left: true }]);
  assert.equal(gone.headers.get("cache-control"), "no-store");
  assert.equal(gate.tests.size, 0);
  assert.equal((await rows())[0].status, "left");
  assert.equal((await read(body.id)).body.error, "left");

  // Leaving a finished test leaves its row as it ended.
  const second = await start();
  gate.setTest(second.body.id, { state: "done", results: [pass, pass] });
  await read(second.body.id);
  await call("DELETE", `/web/tests/${second.body.id}`);
  assert.equal((await rows())[1].status, "done");
});

test("an unknown or bad id is 404, and our server isn't asked", async () => {
  for (const id of ["nope", randomUUID(), `${randomUUID()}x`]) {
    for (const method of ["GET", "DELETE"]) {
      const answer = await call(method, `/web/tests/${id}`);
      assert.deepEqual([answer.status, answer.body], [404, { error: "unknown_test" }]);
    }
  }
  assert.equal(gate.seen.length, 0);
});

test("anything unexpected from the gate is server_unreachable on a read, and the row isn't touched", async () => {
  const { body } = await start();
  const id = body.id as string;
  const view = (fields: Body): Raw => ({ status: 200, body: testView(id, 2, { state: "running", ...fields }) });
  for (const raw of [
    view({ id: randomUUID() }),
    view({ state: "deciding" }),
    view({ total: 3 }),
    view({ place: -1 }),
    view({ secondsLeft: "9" }),
    view({ results: "none" }),
    view({ results: [pass, pass, pass] }),
    view({ results: [{ result: "maybe", broken: [] }] }),
    view({ results: [{ result: "flag", broken: [] }] }),
    view({ results: [{ result: "pass", broken: [0] }] }),
    view({ results: [{ result: "flag", broken: [2] }] }),
    view({ results: [{ result: "flag", broken: [0, 0] }] }),
    view({ results: [null] }),
    view({ state: "done", results: [pass] }),
    view({ state: "waiting", results: [pass] }),
    view({ state: "failed" }),
    view({ state: "failed", error: MARKER }),
    view({ error: "too_long" }),
    { status: 200, raw: MARKER },
    { status: 500, body: {} },
    // An older gate, put back while a test was running.
    { status: 404, body: { error: "not_found" } },
  ] as Raw[]) {
    gate.interrupt = [raw];
    const answer = await read(id);
    assert.deepEqual([answer.status, answer.body], [503, { error: "server_unreachable" }], JSON.stringify(raw));
  }
  assert.equal((await rows())[0].status, "running");
  assert.ok(!logs.join("\n").includes(MARKER));
  // Extra fields are not passed on.
  gate.interrupt = [view({ texts: [MARKER], visitor: MARKER, results: [{ ...pass, text: MARKER }] })];
  const answer = await read(id);
  assert.equal(answer.status, 200);
  assert.ok(!JSON.stringify(answer.body).includes(MARKER) && !("models" in answer.body));
});

test("a new test the gate describes wrongly is dropped, and no row is saved", async () => {
  const id = randomUUID();
  for (const raw of [testView(id, 3), testView(id, 2, { state: "done", results: [pass, pass] })]) {
    gate.createTestAnswer = { status: 202, body: raw };
    assert.equal((await start()).status, 503);
  }
  assert.equal(gate.count("DELETE", `/tests/${id}`), 2);
  assert.deepEqual(await rows(), []);
});

test("rows still running after 15 minutes become left when a new test starts, which never fails because of it", async () => {
  const old = randomUUID();
  const recent = randomUUID();
  await pool.query(
    "INSERT INTO rule_tests (id, created_at, text_count, rule_count) VALUES ($1, now() - interval '16 minutes', 1, 1), ($2, now() - interval '14 minutes', 1, 1)",
    [old, recent],
  );
  assert.equal((await start()).status, 202);
  assert.deepEqual((await rows()).slice(0, 2).map((r) => [r.id, r.status, r.ended]), [[old, "left", true], [recent, "running", false]]);

  const query = pool.query.bind(pool);
  mock.method(pool, "query", (sql: any, ...rest: any[]) =>
    String(sql).includes("interval '15 minutes'") ? Promise.reject(new Error("the database is away")) : (query as any)(sql, ...rest),
  );
  assert.equal((await start()).status, 202);
  assert.match(logs.join("\n"), /Failed to mark old running tests/);
});

test("the daily cleanup deletes tests older than 90 days and counts them", async () => {
  const kept = randomUUID();
  await pool.query(
    "INSERT INTO rule_tests (id, created_at, text_count, rule_count) VALUES ($1, now() - interval '91 days', 1, 1), ($2, now() - interval '89 days', 1, 1)",
    [randomUUID(), kept],
  );
  const answer = await cleanup();
  assert.equal(answer.status, 200);
  assert.equal(answer.body.rule_tests, 1);
  assert.deepEqual((await rows()).map((r) => r.id), [kept]);
  assert.match(logs.join("\n"), /rule_tests 1/);
});

test("after tests, no text and no rule is in any table or log line, also when things go wrong", async () => {
  const { body } = await start(good(10, 8));
  gate.setTest(body.id, { state: "done", results: Array(10).fill(flag) });
  await read(body.id);
  const second = await start();
  gate.interrupt = [{ status: 200, raw: `${MARKER} not json` }];
  await read(second.body.id);
  await call("DELETE", `/web/tests/${second.body.id}`);
  gate.createTestAnswer = { status: 400, body: { error: "invalid_input", message: MARKER } };
  await start();
  await call("POST", "/web/tests", `{"texts": ["${MARKER}`);
  const saved = await everything(pool);
  assert.match(saved, /rule_tests: /);
  assert.ok(!saved.includes(MARKER), "saved in a table");
  assert.ok(logs.length > 0 && !logs.join("\n").includes(MARKER), "in a log line");
});
