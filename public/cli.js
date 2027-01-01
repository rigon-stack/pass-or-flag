// Reads what is typed in the CLI view. No DOM in here, so tests/flow.test.ts can run it.
import { charCount, MAX_RULE, MAX_RULES, MAX_TEXT, TEXT } from './flow.js';
import { MAX_TEST_TEXT, MAX_TEST_TEXTS, OUR_EXAMPLES, OUR_RULES } from './rule-tests.js';

const FLAG = (name) => new RegExp(`^(--|—|–)${name}$`, 'i');
const RULE = FLAG('rule'), NO_SAVE = FLAG('no-save'), OPENROUTER = FLAG('openrouter');
const SHOULD_FLAG = FLAG('flag'), SHOULD_PASS = FLAG('pass');
// A written test command longer than this has its long texts cut, in the output.
const LONG_COMMAND = 600, CUT_TEXT = 60;
const EXAMPLES = { healthcare: 'ad', support: 'reply', product: 'product' };

const HELP = [
  ['check "text" --rule "rule"', `Check a text. Up to ${MAX_TEXT.toLocaleString('en-US')} characters and ${MAX_RULES} rules. Use --rule once for each rule.`],
  ['--no-save', "Add it to check. Your text isn't saved, only the rules and the result."],
  ['--openrouter', "Add it to check when our server is busy. OpenRouter doesn't train on your text, but it may store it."],
  ['example healthcare', 'Run an example. Also: support, product.'],
  ['curl', 'Print the curl command.'],
  ['help', 'List the commands.'],
  ['clear', 'Empty the screen.'],
];
const HELP_TEST = [
  ['test --rule "rule"', `Test your rules on texts where you know the right answer. Up to ${MAX_TEST_TEXTS} texts and ${MAX_RULES} rules.`],
  ['--flag "text"', 'Add it to test. A text that should be flagged. Use it once for each text.'],
  ['--pass "text"', 'Add it to test. A text that should pass. Use it once for each text.'],
];
// The lines of help. tests: "Test your rules" is on.
export function helpLines(tests) {
  if (!tests) return HELP;
  const after = (name) => HELP.findIndex((line) => line[0] === name) + 1;
  const check = after('--openrouter'), example = after('example healthcare');
  return [...HELP.slice(0, check), ...HELP_TEST, ...HELP.slice(check, example), ['example test', 'Run an example test.'], ...HELP.slice(example)];
}

// Splits a command into words. Quoted parts stay together. Curly quotes work too, and \" puts a quote inside.
// null: a quote isn't closed.
export function words(line) {
  const out = [], ends = { '"': '"', '“': '”', "'": "'", '‘': '’' };
  let i = 0;
  while (i < line.length) {
    if (/\s/.test(line[i])) { i++; continue; }
    const end = ends[line[i]];
    let w = '';
    if (end) {
      i++;
      while (i < line.length && !(line[i] === end && (i + 1 === line.length || /\s/.test(line[i + 1])))) {
        if (line[i] === '\\' && line[i + 1] === end) i++;
        w += line[i++];
      }
      if (i >= line.length) return null;
      i++;
      out.push({ w, quoted: true });
    } else {
      while (i < line.length && !/\s/.test(line[i])) w += line[i++];
      out.push({ w, quoted: false });
    }
  }
  return out;
}

const q = (s) => '"' + s.replace(/"/g, '\\"') + '"';
const cut = (s) => (charCount(s) > CUT_TEXT ? Array.from(s).slice(0, CUT_TEXT).join('').trim() + '…' : s);

// The command for a check. short: a long text is cut, for the line in the output.
export function command({ text, rules, noSave, openRouter }, short) {
  const t = short && text.length > 400 ? Array.from(text).slice(0, 60).join('').trim() + '…' : text;
  return 'check ' + q(t) + rules.map((r) => ' --rule ' + q(r)).join('') + (noSave ? ' --no-save' : '') + (openRouter ? ' --openrouter' : '');
}

// Always written out, also when the lists are ours. The rules first, then the texts in their order. A backslash at the very end would take the closing quote with it, so a
// space follows it, which reading drops again.
export function fullCommand({ examples, rules }, short) {
  const inQuotes = (s) => q(s.endsWith('\\') ? s + ' ' : s);
  const put = (texts) => 'test' + rules.map((r) => ' --rule ' + inQuotes(r)).join('') + examples.map((e, i) => ` --${e.want} ${inQuotes(texts[i])}`).join('');
  const texts = examples.map((e) => e.text), full = put(texts);
  return short && charCount(full) > LONG_COMMAND ? put(texts.map(cut)) : full;
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const pairs = (examples) => examples.map((e) => [e.text, e.want]);

// The command for a test of these. short: for the line in the output.
export function testCommand(lists, short) {
  return same(lists.rules, OUR_RULES) && same(pairs(lists.examples), pairs(OUR_EXAMPLES)) ? 'example test' : fullCommand(lists, short);
}

// "test" and what follows it. Nothing is sent when there is a mistake.
function readTestCommand(line, args) {
  const said = [], given = [];
  let into = said, noSave = false, openRouter = false;
  args.forEach((a) => {
    const option = a.quoted ? null : RULE.test(a.w) ? 'rule' : SHOULD_FLAG.test(a.w) ? 'flag' : SHOULD_PASS.test(a.w) ? 'pass' : null;
    if (!a.quoted && NO_SAVE.test(a.w)) noSave = true;
    else if (!a.quoted && OPENROUTER.test(a.w)) openRouter = true;
    else if (option) { into = []; given.push({ option, into }); } else into.push(a.w);
  });
  const read = given.map((g) => ({ option: g.option, value: g.into.join(' ').trim() })).filter((g) => g.value);
  const rules = read.filter((g) => g.option === 'rule').map((g) => g.value);
  const examples = read.filter((g) => g.option !== 'rule').map((g) => ({ text: g.value, want: g.option }));
  const before = said.join(' ').trim();

  const wrong = (error) => {
    if (charCount(line) <= LONG_COMMAND) return { error };
    const typed = fullCommand({ examples, rules }, true).slice('test'.length);
    return { error, shown: 'test' + (before ? ' ' + cut(before) : '') + typed + (noSave ? ' --no-save' : '') + (openRouter ? ' --openrouter' : '') };
  };
  if (noSave) return wrong("The texts of a test are never saved, so test doesn't need --no-save.");
  if (openRouter) return wrong("Rules are only tested on our server, so --openrouter doesn't work with test.");
  if (before) return wrong('Put --flag or --pass in front of each text.');
  if (!rules.length) return wrong('Add at least one rule with --rule.');
  if (!examples.length) return wrong('Add at least one text with --flag or --pass.');
  if (examples.length > MAX_TEST_TEXTS) return wrong(`Use up to ${MAX_TEST_TEXTS} texts. You have ${examples.length}.`);
  if (rules.length > MAX_RULES) return wrong(`Use up to ${MAX_RULES} rules. You have ${rules.length}.`);
  const long = examples.findIndex((e) => charCount(e.text) > MAX_TEST_TEXT);
  if (long >= 0) {
    const over = charCount(examples[long].text) - MAX_TEST_TEXT;
    return wrong(`Text ${long + 1} is ${over.toLocaleString('en-US')} ${over === 1 ? 'character' : 'characters'} too long. The limit is ${MAX_TEST_TEXT}.`);
  }
  if (rules.some((r) => charCount(r) > MAX_RULE)) return wrong(TEXT.longRule);
  const twice = examples.findIndex((e, i) => examples.findIndex((other) => other.text === e.text) < i);
  if (twice >= 0) return wrong(`Text ${twice + 1} is there twice.`);
  return { name: 'test', examples, rules };
}

// One line as { name: 'check', text, rules, noSave, openRouter }, { name: 'test', examples, rules }, { name: 'example',
// key }, { name: 'clear' | 'help' | 'curl' }, or { error, shown }. shown is the shortened command, when the typed one is
// too long to repeat. boxTicked: "Don't save my text" is ticked, which counts for a check. tests: "Test your rules" is on.
export function parse(line, boxTicked, tests = false) {
  const ws = words(line);
  if (!ws) return { error: 'Close the quote at the end.' };
  const name = ws[0].w.toLowerCase(), args = ws.slice(1);
  if (name === 'clear' || name === 'help' || name === 'curl') return { name };
  if (name === 'example') {
    const wanted = (args[0] ? args[0].w : '').toLowerCase();
    if (tests && wanted === 'test') return { name, key: 'test' };
    const choose = tests ? 'healthcare, support, product or test' : 'healthcare, support or product';
    return Object.hasOwn(EXAMPLES, wanted) ? { name, key: EXAMPLES[wanted] } : { error: `Choose an example: ${choose}.` };
  }
  if (tests && name === 'test') return readTestCommand(line, args);
  if (name !== 'check') return { error: 'Unknown command: ' + ws[0].w + '. Type help.' };
  const said = [], given = [];
  let into = said, noSave = !!boxTicked, openRouter = false;
  args.forEach((a) => {
    if (!a.quoted && NO_SAVE.test(a.w)) noSave = true;
    else if (!a.quoted && OPENROUTER.test(a.w)) openRouter = true;
    else if (!a.quoted && RULE.test(a.w)) { into = []; given.push(into); } else into.push(a.w);
  });
  const text = said.join(' ').trim(), rules = given.map((r) => r.join(' ').trim()).filter(Boolean);
  if (!text) return { error: 'Add a text in quotes after check.' };
  if (!rules.length) return { error: 'Add at least one rule with --rule.' };
  const check = { name, text, rules, noSave, openRouter }, shown = command(check, true), over = charCount(text) - MAX_TEXT;
  if (over > 0) return { error: `The text is ${over.toLocaleString('en-US')} ${over === 1 ? 'character' : 'characters'} too long. The limit is ${MAX_TEXT.toLocaleString('en-US')}.`, shown };
  if (rules.length > MAX_RULES) return { error: `Use up to ${MAX_RULES} rules. You have ${rules.length}.`, shown };
  if (rules.some((r) => charCount(r) > MAX_RULE)) return { error: TEXT.longRule, shown };
  return check;
}
