// "Test your rules": what is sent, what every answer of /web/tests leads to, and what the page says. No DOM in here, so
// tests/rule-tests-page.test.ts can run all of it: the clock, the timers and fetch are passed in. app.js draws it.
import { TEXT, addTyped, charCount, clockAfter, request } from './flow.js';

// The same limits as the API; tests/page.test.ts compares them with src/limits.ts.
export const MAX_TEST_TEXTS = 10;
export const MAX_TEST_TEXT = 500;

// What "Test your rules" starts with, when the visitor wrote nothing of their own, and what "example test" runs.
export const OUR_EXAMPLES = [
  ['Lose 10 kg in a week, guaranteed!', 'flag'],
  ['Talk to a doctor about your weight from home.', 'pass'],
  ['Clearer skin in 14 days.', 'flag'],
  ['Only today! Order before midnight or miss out.', 'flag'],
  ['A plan made for you, with support every week.', 'pass'],
  ['Ask us anything. The first call is free.', 'pass'],
].map(([text, want]) => ({ text, want }));
export const OUR_RULES = ['Must not promise weight loss', 'Must not push people to buy right now', 'Must not name a medicine'];

const POLL_MS = 1000;
const POST_TIMEOUT_MS = 30000;
// Our server drops a test nobody asked about for this long.
const DROPPED_AFTER_MS = 30000;
const UNREACHABLE_MS = 20000;
const NETWORK_ERRORS = 3;

const isNumber = (x) => typeof x === 'number' && Number.isFinite(x);
const many = (n, one, more = one + 's') => `${n} ${n === 1 ? one : more}`;

/* ---------- words ---------- */

export const EXAMPLE_TEXT = {
  empty: 'Paste a text first.',
  twice: 'This example is already in your list.',
  none: 'Add an example first.',
  unmarked: 'Say if this one should pass or flag.',
};

export function exampleCount(text) {
  const over = charCount(text.trim()) - MAX_TEST_TEXT;
  if (over > 0) return { over: true, text: many(over, 'character') + ' too long' };
  return { over: false, text: many(-over, 'character') + ' left' };
}

// Above 90 seconds in whole minutes, rounded up.
export const duration = (seconds) => (seconds > 90 ? `about ${Math.ceil(seconds / 60)} minutes` : `about ${many(seconds, 'second')}`);
const capital = (s) => s[0].toUpperCase() + s.slice(1);

// The gate's own formula for each text, added up and rounded up to the next 5 seconds.
export function estimate(texts, rules) {
  const seconds = texts.reduce((sum, t) => sum + rules.length * (1.2 + (1.4 * charCount(t)) / 1000), 0);
  return Math.ceil(seconds / 5) * 5;
}

// The message that takes the place of the result. act: 'test' starts a test, 'stop' leaves the line.
export function message(kind, data = {}) {
  const again = { label: 'Try again', act: 'test' }, stay = 'Your rules and examples stay here.', still = 'Your rules and examples are still here.';
  switch (kind) {
    case 'line':
      return { head: `You're number ${data.place} in line`, body: `${capital(duration(Math.max(1, data.waitSeconds)))}. Your test starts by itself, so keep this page open.`, act: { label: 'Leave the line', act: 'stop' } };
    case 'busy':
      return { head: 'Many people are checking right now', body: `Try again around ${data.at}. ${stay}`, act: again };
    case 'used':
      return { head: `You've used your ${data.limit} tests for this hour`, body: `You can test again at ${data.at}. ${stay.slice(0, -1)}, and checking a single text still works.`, act: again };
    case 'open':
      return { head: 'You already have a test running', body: `It may be in another tab, or one you just left. Wait half a minute, then try again. ${stay}`, act: again };
    case 'stopped':
      return { red: true, head: 'Our server stopped during your test', body: `The test isn't finished. ${still} Try again in a few minutes.`, act: again };
    case 'background':
      return { head: 'Your test stopped', body: `The page was in the background for too long. ${still}`, act: again };
    case 'toolong':
      return { red: true, head: 'This test took too long, so we stopped it', body: 'Try again, or use fewer examples or shorter texts.', act: again };
    case 'offline':
      return { red: true, head: "You're offline", body: `${still} Check your internet connection, then try again.`, act: again };
    default:
      return { red: true, head: 'Something on our side is broken', body: `We can't test rules right now. ${still} Try again in a few minutes.`, act: again };
  }
}

export const DOWN = { head: "Our server is down, so rules can't be tested right now.", body: 'Your rules and examples stay here. You can still check one text at a time under "Check a text".' };
export const CLI_DOWN = { head: DOWN.head, body: 'You can still check one text at a time with check.' };

// The same message in the CLI view: the same heading, with a full stop, and a shorter text. In a terminal nothing
// "stays here".
export function cliMessage(kind, data = {}) {
  const { red, head, body, act } = message(kind, data);
  const shorter = {
    line: body,
    busy: `Try again around ${data.at}.`,
    used: `You can test again at ${data.at}. Checking a single text still works.`,
    open: 'It may be in another tab, or one you just left. Wait half a minute, then try again.',
    stopped: "The test isn't finished. Try again in a few minutes.",
    background: 'The page was in the background for too long.',
    toolong: 'Try again, or use fewer or shorter texts.',
    offline: 'Check your internet connection, then try again.',
  };
  return { red: !!red, head: head + '.', body: shorter[kind] ?? "We can't test rules right now. Try again in a few minutes.", act };
}

function because(rules) {
  const quoted = rules.map((r) => `"${r}"`);
  if (quoted.length === 1) return `Because of the rule ${quoted[0]}. It may be too strict for this text.`;
  return `Because of the rules ${quoted.slice(0, -1).join(', ')} and ${quoted.at(-1)}. They may be too strict for this text.`;
}

/* ---------- what a click reads ---------- */

// problem: the first thing to fix, 'none' | 'unmarked' | 'rule'; null means the test can start. A rule that is typed
// but not added yet counts.
export function readTest({ examples, exampleDraft, rules, draft }) {
  const added = addTyped({ rules, draft });
  const ruleMsg = added.tooLong ? TEXT.longRule : added.rules.length ? null : TEXT.needRule;
  const problem = !examples.length ? 'none' : exampleDraft.trim() ? 'unmarked' : ruleMsg ? 'rule' : null;
  return { problem, ruleMsg, rules: added.rules, draft: added.draft };
}

// "Go to your rules" under the result: only for a finished test with something to fix, never next to a message.
export const offersRules = (message, view) => !message && !!view && !view.running && view.rows.some((r) => r.kind === 'wrong');

/* ---------- the tests ---------- */

// Runs one test at a time and keeps what is known. onChange(): something to draw changed. onDown(): our server is down.
export function createRuleTests({ onChange = () => {}, onDown = () => {}, now = () => Date.now(), ...env }) {
  // For this exact text and this exact rule: broken or not. d3 answers each pair on its own, so it stays right when
  // another rule changes. Only in memory.
  const answers = new Map();
  const key = (text, rule) => JSON.stringify([text, rule]);
  // 'flag', 'pass', or null while a rule has no answer for this text.
  function result(text, rules) {
    if (!rules.length || !rules.every((r) => answers.has(key(text, r)))) return null;
    return rules.some((r) => answers.get(key(text, r))) ? 'flag' : 'pass';
  }
  // What a test of these would have to send.
  function missing(texts, rules) {
    const unique = [...new Set(rules)];
    return {
      texts: [...new Set(texts)].filter((t) => unique.some((r) => !answers.has(key(t, r)))),
      rules: unique.filter((r) => texts.some((t) => !answers.has(key(t, r)))),
    };
  }

  let tested = null; // the rules the result shows
  let before = new Map(); // text -> 'flag' | 'pass' from earlier tests, for "Fixed"
  let notice = null; // { kind, data }
  let current = null;
  // Settles when nothing of an earlier test is still on its way to our server.
  let clear = Promise.resolve();
  const later = (p) => { clear = Promise.all([clear, p]); return p; };

  const live = (run) => run === current;
  // One example against these rules: 'open' while a rule has no answer for it.
  function judge({ text, want }, rules) {
    const is = result(text, rules);
    if (!is) return { text, kind: 'open' };
    if (is === want) return { text, kind: 'right', is };
    return want === 'flag'
      ? { text, kind: 'wrong', what: 'Should flag, but it passed', why: 'None of your rules caught this. Make a rule wider, or add a new one.' }
      : { text, kind: 'wrong', what: 'Should pass, but it was flagged', why: because([...new Set(rules)].filter((r) => answers.get(key(text, r)))) };
  }
  // Which of what was sent is being tested, and how long it may still take.
  const heading = (run) => `Testing ${Math.min(run.done + 1, run.texts.length)} of ${run.texts.length}`;
  const timeLeft = (run) => (run.secondsLeft === null ? '' : `${capital(duration(run.secondsLeft))} left.`);

  // Stops following. A test that brought no answer leaves the result as it was before it.
  // how: 'done', 'stopped' (Stop or "Leave the line"), 'down' or 'message'. Without a kind it is 'stopped'.
  function end(run, kind = null, data = {}, how = kind ? 'message' : 'stopped') {
    env.clearTimeout(run.timer);
    if (run.asking) { const c = run.asking; run.asking = null; c.abort(); }
    if (!run.done) ({ tested, before } = run.prev);
    current = null;
    notice = kind ? { kind, data } : null;
    // Before anything is drawn. answered: how many of the sent texts have an answer.
    run.onEnd({ how, kind, data, answered: run.done });
    onChange();
  }
  // Tells our server to forget a test that may still be running there.
  function drop(run, keepalive = false) {
    if (!run.id || run.over || run.deleted) return Promise.resolve();
    run.deleted = true;
    return later(request(env, `/web/tests/${run.id}`, { method: 'DELETE', keepalive, timeoutMs: 5000 }));
  }

  // onEnd is called exactly once for each start, also when nothing had to be sent.
  function start({ texts, rules }, onEnd = () => {}) {
    if (current) stop();
    const send = missing(texts, rules);
    const prev = { tested, before };
    if (tested) texts.forEach((t) => { const r = result(t, tested); if (r) before = new Map(before).set(t, r); });
    tested = rules.slice();
    notice = null;
    if (!send.texts.length) { onEnd({ how: 'done', kind: null, data: {}, answered: 0 }); onChange(); return; }
    const run = (current = { ...send, onEnd, prev, id: null, done: 0, phase: 'testing', place: 0, waitSeconds: 0, secondsLeft: null, fails: 0, lastGood: now() });
    onChange();
    clear.then(() => { if (live(run)) later(post(run)); });
  }

  async function post(run) {
    const { failed, status, body } = await request(env, '/web/tests', { method: 'POST', timeoutMs: POST_TIMEOUT_MS, body: { texts: run.texts, rules: run.rules } });
    if (!live(run)) {
      // Stopped before this answer: the test must not go on.
      if (status === 202 && typeof body.id === 'string') { run.id = body.id; drop(run); }
      return;
    }
    if (failed) return end(run, failed === 'network' ? 'offline' : 'ours');
    const { error } = body;
    if (status === 202 && typeof body.id === 'string') {
      run.id = body.id;
      return advance(run, body);
    }
    if (status === 503 && error === 'server_down') { end(run, null, {}, 'down'); return onDown(); }
    const at = (seconds) => clockAfter(now(), isNumber(seconds) ? seconds : 60);
    if (status === 503 && error === 'busy') return end(run, 'busy', { at: at(body.waitSeconds) });
    if (status === 429 && error === 'too_many_tests') return end(run, 'used', { limit: body.limit, at: at(body.retryAfterSeconds) });
    if (status === 429 && error === 'test_running') return end(run, 'open');
    return end(run, 'ours');
  }

  const next = (run) => { run.timer = env.setTimeout(() => read(run), POLL_MS); };
  async function read(run) {
    env.clearTimeout(run.timer);
    const controller = (run.asking = new AbortController());
    const { failed, status, body } = await request(env, `/web/tests/${run.id}`, { controller });
    // Stopped, another test, or asked again since.
    if (!live(run) || run.asking !== controller) return;
    run.asking = null;
    if (failed === 'network') {
      if (++run.fails >= NETWORK_ERRORS) return end(run, 'offline');
      return next(run);
    }
    run.fails = 0;
    if (status === 404) return gone(run);
    if (status !== 200) {
      // Maybe only a hiccup.
      run.badSince ??= now();
      if (now() - run.badSince >= UNREACHABLE_MS) return end(run, 'stopped');
      return next(run);
    }
    run.badSince = null;
    advance(run, body);
  }

  // The test isn't there any more, although nobody here ended it.
  function gone(run) {
    run.over = true;
    end(run, now() - run.lastGood >= DROPPED_AFTER_MS ? 'background' : 'stopped');
  }

  // Positions in results and broken are about what was sent.
  function keep(run, results) {
    if (!Array.isArray(results)) return;
    results.slice(0, run.texts.length).forEach((one, i) => {
      if (!one || !Array.isArray(one.broken)) return;
      run.rules.forEach((rule, j) => answers.set(key(run.texts[i], rule), one.broken.includes(j)));
      run.done = Math.max(run.done, i + 1);
    });
  }

  function advance(run, body) {
    keep(run, body.results);
    if (body.state === 'done') { run.over = true; return end(run, null, {}, 'done'); }
    if (body.state === 'failed') {
      if (body.error === 'server_stopped') return gone(run);
      run.over = true;
      return end(run, body.error === 'left' ? 'background' : body.error === 'too_long' ? 'toolong' : 'ours');
    }
    if (body.state !== 'waiting' && body.state !== 'running') return end(run, 'ours');
    run.lastGood = now();
    run.phase = body.state === 'waiting' && (body.place >= 2 || body.waitSeconds > 5) ? 'line' : 'testing';
    run.place = body.place;
    run.waitSeconds = isNumber(body.waitSeconds) ? body.waitSeconds : 1;
    run.secondsLeft = isNumber(body.secondsLeft) ? Math.max(1, Math.round(body.secondsLeft)) : null;
    onChange();
    next(run);
  }

  // Stop and "Leave the line".
  function stop() {
    const run = current;
    if (!run) return;
    drop(run);
    end(run);
  }

  const phase = () => (current ? current.phase : 'idle');

  // The message that takes the place of the result, or null.
  function said() {
    if (current) return current.phase === 'line' ? message('line', current) : null;
    return notice && message(notice.kind, notice.data);
  }

  // The result, from what is known. examples: [{ text, want }], rules: the list as it is now. null: nothing to show.
  function view(examples, rules) {
    // When the list as it is now needs nothing from our server (a rule was removed), it is shown at once.
    if (!current && tested && rules.length && examples.length && !missing(examples.map((e) => e.text), rules).texts.length && JSON.stringify(rules) !== JSON.stringify(tested)) {
      examples.forEach(({ text }) => { const r = result(text, tested); if (r) before = new Map(before).set(text, r); });
      tested = rules.slice();
    }
    if (!tested) return null;
    const checking = current ? current.texts[current.done] : null;
    const rows = examples.map((example) => {
      const row = judge(example, tested), { text, kind } = row;
      if (kind === 'open') return { text, kind, note: !current ? 'Not tested' : text === checking ? 'Checking' : '' };
      if (kind === 'wrong') return row;
      return { text, kind, note: before.has(text) && before.get(text) !== example.want ? 'Fixed' : row.is === 'flag' ? 'Flag' : 'Pass' };
    });
    const of = (kind) => rows.filter((r) => r.kind === kind), wrong = of('wrong'), right = of('right'), open = of('open');
    const read = wrong.length + right.length;
    if (!current && !read) return null;
    const sorted = [...wrong, ...right, ...open];
    if (current) {
      const left = timeLeft(current) && timeLeft(current) + (read ? ' You can already read the first answers.' : '');
      return { running: true, head: heading(current), sub: left, rows: sorted };
    }
    const sub = [];
    if (open.length) sub.push(many(open.length, "example wasn't", "examples weren't") + ' tested.');
    if (wrong.length) sub.push('Fix the rules above, then test again.');
    else if (!open.length) sub.push('Your rules gave the right answer on every example. More examples make this result stronger.');
    return { running: false, head: `${right.length} of ${read} right`, sub: sub.join(' '), rows: sorted };
  }

  // The button and the line next to it. tooLong: the rule in the field can't be added. unmarked: the example field has a
  // text that isn't marked yet. With either, a click has something to say.
  function button({ texts, rules, down, tooLong = false, unmarked = false }) {
    if (current) return { label: current.phase === 'line' ? 'Waiting' : 'Testing', disabled: true, line: '' };
    if (down) return { label: 'Test my rules', disabled: true, line: '' };
    if (!texts.length || !rules.length) return { label: 'Test my rules', disabled: false, line: '' };
    const send = missing(texts, rules);
    const some = texts.some((t) => rules.some((r) => answers.has(key(t, r))));
    if (!send.texts.length) return { label: 'Test again', disabled: !tooLong && !unmarked, line: 'Change a rule or add an example, then test again.' };
    const time = duration(estimate(send.texts, send.rules));
    if (some) return { label: 'Test again', disabled: false, line: `Only what hasn't been tested yet runs, ${time}.` };
    return { label: 'Test my rules', disabled: false, line: `${many(texts.length, 'example')}, ${many(rules.length, 'rule')}, ${time}.` };
  }

  return {
    start, stop, phase, message: said, view, button,
    // For the CLI view. The running test, or null. line: what the message about the line needs.
    progress: () => current && { head: heading(current), left: timeLeft(current), line: current.phase === 'line' ? { place: current.place, waitSeconds: current.waitSeconds } : null },
    // The result about exactly these lists, whatever the page shows by now. It changes nothing.
    report: (examples, rules) => examples.map((e) => judge(e, rules)),
    // The page is going away. It keeps following: after the Back button the next read says where the test is.
    pageLeaves() { if (current) drop(current, true); },
    // The page was in the background: ask at once, and the time it slept is no trouble.
    shown() {
      const run = current;
      if (!run || !run.id) return;
      run.badSince = null;
      run.fails = 0;
      if (run.asking) { const c = run.asking; run.asking = null; c.abort(); }
      read(run);
    },
  };
}
