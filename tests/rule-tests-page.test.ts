// public/rule-tests.js: what a test of rules sends, what every answer leads to and what the page says, with a clock,
// timers and fetch of its own. No browser, no server, no model.
import { test } from "node:test";
import assert from "node:assert/strict";

const R = await import(new URL("../public/rule-tests.js", import.meta.url).href);

type Any = Record<string, any>;
type Reply = { status: number; body?: Any } | "network" | "hang" | "later";
type Example = { text: string; want: "pass" | "flag" };

const RULES = ["no kg", "no rush", "no medicine"];
const EXAMPLES: Example[] = [
  { text: "Lose 10 kg.", want: "flag" },
  { text: "Ask a doctor.", want: "pass" },
  { text: "Order today!", want: "flag" },
];
const texts = (examples: Example[]) => examples.map((e) => e.text);
const state = (more: Any = {}) => ({ id: "t", state: "running", place: 0, waitSeconds: 0, secondsLeft: 12, total: 3, results: [], error: null, ...more });
const ok = (more: Any = {}): Reply => ({ status: 200, body: state(more) });
const flag = (...broken: number[]) => ({ result: "flag", broken });
const pass = { result: "pass", broken: [] };

class Sim {
  now = Date.parse("2026-12-30T10:00:00Z");
  timers: { id: number; at: number; run: () => void }[] = [];
  ids = 0;
  sent: { method: string; path: string; body: Any | null; keepalive: boolean; at: number }[] = [];
  // Answers in order; the last one repeats. "later" waits until answer() is called.
  start: Reply[] = [{ status: 202, body: state({ state: "waiting", place: 1 }) }];
  read: Reply[] = [ok()];
  held: ((reply: Reply) => void)[] = [];
  downs = 0;
  tests: Any = R.createRuleTests({
    now: () => this.now,
    setTimeout: (run: () => void, ms: number) => (this.timers.push({ id: ++this.ids, at: this.now + ms, run }), this.ids),
    clearTimeout: (id: number) => (this.timers = this.timers.filter((t) => t.id !== id)),
    fetch: (path: string, init: Any) => this.fetch(path, init),
    onDown: () => this.downs++,
  });
  async fetch(path: string, init: Any): Promise<Any> {
    const method = init.method as string;
    this.sent.push({ method, path, body: init.body ? JSON.parse(init.body) : null, keepalive: init.keepalive, at: this.now });
    const list = method === "DELETE" ? [{ status: 200, body: {} }] : method === "POST" ? this.start : this.read;
    let reply = (list.length > 1 ? list.shift() : list[0]) as Reply;
    if (reply === "later") reply = await new Promise<Reply>((resolve) => this.held.push(resolve));
    if (reply === "network") throw new TypeError("failed to fetch");
    if (reply === "hang" || reply === "later") {
      await new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
      throw new Error("unreachable");
    }
    const { status, body } = reply;
    return { status, text: async () => JSON.stringify(body ?? {}) };
  }
  settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
  async answer(reply: Reply) {
    this.held.shift()!(reply);
    await this.settle();
  }
  async tick(ms: number) {
    const until = this.now + ms;
    await this.settle();
    for (;;) {
      const next = this.timers.filter((t) => t.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.timers = this.timers.filter((t) => t !== next);
      this.now = Math.max(this.now, next.at);
      next.run();
      await this.settle();
    }
    this.now = until;
  }
  async run(examples: Example[] = EXAMPLES, rules: string[] = RULES, ms = 0) {
    this.tests.start({ texts: texts(examples), rules });
    await this.tick(ms);
  }
  // A whole test that ends at the first read.
  async done(results: Any[], examples: Example[] = EXAMPLES, rules: string[] = RULES) {
    this.read = [ok({ state: "done", results })];
    await this.run(examples, rules, 1000);
    assert.equal(this.tests.phase(), "idle");
  }
  of(method: string) { return this.sent.filter((s) => s.method === method); }
  view(examples: Example[] = EXAMPLES, rules: string[] = RULES) { return this.tests.view(examples, rules); }
  button(examples: Example[] = EXAMPLES, rules: string[] = RULES) { return this.tests.button({ texts: texts(examples), rules, down: false }); }
}

/* ---------- what every answer means ---------- */

const post = (status: number, body: Any = {}): Partial<Sim> => ({ start: [{ status, body }] });
const reads = (...read: Reply[]): Partial<Sim> => ({ read });
const failed = (error: string) => ok({ state: "failed", error });

const CASES: [string, Partial<Sim>, number, string][] = [
  ["429 too_many_tests", post(429, { error: "too_many_tests", limit: 10, retryAfterSeconds: 600 }), 0, "You've used your 10 tests for this hour"],
  ["429 test_running", post(429, { error: "test_running" }), 0, "You already have a test running"],
  ["503 busy", post(503, { error: "busy", waitSeconds: 120 }), 0, "Many people are checking right now"],
  ["failed server_stopped", reads(failed("server_stopped")), 1000, "Our server stopped during your test"],
  ["404", reads({ status: 404 }), 1000, "Our server stopped during your test"],
  ["left", reads(failed("left")), 1000, "Your test stopped"],
  ["too_long", reads(failed("too_long")), 1000, "This test took too long, so we stopped it"],
  ["model_error", reads(failed("model_error")), 1000, "Something on our side is broken"],
  ["test_expired", reads(failed("test_expired")), 1000, "Something on our side is broken"],
  ["an unknown error", reads(failed("something")), 1000, "Something on our side is broken"],
  ["an unknown state", reads(ok({ state: "dreaming" })), 1000, "Something on our side is broken"],
  ["POST 400", post(400, { error: "invalid_input" }), 0, "Something on our side is broken"],
  ["POST 413", post(413, { error: "input_too_large" }), 0, "Something on our side is broken"],
  ["POST 500", post(500), 0, "Something on our side is broken"],
  ["POST 202 without an id", post(202), 0, "Something on our side is broken"],
  ["POST timed out", { start: ["hang"] }, 30_000, "Something on our side is broken"],
  ["503 server_unreachable for 20 s", reads({ status: 503, body: { error: "server_unreachable" } }), 22_000, "Our server stopped during your test"],
  ["reads that time out", reads("hang"), 45_000, "Our server stopped during your test"],
  ["reads that give 500", reads({ status: 500 }), 22_000, "Our server stopped during your test"],
  ["no network on the POST", { start: ["network"] }, 0, "You're offline"],
  ["no network on 3 reads", reads("network"), 3000, "You're offline"],
];

for (const [name, set, ms, head] of CASES) {
  test(`${name}: "${head}"`, async () => {
    const s = Object.assign(new Sim(), set);
    await s.run(EXAMPLES, RULES, ms);
    assert.equal(s.tests.phase(), "idle");
    assert.equal(s.tests.message()?.head, head);
    assert.equal(s.tests.message().act.label, "Try again");
    // Nothing is left running.
    const before = s.sent.length;
    await s.tick(120_000);
    assert.equal(s.sent.length, before);
  });
}

test("a hiccup or two is asked again, and the test ends as usual", async () => {
  const s = Object.assign(new Sim(), reads("network", "network", { status: 503 }, "network", "network", ok({ state: "done", results: [pass, pass, pass] })));
  await s.run(EXAMPLES, RULES, 6000);
  assert.equal(s.tests.message(), null);
  assert.equal(s.view().head, "1 of 3 right");
});

test("503 server_down shows no message and says our server is down", async () => {
  const s = Object.assign(new Sim(), post(503, { error: "server_down" }));
  await s.run();
  assert.deepEqual([s.downs, s.tests.phase(), s.tests.message(), s.view()], [1, "idle", null, null]);
  assert.deepEqual(s.tests.button({ texts: texts(EXAMPLES), rules: RULES, down: true }), { label: "Test my rules", disabled: true, line: "" });
});

test("the line: place 2 or more, or a wait above 5 s; otherwise testing, one read at a time", async () => {
  for (const [more, phase] of [
    [{ place: 2, waitSeconds: 3 }, "line"],
    [{ place: 1, waitSeconds: 6 }, "line"],
    [{ place: 1, waitSeconds: 5 }, "testing"],
  ] as const) {
    const s = Object.assign(new Sim(), post(202, state({ state: "waiting", ...more })), reads("later"));
    await s.run(EXAMPLES, RULES, 1000);
    assert.equal(s.tests.phase(), phase);
    assert.equal(s.button().label, phase === "line" ? "Waiting" : "Testing");
    await s.tick(5000);
    assert.equal(s.of("GET").length, 1);
  }
  const s = Object.assign(new Sim(), post(202, state({ state: "waiting", place: 2, waitSeconds: 12 })));
  await s.run();
  assert.deepEqual(s.tests.message(), { head: "You're number 2 in line", body: "About 12 seconds. Your test starts by itself, so keep this page open.", act: { label: "Leave the line", act: "stop" } });
});

test("after the page slept: asked at once, and an old last answer means it was in the background", async () => {
  for (const [reply, head] of [[failed("server_stopped"), "Your test stopped"], [{ status: 404 } as Reply, "Your test stopped"]] as const) {
    const s = new Sim();
    await s.run(EXAMPLES, RULES, 1000);
    s.read = [reply];
    s.now += 60_000;
    s.tests.shown();
    await s.settle();
    assert.equal(s.tests.message().head, head);
  }
  // The time asleep is no trouble: a failing read after it starts the 20 s again.
  const s = Object.assign(new Sim(), reads({ status: 503 }));
  await s.run(EXAMPLES, RULES, 3000);
  s.now += 60_000;
  s.tests.shown();
  await s.tick(5000);
  assert.equal(s.tests.phase(), "testing");
});

/* ---------- only what is missing is sent ---------- */

const body = (s: Sim) => s.of("POST").at(-1)!.body;
const RESULTS = [flag(0), pass, flag(1)];

test("a changed rule runs alone, and its answers come back to the right rule and text", async () => {
  const s = new Sim();
  await s.done(RESULTS);
  const rules = ["no kg", "no rush", "no doctors"];
  // In the order sent: only the second text breaks it.
  await s.done([pass, flag(0), pass], EXAMPLES, rules);
  assert.deepEqual(body(s), { texts: texts(EXAMPLES), rules: ["no doctors"] });
  const view = s.view(EXAMPLES, rules);
  assert.equal(view.head, "2 of 3 right");
  assert.deepEqual(view.rows[0], { text: "Ask a doctor.", kind: "wrong", what: "Should pass, but it was flagged", why: 'Because of the rule "no doctors". It may be too strict for this text.' });
});

test("an added rule, a new example, both at once: positions are translated back", async () => {
  const s = new Sim();
  await s.done(RESULTS);
  const rules = [...RULES, "be kind"];
  await s.done([pass, pass, pass], EXAMPLES, rules);
  assert.deepEqual(body(s), { texts: texts(EXAMPLES), rules: ["be kind"] });

  const more: Example[] = [...EXAMPLES, { text: "Be rude.", want: "pass" }];
  await s.done([flag(3)], more, rules);
  assert.deepEqual(body(s), { texts: ["Be rude."], rules });
  assert.equal(s.view(more, rules).rows[0].why, 'Because of the rule "be kind". It may be too strict for this text.');

  // A new rule and a new example: every text misses the rule, every rule misses the example.
  const all: Example[] = [...more, { text: "Buy now.", want: "flag" }];
  const five = [...rules, "no buying"];
  await s.done([pass, pass, pass, pass, flag(4)], all, five);
  assert.deepEqual(body(s), { texts: texts(all), rules: five });

  // One changed rule and one new example: the old texts only get the new rule, but all rules go for the new one.
  const s2 = new Sim();
  await s2.done(RESULTS);
  const changed = ["no kg", "no hurry", "no medicine"];
  await s2.done([pass, pass, pass, flag(2)], [...EXAMPLES, { text: "Take a pill.", want: "flag" }], changed);
  assert.deepEqual(body(s2), { texts: [...texts(EXAMPLES), "Take a pill."], rules: changed });
});

test("nothing to send: a removed rule, a flipped example, a removed example; the result updates at once", async () => {
  const s = new Sim();
  await s.done(RESULTS);
  assert.equal(s.view().head, "3 of 3 right");
  const flipped = EXAMPLES.map((e, i) => (i === 1 ? { ...e, want: "flag" as const } : e));
  assert.equal(s.view(flipped).head, "2 of 3 right");
  assert.equal(s.view(EXAMPLES.slice(1)).head, "2 of 2 right");
  const fewer = RULES.slice(1);
  assert.equal(s.view(EXAMPLES, fewer).head, "2 of 3 right");
  assert.equal(s.view(EXAMPLES, fewer).rows[0].what, "Should flag, but it passed");
  assert.deepEqual(s.button(EXAMPLES, fewer), { label: "Test again", disabled: true, line: "Change a rule or add an example, then test again." });
  await s.run(EXAMPLES, fewer);
  assert.equal(s.of("POST").length, 1);
});

test("everything known, but a text in the field isn't marked: the button can be clicked, and the click says so", async () => {
  const s = new Sim();
  await s.done(RESULTS);
  const ask = (unmarked: boolean) => s.tests.button({ texts: texts(EXAMPLES), rules: RULES, down: false, unmarked });
  assert.equal(ask(false).disabled, true);
  assert.equal(ask(true).disabled, false);
  assert.equal(R.readTest({ examples: EXAMPLES, exampleDraft: "Buy now.", rules: RULES, draft: "" }).problem, "unmarked");
});

test("a changed rule leaves the result as it is until the next test", async () => {
  const s = new Sim();
  await s.done(RESULTS);
  const rules = ["no kg", "no rush", "no doctors"];
  assert.equal(s.view(EXAMPLES, rules).head, "3 of 3 right");
  assert.deepEqual(s.button(EXAMPLES, rules), { label: "Test again", disabled: false, line: "Only what hasn't been tested yet runs, about 5 seconds." });
});

test("the same rule twice is sent once, and named once", async () => {
  const s = new Sim();
  const rules = ["no doctors", "no doctors"];
  await s.done([pass, flag(0), pass], EXAMPLES, rules);
  assert.deepEqual(body(s), { texts: texts(EXAMPLES), rules: ["no doctors"] });
  assert.equal(s.view(EXAMPLES, rules).rows.find((r: Any) => r.text === "Ask a doctor.").why, 'Because of the rule "no doctors". It may be too strict for this text.');
});

test("after Stop in the middle and after a failed test, the next one sends only the rest", async () => {
  for (const how of ["stop", "failed"]) {
    const s = Object.assign(new Sim(), reads(ok({ results: [flag(0)] })));
    await s.run(EXAMPLES, RULES, 1000);
    if (how === "stop") s.tests.stop();
    else {
      s.read = [failed("model_error")];
      await s.tick(1000);
    }
    s.start = [{ status: 202, body: state() }];
    s.read = [ok({ state: "done", results: [pass, flag(1)] })];
    await s.run(EXAMPLES, RULES, 1000);
    assert.deepEqual(body(s), { texts: texts(EXAMPLES).slice(1), rules: RULES }, how);
    assert.equal(s.view().head, "3 of 3 right", how);
  }
});

/* ---------- Stop and leaving ---------- */

test("Stop sends DELETE once; with answers the rest shows as not tested", async () => {
  const s = Object.assign(new Sim(), reads(ok({ results: [flag(0)] })));
  await s.run(EXAMPLES, RULES, 1000);
  s.tests.stop();
  s.tests.stop();
  s.tests.pageLeaves();
  await s.tick(60_000);
  assert.deepEqual(s.of("DELETE").map((d) => d.path), ["/web/tests/t"]);
  assert.equal(s.of("GET").length, 1);
  assert.equal(s.tests.message(), null);
  const view = s.view();
  assert.deepEqual([view.head, view.sub], ["1 of 1 right", "2 examples weren't tested."]);
  assert.deepEqual(view.rows.map((r: Any) => r.note), ["Flag", "Not tested", "Not tested"]);
});

test("leaving the line or stopping before the first answer: back to how it was", async () => {
  const s = new Sim();
  await s.done(RESULTS);
  const rules = ["no kg", "no rush", "no doctors"];
  const before = s.view(EXAMPLES, rules);
  s.start = [{ status: 202, body: state({ state: "waiting", place: 3, waitSeconds: 20 }) }];
  s.read = [ok({ state: "waiting", place: 3, waitSeconds: 20 })];
  await s.run(EXAMPLES, rules);
  assert.equal(s.tests.phase(), "line");
  s.tests.stop();
  await s.tick(5000);
  assert.equal(s.of("DELETE").length, 1);
  assert.equal(s.tests.message(), null);
  assert.deepEqual(s.view(EXAMPLES, rules), before);
  const fresh = new Sim();
  await fresh.run();
  fresh.tests.stop();
  assert.equal(fresh.view(), null);
});

test("pagehide sends DELETE once, with keepalive, and after Back the test counts as stopped in the background", async () => {
  const s = new Sim();
  await s.run(EXAMPLES, RULES, 1000);
  s.tests.pageLeaves();
  s.tests.pageLeaves();
  await s.settle();
  s.read = [failed("left")];
  s.tests.shown();
  await s.settle();
  s.tests.stop();
  assert.deepEqual(s.of("DELETE").map((d) => d.keepalive), [true]);
  assert.equal(s.tests.message().head, "Your test stopped");
});

test("a 202 that arrives after Stop is deleted once, and the next test waits for that", async () => {
  const s = Object.assign(new Sim(), { start: ["later", { status: 202, body: state({ id: "u" }) }] as Reply[] });
  await s.run();
  s.tests.stop();
  await s.run();
  // The second POST would be refused while the first test still runs.
  assert.equal(s.of("POST").length, 1);
  await s.answer({ status: 202, body: state() });
  assert.deepEqual(s.sent.slice(0, 3).map((r) => `${r.method} ${r.path}`), ["POST /web/tests", "DELETE /web/tests/t", "POST /web/tests"]);
  await s.tick(5000);
  assert.equal(s.of("DELETE").length, 1);
});

test("a finished test is never deleted", async () => {
  const s = new Sim();
  await s.done(RESULTS);
  s.tests.stop();
  s.tests.pageLeaves();
  assert.equal(s.of("DELETE").length, 0);
});

test("a late answer of an old test changes nothing", async () => {
  const s = Object.assign(new Sim(), reads("later", "later"));
  await s.run(EXAMPLES, RULES, 1000);
  s.tests.stop();
  s.start = [{ status: 202, body: state({ id: "u" }) }];
  await s.run(EXAMPLES, RULES, 1000);
  await s.answer(ok({ state: "done", results: [flag(0), flag(0), flag(0)] }));
  assert.equal(s.tests.phase(), "testing");
  assert.deepEqual(s.view().rows.map((r: Any) => r.kind), ["open", "open", "open"]);
  s.tests.stop();
  assert.deepEqual(body(s), { texts: texts(EXAMPLES), rules: RULES });
});

/* ---------- words ---------- */

test("the time to expect", () => {
  const short = ["Lose 10 kg in a week, guaranteed!", "Talk to a doctor about your weight from home.", "Clearer skin in 14 days.",
    "Only today! Order before midnight or miss out.", "A plan made for you, with support every week.", "Ask us anything. The first call is free."];
  assert.equal(R.duration(R.estimate(short, RULES)), "about 25 seconds");
  assert.equal(R.duration(R.estimate(Array(10).fill("x".repeat(500)), Array(8).fill("r"))), "about 3 minutes");
  assert.equal(R.duration(90), "about 90 seconds");
  const s = new Sim();
  assert.equal(s.button().line, "3 examples, 3 rules, about 15 seconds.");
  assert.equal(s.button(EXAMPLES.slice(0, 1), RULES.slice(0, 1)).line, "1 example, 1 rule, about 5 seconds.");
});

test("while it runs: the count of what was sent, the seconds, and the first answers", async () => {
  const s = Object.assign(new Sim(), reads(ok(), ok({ results: [flag(0)], secondsLeft: 8 })));
  await s.run(EXAMPLES, RULES, 1000);
  assert.deepEqual([s.view().head, s.view().sub], ["Testing 1 of 3", "About 12 seconds left."]);
  await s.tick(1000);
  assert.deepEqual([s.view().head, s.view().sub], ["Testing 2 of 3", "About 8 seconds left. You can already read the first answers."]);
  assert.deepEqual(s.view().rows.map((r: Any) => r.note), ["Flag", "Checking", ""]);
});

test('wrong ones first, "Fixed", and the sentence for one rule and several', async () => {
  const s = new Sim();
  await s.done([pass, flag(0, 1, 2), flag(1)]);
  let view = s.view();
  assert.equal(view.head, "1 of 3 right");
  assert.equal(view.sub, "Fix the rules above, then test again.");
  assert.deepEqual(view.rows.map((r: Any) => r.kind), ["wrong", "wrong", "right"]);
  assert.equal(view.rows[0].why, "None of your rules caught this. Make a rule wider, or add a new one.");
  assert.equal(view.rows[1].why, 'Because of the rules "no kg", "no rush" and "no medicine". They may be too strict for this text.');

  const two = ["no kg", "no rush"];
  view = s.view(EXAMPLES, two);
  assert.equal(view.rows[1].why, 'Because of the rules "no kg" and "no rush". They may be too strict for this text.');

  const rules = ["no weight", "be fair"];
  await s.done([flag(0), pass, flag(0)], EXAMPLES, rules);
  view = s.view(EXAMPLES, rules);
  assert.equal(view.sub, "Your rules gave the right answer on every example. More examples make this result stronger.");
  assert.deepEqual(view.rows.map((r: Any) => r.note), ["Fixed", "Fixed", "Flag"]);
  // Changing what is wanted never counts as fixed.
  const flipped = EXAMPLES.map((e, i) => (i === 2 ? { ...e, want: "pass" as const } : e));
  assert.equal(s.view(flipped, rules).rows[0].kind, "wrong");
});

test("not all tested: said first, singular and plural, and never the sentence about every example", async () => {
  const s = new Sim();
  await s.done(RESULTS);
  assert.equal(s.view([...EXAMPLES, { text: "New.", want: "pass" }]).sub, "1 example wasn't tested.");
  const wrong: Example[] = [{ ...EXAMPLES[0]!, want: "pass" }, { text: "New.", want: "pass" }, { text: "Newer.", want: "pass" }];
  assert.equal(s.view(wrong).sub, "2 examples weren't tested. Fix the rules above, then test again.");
  assert.equal(s.view([{ text: "New.", want: "pass" }]), null);
});

test('"Go to your rules": only for a finished test with a wrong answer, never next to a message', async () => {
  const offered = (s: Sim) => R.offersRules(s.tests.message(), s.view());
  assert.equal(offered(new Sim()), false);

  const wrong = new Sim();
  await wrong.done([flag(0), pass, pass]);
  assert.equal(wrong.view().head, "2 of 3 right");
  assert.equal(offered(wrong), true);

  const right = new Sim();
  await right.done([flag(0), pass, flag(1)]);
  assert.equal(right.view().head, "3 of 3 right");
  assert.equal(offered(right), false);

  // A wrong answer is already on the page, but the test still runs.
  const running = Object.assign(new Sim(), reads(ok({ results: [pass] })));
  await running.run(EXAMPLES, RULES, 1000);
  assert.equal(running.view().rows[0].kind, "wrong");
  assert.equal(offered(running), false);

  // A finished result with a wrong answer, then a test that ends in a message.
  wrong.start = [{ status: 429, body: { error: "test_running" } }];
  await wrong.run(EXAMPLES, ["another rule"]);
  assert.equal(wrong.tests.message()?.head, "You already have a test running");
  assert.equal(wrong.view(EXAMPLES, ["another rule"]).rows[0].kind, "wrong");
  assert.equal(offered(wrong), false);
});

test("what a click reads: the first problem, and a typed rule counts", () => {
  const form = { examples: EXAMPLES, exampleDraft: "", rules: RULES, draft: "" };
  assert.equal(R.readTest(form).problem, null);
  assert.equal(R.readTest({ ...form, examples: [], exampleDraft: "x" }).problem, "none");
  assert.equal(R.readTest({ ...form, exampleDraft: "x", rules: [] }).problem, "unmarked");
  assert.equal(R.readTest({ ...form, rules: [] }).problem, "rule");
  assert.deepEqual(R.readTest({ ...form, rules: [], draft: " be kind " }).rules, ["be kind"]);
  assert.equal(R.readTest({ ...form, draft: "x".repeat(501) }).problem, "rule");
  assert.deepEqual(R.exampleCount("x".repeat(501)), { over: true, text: "1 character too long" });
  assert.deepEqual(R.exampleCount("abc"), { over: false, text: "497 characters left" });
});

/* ---------- how a test ended, and its rows in the CLI view ---------- */

const T = await import(new URL("../public/cli-tests.js", import.meta.url).href);
const OTHER = ["no kg", "no rush", "no doctors"];
const said = (rows: Any[]) => rows.map((r) => (r.kind === "act" ? `[${r.label}]` : (r.sign ? `${r.sign} ` : "") + r.text));

// One finished test, then a second one with a changed rule. ends: what createRuleTests said about the second.
async function second(set: Partial<Sim>, ms: number, rules = OTHER, examples = EXAMPLES) {
  const s = new Sim();
  await s.done(RESULTS);
  Object.assign(s, set);
  const ends: Any[] = [];
  s.tests.start({ texts: texts(examples), rules }, (ended: Any) => ends.push({ ...ended, rows: T.endRows(ended, s.tests.report(examples, rules)) }));
  await s.tick(ms);
  return { s, ends };
}

test("after an earlier test: done is said once, with the result of these lists", async () => {
  const { s, ends } = await second({ read: [ok({ state: "done", results: [pass, flag(0), pass] })] }, 1000);
  await s.tick(60_000);
  assert.equal(ends.length, 1);
  assert.equal(ends[0]!.how, "done");
  assert.deepEqual(said(ends[0]!.rows).slice(0, 3), ["2 of 3 right", "✗ Ask a doctor.", '  Should pass, but it was flagged. Because of the rule "no doctors". It may be too strict for this text.']);
});

test('after an earlier test: Stop or "Leave the line" before the first answer gives "Stopped.", not the result from before', async () => {
  for (const set of [{ read: [ok()] }, { start: [{ status: 202, body: state({ state: "waiting", place: 3, waitSeconds: 20 }) }], read: [ok({ state: "waiting", place: 3, waitSeconds: 20 })] }] as Partial<Sim>[]) {
    const { s, ends } = await second(set, 1000);
    s.tests.stop();
    await s.tick(5000);
    assert.deepEqual(ends.map((e) => [e.how, said(e.rows)]), [["stopped", ["Stopped."]]]);
    // The page still shows the earlier result, which is why the CLI must not read it from there.
    assert.equal(s.view(EXAMPLES, OTHER).head, "3 of 3 right");
  }
});

test("after an earlier test: Stop after the first answer shows what is known, the rest as not tested", async () => {
  // All rules are new, so nothing of the first test counts.
  const { s, ends } = await second({ read: [ok({ results: [pass] })] }, 1000, ["a", "b", "c"]);
  s.tests.stop();
  assert.deepEqual(ends.map((e) => e.how), ["stopped"]);
  assert.deepEqual(said(ends[0]!.rows), [
    "0 of 1 right", "2 texts weren't tested.", "✗ Lose 10 kg.", "  Should flag, but it passed. None of your rules caught this. Make a rule wider, or add a new one.",
    "– not tested  Ask a doctor.", "– not tested  Order today!", "[Edit this command]",
  ]);
});

test("after an earlier test: our server is down", async () => {
  const { s, ends } = await second(post(503, { error: "server_down" }), 0);
  assert.equal(s.downs, 1);
  assert.deepEqual(ends.map((e) => [e.how, said(e.rows)]), [["down", ["Our server is down, so rules can't be tested right now.", "You can still check one text at a time with check."]]]);
});

const CLI_MESSAGES: Record<string, [string, boolean, string]> = {
  "You've used your 10 tests for this hour": ["used", false, "You can test again at {time}. Checking a single text still works."],
  "You already have a test running": ["open", false, "It may be in another tab, or one you just left. Wait half a minute, then try again."],
  "Many people are checking right now": ["busy", false, "Try again around {time}."],
  "Our server stopped during your test": ["stopped", true, "The test isn't finished. Try again in a few minutes."],
  "Your test stopped": ["background", false, "The page was in the background for too long."],
  "This test took too long, so we stopped it": ["toolong", true, "Try again, or use fewer or shorter texts."],
  "You're offline": ["offline", true, "Check your internet connection, then try again."],
  "Something on our side is broken": ["ours", true, "We can't test rules right now. Try again in a few minutes."],
};

test("after an earlier test: every message, with its heading, its shorter text and Try again", async () => {
  for (const [name, set, ms, head] of CASES) {
    const { ends } = await second(set, ms);
    const [kind, red, body] = CLI_MESSAGES[head]!;
    assert.equal(ends.length, 1, name);
    assert.deepEqual([ends[0]!.how, ends[0]!.kind], ["message", kind], name);
    const [title, under, button] = ends[0]!.rows;
    assert.deepEqual([title.text, title.tone, button.label, button.does], [`${head}.`, red ? "red" : "text", "Try again", "test-again"], name);
    assert.match(under.text, new RegExp(`^${body.replace(/[.?]/g, "\\$&").replace("{time}", "\\d\\d:\\d\\d( [AP]M)?")}$`), name);
  }
});

test("a rule removed during the test: the result is still about the rules of the command", async () => {
  const s = Object.assign(new Sim(), reads("later"));
  const ends: Any[] = [];
  s.tests.start({ texts: texts(EXAMPLES), rules: RULES }, (ended: Any) => ends.push({ ...ended, report: s.tests.report(EXAMPLES, RULES) }));
  await s.tick(1000);
  await s.answer(ok({ state: "done", results: RESULTS }));
  // The page moves on to the list as it is now.
  assert.equal(s.view(EXAMPLES, RULES.slice(1)).head, "2 of 3 right");
  assert.equal(said(T.endRows(ends[0]!, ends[0]!.report))[0], "3 of 3 right");
  assert.equal(said(T.endRows(ends[0]!, s.tests.report(EXAMPLES, RULES)))[0], "3 of 3 right");
});

test("a test with nothing to send ends inside start, once", async () => {
  const s = new Sim();
  await s.done(RESULTS);
  const ends: string[] = [];
  s.tests.start({ texts: texts(EXAMPLES), rules: RULES }, (ended: Any) => ends.push(ended.how));
  assert.deepEqual(ends, ["done"]);
  await s.tick(60_000);
  s.tests.stop();
  assert.deepEqual(ends, ["done"]);
  assert.equal(s.of("POST").length, 1);
});

test("CLI rows while it waits and runs", async () => {
  const s = Object.assign(new Sim(), reads(ok(), ok({ results: [flag(0)], secondsLeft: 15 })));
  await s.run(EXAMPLES, RULES, 2000);
  assert.deepEqual(said(T.runningRows(s.tests.progress())), ["Testing 2 of 3", "About 15 seconds left.", "[Stop]"]);
  s.tests.stop();
  assert.equal(s.tests.progress(), null);
  assert.deepEqual(said(T.runningRows({ head: "Testing 1 of 3", left: "", line: null })), ["Testing 1 of 3", "[Stop]"]);
  assert.deepEqual(said(T.runningRows({ head: "", left: "", line: { place: 2, waitSeconds: 40 } })),
    ["You're number 2 in line.", "About 40 seconds. Your test starts by itself, so keep this page open.", "[Leave the line]"]);
});

test("CLI rows of a result: wrong first, then right, then not tested; no Fixed; cut at 120", () => {
  const long = "x".repeat(121), just = "y".repeat(120);
  const report = [
    { text: just, kind: "right", is: "flag" },
    { text: "Ask us\nanything.", kind: "open" },
    { text: long, kind: "wrong", what: "Should flag, but it passed", why: "Why." },
    { text: long + "!", kind: "right", is: "pass" },
  ];
  const rows = T.endRows({ how: "done" }, report);
  assert.deepEqual(said(rows), [
    "2 of 3 right", "1 text wasn't tested.", `✗ ${long}`, "  Should flag, but it passed. Why.",
    `✓ flag  ${just}`, `✓ pass  ${"x".repeat(120)}…`, "– not tested  Ask us anything.", "[Edit this command]",
  ]);
  assert.deepEqual([rows[0]!.bold, rows[2]!.tone, rows[3]!.tone, rows[6]!.tone], [true, "red", "quiet", "quiet"]);
  const right = T.endRows({ how: "done" }, [{ text: "a", kind: "right", is: "pass" }]);
  assert.deepEqual(said(right), ["1 of 1 right", "✓ pass  a"]);
});

test('a CLI result never says "Fixed"', async () => {
  const s = new Sim();
  await s.done([pass, pass, pass]);
  const rules = ["no weight"];
  await s.done([flag(0), pass, flag(0)], EXAMPLES, rules);
  assert.ok(s.view(EXAMPLES, rules).rows.some((r: Any) => r.note === "Fixed"));
  const rows = T.endRows({ how: "done" }, s.tests.report(EXAMPLES, rules));
  assert.doesNotMatch(said(rows).join("\n"), /Fixed/);
});
