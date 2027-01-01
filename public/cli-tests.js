// The rows a test of rules has in the CLI output. No DOM in here, so tests/rule-tests-page.test.ts can run it; app.js
// draws them. tone: 'text', 'quiet' or 'red'. sign: a row that hangs, so a long line goes on under the text.
import { charCount } from './flow.js';
import { CLI_DOWN, cliMessage } from './rule-tests.js';

// A text in a right or not tested row that is longer is cut. A wrong one is always shown in full.
const CUT_ROW = 120;

const one = (text) => text.replace(/\s+/g, ' ').trim();
const cut = (text) => (charCount(text) > CUT_ROW ? Array.from(text).slice(0, CUT_ROW).join('').trim() + '…' : text);
const text = (words, more = {}) => ({ kind: 'text', text: words, tone: 'text', gap: 0, ...more });
const quiet = (words, more) => text(words, { tone: 'quiet', ...more });
const act = (label, does, gap = 0) => ({ kind: 'act', label, does, gap });
// The empty line between the command and what it says.
const LINE = 24, PART = 8;

// While it waits or runs. progress: what createRuleTests says about the running test.
export function runningRows({ head, left, line }) {
  if (line) {
    const said = cliMessage('line', line);
    return [text(said.head, { gap: LINE, cursor: true }), quiet(said.body, { silent: true }), act(said.act.label, 'test-stop')];
  }
  return [text(head, { gap: LINE, cursor: true })].concat(left ? quiet(left, { silent: true }) : [], act('Stop', 'test-stop'));
}

export const downRows = () => [text(CLI_DOWN.head, { gap: LINE }), quiet(CLI_DOWN.body)];

function resultRows(report) {
  const of = (kind) => report.filter((r) => r.kind === kind), wrong = of('wrong'), right = of('right'), open = of('open');
  const rows = [text(`${right.length} of ${right.length + wrong.length} right`, { gap: LINE, bold: true })];
  if (open.length) rows.push(quiet(`${open.length} ${open.length === 1 ? "text wasn't" : "texts weren't"} tested.`));
  wrong.forEach((r) => rows.push(text(one(r.text), { tone: 'red', sign: '✗', gap: PART }), quiet(`${r.what}. ${r.why}`, { sign: ' ' })));
  const rest = right.map((r) => text(`${r.is}  ${cut(one(r.text))}`, { sign: '✓' }))
    .concat(open.map((r) => quiet(`not tested  ${cut(one(r.text))}`, { sign: '–' })));
  if (rest.length) rest[0].gap = PART;
  return rows.concat(rest, wrong.length ? act('Edit this command', 'test-edit', PART) : []);
}

// After it. ended: how createRuleTests says it ended. report: its result about the lists of the command.
export function endRows(ended, report) {
  if (ended.how === 'down') return downRows();
  if (ended.how === 'message') {
    const said = cliMessage(ended.kind, ended.data);
    return [text(said.head, { gap: LINE, tone: said.red ? 'red' : 'text' }), quiet(said.body), act(said.act.label, 'test-again')];
  }
  if (ended.how === 'stopped' && !ended.answered) return [quiet('Stopped.', { gap: LINE })];
  return resultRows(report);
}
