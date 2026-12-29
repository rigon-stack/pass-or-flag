// Tests of rules: up to 10 texts in a line of their own, behind every normal check. Each test starts its own gate, and the
// fake Ollama can hold every d3 request until the test lets it go, so the order never depends on timing.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const SECRET = "a-test-secret-that-is-long-enough-1234";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ollama, ollamaUrl;
const running = [];
// hold: d3 answers only when released. replies: what d3 does for the next requests ("empty", "drop"), then normal.
// seen: the texts d3 got, in order. held: the requests that wait. aborted: the texts whose request the gate gave up.
let hold, replies, seen, held, aborted, explained;

before(async () => {
  ollama = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : null;
    const reply = (data) => res.end(JSON.stringify(data));
    if (req.url === "/api/ps") return reply({ models: [{ name: "d3:4b" }, { name: "gemma4:e4b" }] });
    if (req.url !== "/v1/systemone") {
      if (!body.messages[1].content.includes("Hello.")) explained++;
      return reply({ message: { content: JSON.stringify(Object.fromEntries(body.format.required.map((n) => [n, { words: null, reason: "Because." }]))) } });
    }
    const answers = () => ({
      answers: Object.fromEntries(Object.entries(body.questions).map(([k, q]) => [k, { choice: body.state.includes(q.instructions.split("Rule: no ")[1]) ? "broken" : "ok" }])),
    });
    if (body.state === "Hello.") return reply(answers());
    seen.push(body.state);
    res.on("close", () => {
      if (!res.writableFinished) aborted.push(body.state);
    });
    const how = replies.shift();
    const answer = () => {
      if (how === "drop") return req.socket.destroy();
      reply(how === "empty" ? { answers: {} } : answers());
    };
    if (hold) held.push(answer);
    else answer();
  });
  await new Promise((r) => ollama.listen(0, "127.0.0.1", r));
  ollamaUrl = `http://127.0.0.1:${ollama.address().port}`;
});
after(() => {
  for (const gate of running) gate.kill();
  ollama.closeAllConnections();
  ollama.close();
});

const freePort = async () => {
  const s = createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
};

async function waitFor(what, done) {
  for (let i = 0; i < 500; i++) {
    const value = await done();
    if (value) return value;
    await sleep(10);
  }
  throw new Error(`never: ${what}`);
}

async function startGate(env = {}) {
  // The gate of the test before is stopped first, so none of its requests can show up in this one.
  for (const gate of running.splice(0)) {
    const gone = new Promise((r) => gate.once("exit", r));
    gate.kill();
    await gone;
  }
  ollama.closeAllConnections();
  await sleep(50);
  hold = false;
  replies = [];
  seen = [];
  held = [];
  aborted = [];
  explained = 0;
  const port = await freePort();
  const gate = spawn(process.execPath, [fileURLToPath(new URL("./gate.mjs", import.meta.url))], {
    env: { PATH: process.env.PATH, GATE_SECRET: SECRET, GATE_PORT: String(port), OLLAMA_URL: ollamaUrl, ...env },
  });
  running.push(gate);
  const it = { out: "", answers: "" };
  gate.stdout.on("data", (d) => (it.out += d));
  gate.stderr.on("data", (d) => (it.out += d));
  it.call = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { Authorization: `Bearer ${SECRET}` }, body: body && JSON.stringify(body) });
    const text = await res.text();
    it.answers += text;
    return { status: res.status, body: JSON.parse(text) };
  };
  it.add = (texts, visitor = "anna", rules = ["no kg"]) => it.call("POST", "/tests", { texts, rules, visitor });
  it.read = (id) => it.call("GET", `/tests/${id}`);
  it.until = (id, state) => waitFor(`test ${state}`, async () => {
    const { body } = await it.read(id);
    return body.state === state && body;
  });
  // Lets the request that waits now go, once it is there.
  it.release = async () => (await waitFor("a held request", () => held.shift()))();
  it.reached = (count) => waitFor(`${count} requests`, () => seen.length >= count);
  await waitFor("ready", () => it.out.includes("ready"));
  return it;
}

const texts = (n, mark = "text") => Array.from({ length: n }, (_, i) => `${mark} ${i}`);
const FULL = Array.from({ length: 10 }, (_, i) => `${i}`.padEnd(500, "x"));
const EIGHT = Array(8).fill("no y");

test("10 texts run to the end, in order, with the right rules, and gemma is never asked", async () => {
  const gate = await startGate();
  const sent = Array.from({ length: 10 }, (_, i) => `number ${i}${i % 2 ? " kg" : ""}${i % 3 ? "" : " pill"}`);
  const made = await gate.add(sent, "anna", ["no kg", "no pill"]);
  assert.equal(made.status, 202);
  assert.equal(made.body.total, 10);
  const done = await gate.until(made.body.id, "done");
  assert.deepEqual(seen, sent.flatMap((text) => [text, text])); // one request per rule
  assert.deepEqual(done.results, sent.map((_, i) => {
    const broken = [...(i % 2 ? [0] : []), ...(i % 3 ? [] : [1])];
    return { result: broken.length ? "flag" : "pass", broken };
  }));
  assert.equal(explained, 0);
  assert.deepEqual([done.place, done.waitSeconds, done.secondsLeft, done.error], [0, 0, 0, null]);
  assert.deepEqual(done.models, { decider: "d3:4b", explainer: "gemma4:e4b" });
});

test("a normal check in the middle of a test runs right after the current text", async () => {
  const gate = await startGate();
  hold = true;
  const made = await gate.add(texts(4));
  await gate.release();
  await gate.reached(2);
  assert.equal((await gate.call("POST", "/jobs", { text: "normal", rules: ["no kg"], visitor: "ben" })).status, 202);
  for (let i = 0; i < 4; i++) await gate.release();
  await gate.until(made.body.id, "done");
  assert.deepEqual(seen, ["text 0", "text 1", "normal", "text 2", "text 3"]);
});

test("while a test runs, the status and a normal check's wait count only the current text", async () => {
  const gate = await startGate();
  hold = true;
  const made = await gate.add(FULL, "anna", EIGHT); // about 15 s a text, 150 s in all
  await gate.reached(1);
  const { body: status } = await gate.call("GET", "/status");
  assert.equal(status.waiting, 1);
  assert.equal(status.busy, false);
  assert.ok(status.waitSeconds > 0 && status.waitSeconds <= 16, String(status.waitSeconds));
  const job = await gate.call("POST", "/jobs", { text: "normal", rules: ["no kg"] });
  assert.equal(job.status, 202);
  assert.equal(job.body.place, 2);
  assert.ok(job.body.waitSeconds <= 16, String(job.body.waitSeconds));
  const now = (await gate.read(made.body.id)).body;
  assert.equal(now.state, "running");
  assert.ok(now.secondsLeft > 140, String(now.secondsLeft));
});

test("one test per visitor; others wait in their order; the same visitor can still make a normal check", async () => {
  const gate = await startGate();
  hold = true;
  const first = await gate.add(FULL.slice(0, 2), "anna", EIGHT);
  assert.deepEqual([first.body.state, first.body.place, first.body.waitSeconds], ["running", 0, 0]);
  const again = await gate.add(texts(1), "anna");
  assert.deepEqual([again.status, again.body], [429, { error: "test_running" }]);
  const second = await gate.add(texts(2, "ben"), "ben");
  const third = await gate.add(texts(1, "cleo"), "cleo");
  assert.deepEqual([second.body.state, second.body.place, third.body.place], ["waiting", 1, 2]);
  assert.ok(second.body.waitSeconds >= 28 && second.body.secondsLeft > second.body.waitSeconds);
  assert.ok(third.body.waitSeconds > second.body.waitSeconds);
  assert.equal((await gate.add(texts(1), "ben")).status, 429); // a waiting test is unfinished too
  assert.equal((await gate.call("POST", "/jobs", { text: "normal", rules: ["no kg"], visitor: "anna" })).status, 202);
  for (let i = 0; i < 2 * 8 + 1; i++) await gate.release(); // anna's two texts and the normal check between them
  await gate.reached(2 * 8 + 1 + 1);
  assert.equal((await gate.read(second.body.id)).body.state, "running");
  assert.equal((await gate.read(third.body.id)).body.place, 1);
  // A finished test doesn't block the next one.
  assert.equal((await gate.add(texts(1), "anna")).status, 202);
});

test("deleted in the middle of a text: the request is stopped, the line moves on, the visitor can start again", async () => {
  const gate = await startGate();
  hold = true;
  const first = await gate.add(texts(3, "anna"), "anna");
  const second = await gate.add(texts(1, "ben"), "ben");
  await gate.reached(1);
  assert.deepEqual((await gate.call("DELETE", `/tests/${first.body.id}`)).body, { ok: true });
  await gate.reached(2);
  assert.deepEqual(aborted, ["anna 0"]);
  assert.deepEqual(seen, ["anna 0", "ben 0"]);
  assert.deepEqual(await gate.read(first.body.id), { status: 404, body: { error: "unknown_test" } });
  held.shift(); // the request that was given up
  await gate.release();
  assert.deepEqual((await gate.until(second.body.id, "done")).results, [{ result: "pass", broken: [] }]);
  assert.equal((await gate.add(texts(1), "anna")).status, 202);
  assert.match(gate.out, /test [0-9a-f]{8} left, 3 texts, 1 rules, 18 chars/);
});

test("dropped because nobody asks: the line moves on and the visitor can start again", async () => {
  const gate = await startGate({ ABANDONED_MS: "700" });
  hold = true;
  const gone = await gate.add(texts(3, "anna"), "anna");
  const second = await gate.add(texts(1, "ben"), "ben");
  await waitFor("the second test to start", async () => {
    await gate.read(second.body.id); // ben keeps asking, anna doesn't
    return seen.includes("ben 0");
  });
  assert.deepEqual(aborted, ["anna 0"]);
  assert.equal((await gate.read(gone.body.id)).status, 404);
  assert.equal((await gate.add(texts(1), "anna")).status, 202);
});

test("one bad answer from d3 is tried again; two in a row end the test, with the earlier results still there", async () => {
  const gate = await startGate();
  replies = [undefined, "empty"];
  const once = await gate.add(texts(3));
  assert.equal((await gate.until(once.body.id, "done")).results.length, 3);
  assert.deepEqual(seen, ["text 0", "text 1", "text 1", "text 2"]);

  seen = [];
  replies = [undefined, "empty", "empty"];
  const twice = await gate.add(texts(3));
  const failed = await gate.until(twice.body.id, "failed");
  assert.deepEqual([failed.error, failed.results, failed.secondsLeft], ["model_error", [{ result: "pass", broken: [] }], 0]);
  assert.deepEqual(seen, ["text 0", "text 1", "text 1"]);

  // Each text has its own try.
  seen = [];
  replies = ["empty", undefined, "empty"];
  const each = await gate.add(texts(2));
  assert.equal((await gate.until(each.body.id, "done")).results.length, 2);
});

test("a text that takes too long, or Ollama gone, fails the whole test at once", async () => {
  const gate = await startGate({ STEP_TIMEOUT_MS: "300", PING_MS: "100" });
  hold = true;
  const slow = await gate.add(texts(2));
  assert.equal((await gate.until(slow.body.id, "failed")).error, "too_long");
  assert.equal(seen.length, 1);
  hold = false;
  seen = [];
  replies = ["drop"];
  const down = await gate.add(texts(2));
  assert.equal((await gate.until(down.body.id, "failed")).error, "server_down");
  assert.equal(seen.length, 1);
});

test("busy at MAX_TEST_WAIT_SECONDS, while a normal check still gets in", async () => {
  const gate = await startGate({ MAX_TEST_WAIT_SECONDS: "20" });
  hold = true;
  assert.equal((await gate.add(FULL, "anna", EIGHT)).status, 202);
  const busy = await gate.add(texts(1), "ben");
  assert.equal(busy.status, 503);
  assert.equal(busy.body.error, "busy");
  assert.ok(busy.body.waitSeconds > 20);
  assert.equal((await gate.call("GET", "/status")).body.busy, false);
  assert.equal((await gate.call("POST", "/jobs", { text: "normal", rules: ["no kg"] })).status, 202);
});

test("a test older than its time in all fails as too_long, also while it is asked about", async () => {
  const gate = await startGate({ MAX_TEST_MS: "800" });
  hold = true;
  const made = await gate.add(texts(3));
  await gate.release();
  const failed = await gate.until(made.body.id, "failed");
  assert.equal(failed.error, "too_long");
  assert.equal(failed.results.length, 1);
  assert.deepEqual(aborted, ["text 1"]);
  assert.equal((await gate.add(texts(1))).status, 202);
});

test("a finished test is forgotten after KEEP_MS", async () => {
  const gate = await startGate({ KEEP_MS: "300" });
  const made = await gate.add(texts(1));
  await gate.until(made.body.id, "done");
  await waitFor("forgotten", async () => (await gate.read(made.body.id)).status === 404);
});

test("no text, rule or visitor in the log or the answers", async () => {
  const gate = await startGate();
  const made = await gate.add(["secrettext kg", "secretother"], "secretvisitor", ["no kg", "no secretrule"]);
  await gate.until(made.body.id, "done");
  replies = ["empty", "empty"];
  const failed = await gate.add(["secrettext"], "secretvisitor", ["no secretrule"]);
  await gate.until(failed.body.id, "failed");
  await waitFor("both log lines", () => gate.out.match(/ test [0-9a-f]{8} /g)?.length === 2);
  assert.match(gate.out, /done, 2 texts, 2 rules, 24 chars, [\d.]+ s running, [\d.]+ s since sent/);
  assert.ok(!gate.out.includes("secret") && !gate.answers.includes("secret"));
});

test("bad input, a wrong route, and not ready", async () => {
  const gate = await startGate();
  const good = { texts: ["a"], rules: ["r"], visitor: "anna" };
  for (const bad of [
    [],
    { ...good, texts: undefined },
    { ...good, texts: [] },
    { ...good, texts: "a" },
    { ...good, texts: Array(11).fill("a") },
    { ...good, texts: [""] },
    { ...good, texts: [1] },
    { ...good, texts: ["x".repeat(501)] },
    { ...good, rules: [] },
    { ...good, rules: Array(9).fill("r") },
    { ...good, rules: ["r".repeat(501)] },
    { ...good, visitor: undefined },
    { ...good, visitor: "not a code" },
  ]) {
    assert.equal((await gate.call("POST", "/tests", bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal(seen.length, 0);
  assert.equal((await gate.call("POST", "/tests", { ...good, texts: Array(10).fill("😀".repeat(500)) })).status, 202);
  assert.equal((await gate.call("GET", "/tests/nope")).status, 404);
  assert.equal((await gate.call("PUT", "/tests")).status, 405);
  assert.equal((await gate.call("GET", "/tests/a/b/c")).status, 404);

  const port = await freePort();
  const notReady = spawn(process.execPath, [fileURLToPath(new URL("./gate.mjs", import.meta.url))], {
    env: { PATH: process.env.PATH, GATE_SECRET: SECRET, GATE_PORT: String(port), OLLAMA_URL: "http://127.0.0.1:1" },
  });
  running.push(notReady);
  const res = await waitFor("an answer", () =>
    fetch(`http://127.0.0.1:${port}/tests`, { method: "POST", headers: { Authorization: `Bearer ${SECRET}` }, body: JSON.stringify(good) }).catch(() => null),
  );
  assert.deepEqual([res.status, await res.json()], [503, { error: "not_ready" }]);
});
