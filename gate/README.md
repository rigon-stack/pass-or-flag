# The gate

`gate.mjs` is the small program on our own server. It is the only way into that server: it checks the secret key, keeps one line of waiting checks and one of waiting tests of rules, and asks the two models through Ollama. The app on Vercel talks to it only through `src/gate.ts`.

It needs nothing but Node. It **listens on 127.0.0.1 only**; Tailscale Funnel brings requests in over HTTPS. A text lives in memory while its check runs and for a short time after. It is never written to disk or to the log.

Every request needs `Authorization: Bearer <GATE_SECRET>`. Without it the answer is `401` and nothing else is read.

## Routes

| Route | What it does |
|---|---|
| `GET /status` | `{ ready, waiting, waitSeconds, busy }`: are both models loaded, and how long is the wait |
| `POST /jobs` | `{ text, rules, visitor? }` → `202` with a new check and its place in line. `429 too_many_open` when this visitor's unfinished checks take too long (see [A fair line](#a-fair-line)). `503 not_ready`, `503 busy` (with `waitSeconds`) when the wait would be over `MAX_WAIT_SECONDS`, `400`/`413` for bad input |
| `GET /jobs/:id` | Where the check is: `waiting`, `deciding`, `explaining`, `done`, `partial` or `failed`. `404 unknown_job` if it isn't known (gone, or the gate restarted) |
| `POST /jobs/:id/explain` | Ask again for the words and reasons of a `partial` check. `409 nothing_to_explain` otherwise, `429 too_many_open` as for a new check; then it stays `partial` |
| `DELETE /jobs/:id` | Leave the line, or forget a finished check |
| `POST /tests` | `{ texts, rules, visitor }` → `202` with a new test (see [Tests of rules](#tests-of-rules)). `400` for bad input, `503 not_ready`, `429 test_running` when this visitor has an unfinished test, `503 busy` (with `waitSeconds`), checked in this order |
| `GET /tests/:id` | Where the test is. `404 unknown_test` if it isn't known |
| `DELETE /tests/:id` | Stop and forget it, also in the middle of a text |

A check is `{ id, state, place, waitSeconds, result, broken, details, error, models, exactWords }`. The text, the rules and the visitor never come back. `details[].words` is always an exact piece of the text, or `null`; `exactWords: true` says so, because an older gate sent the model's own copy. The lookup is a copy of `src/words.ts` (the gate is one file); a test runs the same cases through both. The limits are the app's: text up to 2,000 characters, 1 to 8 rules of up to 500 characters each.

## A fair line

`visitor` is a code of 1 to 64 letters and digits that the site makes for each visitor or API person. It is never an address, lives in memory with the check, and is never logged or sent back. Without it, everything works as if this section didn't exist.

- A visitor's first check is always let in, if the line has room.
- Another one is let in only when all their unfinished checks, with the new one, still take at most `VISITOR_SECONDS`. For checks that are waiting or deciding that is the expected time for pass or flag; for checks that are explaining, the expected time for the reasons.
- Explaining again follows the same rule. The check itself counts once, and a visitor's only unfinished check is always let in.
- Otherwise `429 too_many_open`. This is decided before `busy`.

A check nobody has asked about for `ABANDONED_MS` loses its place. A finished check can be read for `KEEP_MS`.

## Tests of rules

A test is 1 to 10 texts of up to 500 characters each, with one set of rules. `visitor` is required. It gets pass or flag and the broken rules for each text, so gemma is never asked.

A test is `{ id, state, place, waitSeconds, secondsLeft, total, results, error, models }`. `state` is `waiting`, `running`, `done` or `failed`; `results` has the finished texts in order, as `{ result, broken }`; `error` is `too_long`, `server_down` or `model_error`, only with `failed`. The texts, the rules and the visitor never come back.

- Tests wait in a line of their own, first come, first served. When d3 is free it takes the next normal check, and only when none is waiting, the next **text** of the test at the front. So a normal check waits for at most one text. A test that has begun stays `running` meanwhile.
- `place` counts tests only (1 is the next one). `waitSeconds` counts everything in front of the test, normal checks too. `secondsLeft` adds its own texts and is 0 once it has ended. For normal checks and `/status`, only the text d3 is on counts.
- Tests don't count in the [fair line](#a-fair-line), and a waiting test never makes the server `busy` for normal checks.
- A new test is turned away as `busy` when it would wait longer than `MAX_TEST_WAIT_SECONDS`.
- `model_error` gets one more try for that text. If that fails too, or on `too_long` or `server_down`, the whole test is `failed`; the results so far stay. A text without a usable answer is never a pass.
- A test nobody asks about for `ABANDONED_MS` is dropped, one older than `MAX_TEST_MS` fails as `too_long`, and a finished one can be read for `KEEP_MS`.
- When a test ends, one log line has its short id, state, the number of texts, rules and characters in the texts, and the seconds since it began to run and since it was sent. No text, rule or visitor.

The gate is updated by hand. Update it **before** the app that uses `/tests`: the older app keeps working with it, since `/jobs` and `/status` are unchanged.

## Environment variables

| Variable | Default |
|---|---|
| `GATE_SECRET` | none; required, at least 32 characters. The same value as the app's `GATE_SECRET` |
| `GATE_PORT` | `8787` |
| `OLLAMA_URL` | `http://127.0.0.1:11434` |
| `DECIDER_MODEL` | `d3:4b` |
| `EXPLAINER_MODEL` | `gemma4:e4b` |
| `RULES_PER_REQUEST` | `1` (rules sent to the decider in one request) |
| `MAX_WAIT_SECONDS` | `60` |
| `VISITOR_SECONDS` | `30` |
| `MAX_TEST_WAIT_SECONDS` | `180` (one full test takes about 2.5 minutes) |
| `MAX_TEST_MS` | `600000` |
| `STEP_TIMEOUT_MS` | `60000` |
| `ABANDONED_MS` | `30000` |
| `KEEP_MS` | `300000` |
| `PING_MS` | `20000` |

## Tests

```bash
npm run test:gate   # node --test gate/*.test.mjs, with a fake Ollama
```
