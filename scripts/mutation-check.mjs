// Checks that a test really guards the code it names. A patch in test/mutations/ removes one guard; the test it names
// must pass without the patch and fail with it. .github/workflows/mutations.yml runs this for the patches a pull
// request adds or changes. It patches the checkout it runs in, so it only starts on a clean one.
//
// A check/ branch (.github/workflows/listed-checks.yml) runs what its test/check-list.txt names instead: one patch or
// test file on each line, and nothing else. A listed patch follows the same rules; a listed test file only has to pass.
//
// A patch is the output of `git diff`, with a header of exactly these two kinds of lines on top:
//
//   # test: <one test file, from the repository root>
//   # expect-red: <the name of a test that must fail>     (one line per test, at least one)
//
// A name is a test's title, its full path ('suite > title'), or a part of the title that fits one test only. The plan
// already refuses a name that no test the file declares can have (checkNames).
// The header holds no command: the runner builds it from where the test file is, and never goes through a shell.
//
//   node scripts/mutation-check.mjs plan --base <commit> --from <changes or list>                check it all, split it into groups
//   node scripts/mutation-check.mjs run --base <commit> --from <changes or list> --group <n>     run one group
//   node scripts/mutation-check.mjs summary    the one result, from the PLAN, RUN, COUNT and DONE variables
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const folder = 'test/mutations/';
const patchName = /^test\/mutations\/[a-z0-9][a-z0-9._-]*\.patch$/;
const listFile = 'test/check-list.txt';
const minute = 60_000;

/**
 * Where the patches come from, and how they are split. At most `groups` groups; a test file with more than `longest`
 * seconds of work is split over several, so that a group stays within its job's time limit. Groups are only added while
 * one has more than `enough` seconds. A plan with a group of more than `most` seconds is refused.
 */
export const sources = {
  changes: { groups: 4, longest: 30 * 60, enough: 0, most: Infinity },
  list: { groups: 8, longest: 8 * 60, enough: 8 * 60, most: 12 * 60 },
};

// Product code lives here; notProduct takes tests, scripts and settings back out.
const product = /^(?:(?:apps|packages)\/[^/]+\/(?:src|migrations)\/|apps\/desktop\/(?:src-tauri\/src|vault-helper)\/|authz\/[^/]+\.fga$)/;
const notProduct = /(?:^|\/)(?:\.[^/]*|tests?|e2e|fixtures?|scripts|__[a-z]+__)(?:\/|$)|\.(?:test|spec|integration|config)\.[^/]+$|Tests\.swift$|(?:^|\/)(?:package|package-lock|tsconfig[^/]*)\.json$|(?:^|\/)(?:pnpm-lock\.yaml|Cargo\.(?:toml|lock))$/;

/** How each kind of test file runs. `env` is the environment its group needs, `seconds` about how long a run takes. */
const kinds = [
  {
    match: /^(?:packages\/[^/]+|apps\/(?:bridge|bridge-mock|web\/src|desktop\/scripts)|scripts)\/.+\.test\.[cm]?[jt]sx?$/,
    env: 'unit', seconds: (kilobytes) => 3 + kilobytes / 5, timeout: 5 * minute, read: readVitest, declares: 'vitest',
    // An absolute path: vitest takes any other argument as a part of a file name.
    command: (root, test, report) => ({
      cwd: root, args: [path.join(root, 'node_modules/vitest/vitest.mjs'), 'run', '--reporter=json', '--outputFile=' + report, path.join(root, test)],
    }),
  },
  {
    match: /^apps\/api\/test\/[^/]+\.integration\.ts$/,
    env: 'integration', seconds: (kilobytes) => 5 + kilobytes / 2, timeout: 8 * minute, database: true, read: readNode, declares: 'node',
    // run-parallel.ts starts `node --test` itself, so the reporter (the default export below) goes in through NODE_OPTIONS.
    command: (root, test, report) => ({
      cwd: path.join(root, 'apps/api'), args: ['--experimental-strip-types', 'test/run-parallel.ts', test.slice('apps/api/'.length)],
      env: { NODE_OPTIONS: `--test-reporter=${import.meta.url} --test-reporter-destination=${report}` },
    }),
  },
  {
    match: /^apps\/web\/e2e\/[^/]+\.spec\.ts$/,
    env: 'e2e', seconds: (kilobytes) => 30 + 1.5 * kilobytes, timeout: 8 * minute, database: true, read: readPlaywright, declares: 'playwright',
    // Playwright reads file arguments as regular expressions. --no-deps: a spec of the last project would otherwise run
    // every other spec first. The sign-ins those projects depend on are named instead, and one worker keeps them first.
    command: (root, test, report) => ({
      cwd: path.join(root, 'apps/web'),
      args: ['node_modules/@playwright/test/cli.js', 'test', '--no-deps', '--workers=1', '--retries=0', '--reporter=json',
        ...['apps/web/e2e/join.setup.ts', test].map((file) => '/' + file.replace(/[.]/g, '\\.') + '$')],
      env: { PLAYWRIGHT_JSON_OUTPUT_FILE: report },
    }),
  },
  {
    // The vault helper's Swift tests: one executable per *Tests.swift, built with every source file. macOS only, so their
    // groups run in a job of their own (.github/workflows/mutations.yml). test.sh copies the test's output to the report,
    // readSwift keeps its "✓ name" and "✖ name" lines; a patch that does not compile leaves no report. A patch may change
    // Swift files only (checkPatch). Limits: a check printed twice under one name cannot be named (Swift has no full
    // path), and AgentLiveTests skips itself without a browser, so a patch naming it fails rather than passes.
    match: /^apps\/desktop\/vault-helper\/[A-Za-z0-9]+Tests\.swift$/,
    env: 'macos', seconds: (kilobytes) => 60 + kilobytes, timeout: 10 * minute, read: readSwift,
    command: (root, test, report) => ({
      cwd: root, file: 'bash', args: ['apps/desktop/vault-helper/test.sh', test], env: { VAULT_HELPER_REPORT: report },
    }),
  },
  {
    // The desktop app's tests that open real windows (src-tauri/tests/): each brings its own main function and writes the
    // same "✓ name" and "✖ name" lines to the report. macOS only. A patch that does not compile leaves no report. A patch
    // may change Rust files only (checkPatch).
    match: /^apps\/desktop\/src-tauri\/tests\/[a-z0-9_]+\.rs$/,
    env: 'macos', seconds: () => 180, timeout: 20 * minute, read: readSwift,
    command: (root, test, report) => ({
      cwd: path.join(root, 'apps/desktop/src-tauri'), file: 'cargo', args: ['test', '--locked', '--test', path.basename(test, '.rs')],
      env: { WINDOW_TEST_REPORT: report },
    }),
  },
];
/** The environments whose groups run on macOS; every other one runs on Ubuntu. */
export const onMacos = new Set(['macos']);
export function kindOf(test) {
  const kind = kinds.find(({ match }) => match.test(test));
  // The one vitest file that talks to a real service.
  return kind?.env === 'unit' && test.includes('.integration.test.') ? { ...kind, env: 'integration' } : kind;
}

// --- Checking a patch without running anything ----------------------------------------------------------------------

function git(root, args, env = {}) {
  return execFileSync('git', ['--literal-pathspecs', '-c', 'core.quotePath=true', ...args],
    { cwd: root, encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
}

/** `git diff --raw -z --no-renames` as [{ file, status, before, after }], the modes before and after. */
function rawDiff(root, args, env) {
  const fields = git(root, [...args, '--raw', '-z', '--no-renames', '--no-abbrev'], env).split('\0');
  const entries = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [before, after, , , status] = fields[i].slice(1).split(' ');
    entries.push({ file: fields[i + 1], status, before, after });
  }
  return entries;
}
const regular = (mode) => mode === '100644' || mode === '100755';

/** What this branch changes since `base`, and every file it has with its mode. */
function readBranch(root, base) {
  const from = git(root, ['merge-base', '--end-of-options', base, 'HEAD']).trim();
  const changes = rawDiff(root, ['diff', from, 'HEAD']);
  const modes = new Map(git(root, ['ls-tree', '-r', '-z', 'HEAD']).split('\0').filter(Boolean).map((line) => {
    const tab = line.indexOf('\t');
    return [line.slice(tab + 1), line.slice(0, 6)];
  }));
  return { root, base: from, modes, changes, changed: new Set(changes.filter(({ status }) => status !== 'D').map(({ file }) => file)) };
}

/** The header of a patch: { test, expect, body }. Throws at the first line that is not one of the two fields. */
export function parseHeader(text) {
  const start = text.search(/^diff --git /m);
  if (start < 0) throw new Error('it has no "diff --git" line');
  const tests = [];
  const expect = [];
  for (const line of text.slice(0, start).split('\n').slice(0, -1)) {
    const field = /^# (test|expect-red): (\S|\S.*\S)$/u.exec(line);
    if (!field || /\p{Cc}/u.test(line)) throw new Error(`the header takes only "# test: <file>" and "# expect-red: <test name>", not ${quote(line)}`);
    (field[1] === 'test' ? tests : expect).push(field[2]);
  }
  if (tests.length !== 1) throw new Error(`it needs one "# test:" line, not ${String(tests.length)}`);
  if (!expect.length) throw new Error('it needs an "# expect-red:" line');
  if (new Set(expect).size !== expect.length) throw new Error('it names the same test twice');
  return { test: tests[0], expect, body: text.slice(start) };
}

function checkTestFile(branch, test) {
  const plain = /^[A-Za-z0-9._/-]+$/.test(test) && test.split('/').every((part) => part && !/^(?:-|\.\.?$)/.test(part));
  if (!plain) throw new Error(`the test file is not a plain path from the repository root: ${quote(test)}`);
  if (!branch.modes.has(test)) throw new Error('there is no test file ' + quote(test));
  if (!regular(branch.modes.get(test))) throw new Error(`the test file ${quote(test)} is not a regular file`);
  if (!kindOf(test)) throw new Error(`${quote(test)} is not a kind of test this can run (vitest *.test.*, apps/api/test/*.integration.ts, apps/web/e2e/*.spec.ts, apps/desktop/vault-helper/*Tests.swift)`);
}

// --- The names of a header, against the tests its file declares ------------------------------------------------------
// A name that fits no test is otherwise found only after the test file ran once. The plan reads the file instead, without
// loading it: the test(...), it(...), describe(...) and t.test(...) calls it makes, and their titles. A title is a list
// of parts, each a text or a hole (null): what a template's ${...}, a %s of .each or a variable only gives at run time.
// A hole may hold any text, so a test with one in its title fits any name, and one in a suite's title only fits names
// that are its full path. A file this cannot read to its end, or in which it finds no test, is left to the run.

const hole = null;
const nameCharacter = /[\p{ID_Continue}$#]/u;
// After these words a "/" starts a regular expression; after any other word it divides.
const beforeExpression = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
const escapes = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };
const unescapeText = (text) => text.replace(/\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|\r?\n|(.))/gsu,
  (_, long, four, two, other) => {
    const code = long ?? four ?? two;
    if (code !== undefined) return String.fromCodePoint(parseInt(code, 16));
    return other === undefined ? '' : escapes[other] ?? other;
  });

/**
 * The tokens of JavaScript or TypeScript source from `start`: words, texts ({ parts }), regular expressions and single
 * punctuation marks, each with where it starts (`at`). `inside` a template's ${...} it stops after the "}" that ends it,
 * and returns where: { list, end }. The tokens inside ${...} are dropped, unless `keep` puts them in before the template.
 * Throws at a string, template, comment or regular expression that does not end.
 */
function scan(source, start, inside, keep = false) {
  const list = [];
  let depth = 0;
  let i = start;
  const fail = (what) => { throw new Error(`${what} does not end`); };
  const expressionNext = () => {
    const last = list.at(-1);
    if (!last) return true;
    // "<" too: in JSX, "</" closes a tag.
    if (last.type === 'punct') return !')]}<'.includes(last.value);
    return last.type === 'word' && beforeExpression.has(last.value);
  };
  while (i < source.length) {
    const c = source[i];
    if (/\s/u.test(c)) {
      i += 1;
    } else if (source.startsWith('//', i)) {
      const end = source.indexOf('\n', i);
      i = end < 0 ? source.length : end;
    } else if (source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2);
      if (end < 0) fail('a comment');
      i = end + 2;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      for (; source[j] !== c; j += source[j] === '\\' ? 2 : 1) if (j >= source.length || source[j] === '\n') fail('a string');
      list.push({ type: 'text', parts: [unescapeText(source.slice(i + 1, j))], at: i });
      i = j + 1;
    } else if (c === '`') {
      const parts = [];
      let j = i + 1;
      let from = j;
      for (; source[j] !== '`'; j += 1) {
        if (j >= source.length) fail('a template');
        if (source[j] === '\\') {
          j += 1;
        } else if (source.startsWith('${', j)) {
          parts.push(unescapeText(source.slice(from, j)), hole);
          const inner = scan(source, j + 2, true, keep);
          if (keep) list.push(...inner.list);
          j = inner.end - 1;
          from = j + 1;
        }
      }
      parts.push(unescapeText(source.slice(from, j)));
      list.push({ type: 'text', parts, at: i });
      i = j + 1;
    } else if (c === '/' && expressionNext()) {
      let j = i + 1;
      for (let inClass = false; inClass || source[j] !== '/'; j += 1) {
        if (j >= source.length || source[j] === '\n') fail('a regular expression');
        if (source[j] === '\\') j += 1;
        else if (source[j] === '[') inClass = true;
        else if (source[j] === ']') inClass = false;
      }
      j += 1;
      while (j < source.length && nameCharacter.test(source[j])) j += 1;
      list.push({ type: 'regex', value: source.slice(i, j), at: i });
      i = j;
    } else if (nameCharacter.test(c)) {
      let j = i + 1;
      while (j < source.length && nameCharacter.test(source[j])) j += 1;
      list.push({ type: 'word', value: source.slice(i, j), at: i });
      i = j;
    } else {
      if (inside && c === '}' && depth === 0) return { list, end: i + 1 };
      if (inside && c === '{') depth += 1;
      if (inside && c === '}') depth -= 1;
      list.push({ type: 'punct', value: c, at: i });
      i += 1;
    }
  }
  if (inside) fail('a template');
  return { list, end: i };
}

/** Gives each opening bracket the index of the one that closes it. Throws when they do not pair. */
function pairBrackets(list) {
  const open = [];
  for (const [index, token] of list.entries()) {
    if (token.type !== 'punct') continue;
    if ('([{'.includes(token.value)) open.push(index);
    const opener = { ')': '(', ']': '[', '}': '{' }[token.value];
    if (!opener) continue;
    const from = open.pop();
    if (from === undefined || list[from].value !== opener) throw new Error('the brackets do not pair');
    list[from].close = index;
  }
  if (open.length) throw new Error('the brackets do not pair');
}

const isPunct = (token, value) => token?.type === 'punct' && token.value === value;

/** The arguments of the call whose "(" is at `open`, each a list of tokens. A bracket stands for all that it holds. */
function argumentsAt(list, open) {
  const found = [[]];
  for (let k = open + 1; k < list[open].close; k = (list[k].close ?? k) + 1) {
    if (isPunct(list[k], ',')) found.push([]);
    else found.at(-1).push(list[k]);
  }
  return found.filter((tokens) => tokens.length);
}

/** Texts next to each other become one, holes next to each other one, and empty texts go. */
function joinParts(parts) {
  const joined = [];
  for (const part of parts) {
    const last = joined.length - 1;
    if (part === '' || (part === hole && joined[last] === hole)) continue;
    if (part !== hole && typeof joined[last] === 'string') joined[last] += part;
    else joined.push(part);
  }
  return joined;
}

/** The parts of a title: texts joined with "+", or a hole for anything else. `.each` and `.for` fill %s and $name. */
function titleOf(tokens, each) {
  const operands = [[]];
  for (const token of tokens) {
    if (isPunct(token, '+')) operands.push([]);
    else operands.at(-1).push(token);
  }
  const parts = operands.flatMap((operand) => (operand.length === 1 && operand[0].type === 'text' ? operand[0].parts : [hole]));
  const filled = each ? parts.flatMap((part) => (part === hole ? [hole] : part.split(/%[a-zA-Z#%]|\$[\w.]+/).flatMap((text, n) => (n ? [hole, text] : [text])))) : parts;
  return joinParts(filled);
}

const testWords = new Set(['test', 'it']);
const suiteWords = new Set(['describe', 'suite']);
const modifiers = new Set(['only', 'skip', 'todo', 'fixme', 'fail', 'fails', 'concurrent', 'sequential', 'shuffle', 'serial', 'parallel', 'describe']);
// These take arguments of their own before the title: test.each(rows)('title', ...), test.skipIf(condition)('title', ...).
const withRows = new Set(['each', 'for']);
const withCondition = new Set(['runIf', 'skipIf']);

/** A call at `i` that may declare a test or a suite: { suite, each, open }, `open` being the index of its "(". */
function callAt(list, i) {
  const root = list[i];
  if (root.type !== 'word' || isPunct(list[i - 1], '.') || list[i - 1]?.value === 'function') return undefined;
  let suite = suiteWords.has(root.value);
  let each = false;
  let j = i + 1;
  if (!suite && !testWords.has(root.value)) {
    // A subtest of node:test: t.test(...).
    if (!isPunct(list[j], '.') || list[j + 1]?.value !== 'test') return undefined;
    j += 2;
  }
  while (isPunct(list[j], '.') && list[j + 1]?.type === 'word') {
    const word = list[j + 1].value;
    if (withRows.has(word) || withCondition.has(word)) {
      if (!isPunct(list[j + 2], '(')) return undefined;
      each ||= withRows.has(word);
      j = list[j + 2].close + 1;
    } else if (modifiers.has(word)) {
      suite ||= word === 'describe';
      j += 2;
    } else {
      return undefined;
    }
  }
  return isPunct(list[j], '(') ? { suite, each, open: j } : undefined;
}

/**
 * The tests a file declares, as { title, path } in parts. `style` is how its runner names them: 'vitest' and
 * 'playwright' give the path through the suites, 'node' only the title, and counts its suites as tests too.
 */
export function declaredTests(source, style) {
  const start = source.startsWith('#!') ? source.indexOf('\n') + 1 || source.length : 0;
  const { list } = scan(source, start, false);
  pairBrackets(list);
  const calls = [];
  for (let i = 0; i < list.length; i += 1) {
    const call = callAt(list, i);
    if (!call) continue;
    const close = list[call.open].close;
    const [title, second, ...more] = argumentsAt(list, call.open);
    // test.skip(condition, 'why') and test.slow() declare nothing; neither does a definition: test(a, b) { ... }.
    if (!second || (second.length === 1 && second[0].type === 'text' && !more.length) || isPunct(list[close + 1], '{')) continue;
    calls.push({ ...call, close, title: titleOf(title, call.each) });
  }
  const suites = calls.filter(({ suite }) => suite);
  return calls.filter(({ suite }) => style === 'node' || !suite).map(({ open, title }) => {
    if (style === 'node') return { title, path: title };
    const above = suites.filter((outer) => outer.open < open && open < outer.close && outer.title.length).map((outer) => outer.title);
    return { title, path: joinParts([...above, title].flatMap((parts, n) => (n ? [' > ', ...parts] : parts))) };
  });
}

/** Whether a name may stand for a test, by the rule of findTest: its title, its full path, or a part of its title. */
export function mayName({ title, path: full }, name) {
  if (title.includes(hole) || (title[0] ?? '').includes(name)) return true;
  const pattern = full.map((part) => (part === hole ? '[^]*' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('');
  return new RegExp(`^${pattern}$`).test(name);
}

/** How many single characters must change to turn one text into the other. */
function distance(a, b) {
  const [from, to] = [[...a], [...b]];
  let row = Array.from({ length: to.length + 1 }, (_, n) => n);
  for (const [i, character] of from.entries()) {
    const next = [i + 1];
    for (const [j, other] of to.entries()) next.push(Math.min(row[j + 1] + 1, next[j] + 1, row[j] + (character === other ? 0 : 1)));
    row = next;
  }
  return row[to.length];
}

/** Every name of the header must be able to stand for a test that its file declares. */
function checkNames(branch, test, expect) {
  const { declares } = kindOf(test);
  if (!declares) return;
  const source = git(branch.root, ['cat-file', 'blob', 'HEAD:' + test]);
  let tests;
  try {
    tests = declaredTests(source, declares);
  } catch {
    // The run reads the names from the results instead.
    return;
  }
  const missing = tests.length ? expect.find((name) => !tests.some((one) => mayName(one, name))) : undefined;
  if (missing === undefined) return;
  const shown = (parts) => parts.map((part) => part ?? '…').join('');
  const [closest] = [...new Set(tests.flatMap(({ title, path: full }) => [shown(title), shown(full)]))]
    .map((text) => ({ text, far: distance(missing, text) })).sort((a, b) => a.far - b.far);
  throw new Error(`no test in ${test} has the name ${quote(missing)}; the closest is ${quote(closest.text)}. Write the test's current name in the patch header`);
}

/** Every section of a patch must be a plain text change of one existing file. */
function checkSections(body) {
  const files = body.split(/^(?=diff --git )/m).map((section) => {
    const [first, ...rest] = section.split(/^@@ /m)[0].split('\n');
    const file = /^diff --git a\/([A-Za-z0-9._/-]+) b\/\1$/.exec(first)?.[1];
    if (!file) throw new Error('it must name one file, the same on both sides and without quotes: ' + quote(first));
    const index = /^index [0-9a-f]+\.\.[0-9a-f]+(?: 100(?:644|755))?$/;
    const allowed = [...(index.test(rest[0]) ? [rest[0]] : []), '--- a/' + file, '+++ b/' + file, ''];
    const extra = rest.find((line, i) => line !== allowed[i]);
    if (extra !== undefined) throw new Error(`it may only change lines of existing files; unexpected ${quote(extra)}`);
    return file;
  });
  if (new Set(files).size !== files.length) throw new Error('it names the same file twice');
}

/** The files git really changes when it applies the patch, tried on a copy of the index. */
function filesChangedBy(branch, name) {
  const temp = mkdtempSync(path.join(tmpdir(), 'mutation-index-'));
  try {
    const env = { GIT_INDEX_FILE: path.join(temp, 'index') };
    git(branch.root, ['read-tree', 'HEAD'], env);
    try {
      git(branch.root, ['apply', '--cached', '--whitespace=nowarn', name], env);
    } catch (error) {
      throw new Error('it does not apply: ' + quote(String(error.stderr).trim().split('\n')[0]), { cause: error });
    }
    return rawDiff(branch.root, ['diff-index', '--cached', 'HEAD'], env);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** The environment a test file needs, and about how many seconds one run of it takes. */
function cost(root, test) {
  const { env, seconds } = kindOf(test);
  return { env, seconds: seconds(statSync(path.join(root, test)).size / 1024) };
}

// A script is the product of its own test: a patch of scripts/x.mjs may be proved by scripts/x.test.mjs, and by no other test.
const ownScript = (file, test) => /^scripts\/[a-z0-9-]+\.mjs$/.test(file) && test === file.replace(/\.mjs$/, '.test.mjs');

/** One patch, checked: { name, test, expect, files, env, seconds }. Throws the first reason to refuse it. */
export function checkPatch(branch, name) {
  if (!patchName.test(name)) throw new Error(`only lower-case *.patch files go directly in ${folder}`);
  if (branch.modes.get(name) !== '100644') throw new Error('it is not a regular file');
  const { test, expect, body } = parseHeader(git(branch.root, ['cat-file', 'blob', 'HEAD:' + name]));
  checkTestFile(branch, test);
  checkNames(branch, test, expect);
  checkSections(body);
  const entries = filesChangedBy(branch, name);
  if (!entries.length) throw new Error('it changes nothing');
  // test.sh writes the report a Swift test is judged by, so a patch for one may change Swift sources only. One for a Rust
  // test may change Rust sources only.
  const only = !onMacos.has(kindOf(test)?.env) ? undefined : test.endsWith('.rs') ? { kind: 'Rust', end: '.rs' } : { kind: 'Swift', end: '.swift' };
  for (const { file, status, before, after } of entries) {
    if (status !== 'M' || before !== after || !regular(after)) throw new Error(`it may only change lines of existing files; ${quote(file)} is added, deleted or of another type`);
    if ((!product.test(file) || notProduct.test(file)) && !ownScript(file, test)) throw new Error(`it may only change product code, not ${quote(file)}`);
    if (only && !file.endsWith(only.end)) throw new Error(`a patch for a ${only.kind} test may only change ${only.kind} files, not ${quote(file)}`);
    if (!branch.changed.has(file)) throw new Error(`it may only change files this branch changes, not ${quote(file)}`);
  }
  return { name, test, expect, files: entries.map(({ file }) => file), ...cost(branch.root, test) };
}

/** The lines of the list this branch brings. Each is checked after this like any other name; none is ever a command. */
function readList(branch) {
  if (!branch.changed.has(listFile)) throw new Error(`this branch does not bring a ${listFile}`);
  if (branch.modes.get(listFile) !== '100644') throw new Error(`${listFile} is not a regular file`);
  const lines = git(branch.root, ['cat-file', 'blob', 'HEAD:' + listFile]).replace(/\n$/, '').split('\n');
  const twice = lines.find((line, i) => lines.indexOf(line) !== i);
  if (twice !== undefined) throw new Error(`${listFile} names ${quote(twice)} twice`);
  return lines;
}

/** A test file of the list, as an item next to the patches: it has no test that must fail. */
function checkListedTest(branch, test) {
  checkTestFile(branch, test);
  return { name: test, test, expect: [], files: [], ...cost(branch.root, test) };
}

// --- Every guard a branch adds has a patch that breaks it ----------------------------------------------------------
// A guard is code that refuses someone. The plan finds the guards a branch adds or rewrites since --base, and wants for
// each one a patch in test/mutations/ (one the branch brings or one that is already there) that changes that guard
// when it is applied to the file at HEAD. Guards are found by their structure and matched by name, never by searching
// the text of a whole file. Three kinds:
//
//   - a SECURITY DEFINER function or procedure in a migration (CREATE [OR REPLACE] FUNCTION | PROCEDURE): a patch must
//     change its $$ body and keep the function. Each call of br_tenant() in that body (also "br_tenant"() or
//     <schema>.br_tenant()) is a company check of its own, and needs a patch that changes that check.
//   - a row policy in a migration (CREATE POLICY, ALTER POLICY other than RENAME): a patch must change the statement and
//     keep the policy.
//   - a refusal in the source of an app or a package (apps/*/src, packages/*/src; .ts, .mts, .cts, .js, .mjs, .cjs):
//     `if (<condition>) throw new ApiError('FORBIDDEN', ...)`, or that throw anywhere directly in the block of the if.
//     ApiError may be named through its module (errors.ApiError) or by a name it has in the same file: import
//     { ApiError as X }, const X = ApiError, const X = errors.ApiError, const { ApiError: X } = <anything> (also nested,
//     or in for ... of), and those names through one another. A patch must change the condition or the throw.
//
// Each guard is counted where it is: n guards that read the same, also n equal row filters in one function, are n
// guards. A patch counts for a guard only when it changes the code of that guard itself (a change elsewhere in the file,
// such as the name of the function or the path of the route, does not count), the file then has fewer guards that read
// like it, and the function or policy it is in is still there. A patch that changes n guards that read the same must
// take away n of them. One patch counts for one guard only: the plan gives each guard a patch of its own, and fails the
// guards it cannot. Changing only comments or spaces changes nothing here. A guard counts as already there when the
// files the branch changes had the same one at --base (so code that moves is not new); of guards that read the same,
// the ones on lines the branch adds are the new ones. A rewrite in a new migration is new, because the old patches name
// the old file. What this cannot read fails, unless the branch puts a comment "-- no mutation patch: <why>" (SQL) or
// "// no mutation patch: <why>" (TypeScript) in the comment lines right above it, with a reason of at least 10 letters
// or digits; the plan prints every such exemption. Only --from changes is checked. A patch here only has to change the
// guard: its run, red for the named test, is what shows that a test catches it (a patch that only reorders a condition
// counts here, and its run is what refuses it).
//
// These cannot be read, and fail: a call of a method of ApiError (ApiError.forbidden()), a class that extends ApiError,
// ApiError given to a name in another way (X = ApiError after X is declared, let X: T = ApiError, a default value,
// a class field, ({ ApiError: a.b } = errors)), ApiError given out by return, ApiError taken out of what a call or
// brackets give (require('./http').ApiError, (await import('./http')).ApiError, errors?.ApiError), and ApiError in
// brackets of its own, after await or with a type put on it ((ApiError), await ApiError, <any>ApiError,
// (ApiError as any)).
//
// A type that names ApiError is no guard: type X = ApiError, type X<T> = ApiError, the type a parameter of a type has
// when none is given (in type, interface, class, function and arrow function: <E = ApiError>), the type of a const, let
// or var (const { ApiError: X }: { ApiError: typeof ApiError } = errors), and import('./http').ApiError without await.
// Some types are read as values. The type a parameter of a type has when none is given fails as above in a method
// (pick<E = ApiError>()) and in an async arrow function. A type { ApiError: ... } is read as taking ApiError out of an
// object on a second name of one const, let or var (let a, b: { ... } = ...), on a parameter with a default value, and
// on a class field with a value: { ApiError: typeof ApiError } fails as above, and { ApiError: X } makes X a name of
// ApiError. ApiError in brackets of its own fails too in a type ((ApiError)[]), as the one parameter of an arrow
// function, and as the one argument of a call with a type (f<T>(ApiError)).
//
// Limits, left to review: a FORBIDDEN refusal written another way (a 403 response, another error class, a function
// that makes or throws the error, NOT_FOUND to hide what exists); ApiError under a name this does not follow: given in
// another file (export default, a re-export under another name, a module of its own), taken out in the parameters of a
// function (({ ApiError: X }) => ...), out of an array, or by errors['ApiError'], or handed on as a value (an argument
// of a call, an element of an array, a value in an object, a branch of ?: or of ||, the body of an arrow function), and
// a method of it kept apart from the call (const make = ApiError.forbidden); a source file that does not name ApiError
// (it is not read); .tsx and .jsx files; source outside apps/*/src and packages/*/src; a policy's own conditions
// beyond being changed at all; ENABLE / DISABLE / FORCE ROW LEVEL SECURITY; DROP POLICY and DROP FUNCTION; a company
// check that is not a call of br_tenant() (another function, or a quoted name in another case); GRANT and REVOKE; the
// SQL in scripts/postgres/; and SQL or TypeScript that builds these at run time other than the forms named above.
// Code outside a function is read too: its owner is "(top level)".
// .github/workflows/guard-patches.yml runs this plan on every pull request.

const migrationFile = /^(?:apps|packages)\/[^/]+\/migrations\/[^/]+\.sql$/;
const routeFile = (file) => /^(?:apps|packages)\/[^/]+\/src\/.+\.[cm]?[jt]s$/.test(file) && !notProduct.test(file);
const exemptionMark = (file) => (file.endsWith('.sql') ? '--' : '//');
const guardText = /\bsecurity\s+definer\b|\b(?:create|alter)\s+policy\b/i;

/** The tokens of SQL from `from` to `to`: { type, value, at, end }. Words are lower case; a $tag$ body is one token. */
function sqlTokens(source, from = 0, to = source.length) {
  const list = [];
  const at = (pattern, i) => {
    pattern.lastIndex = i;
    const found = pattern.exec(source);
    return found && found.index === i && i + found[0].length <= to ? found[0] : undefined;
  };
  const fail = (what, i) => { throw new Error(`${what} at line ${String(lineOf(source, i))} does not end`); };
  let i = from;
  while (i < to) {
    const start = i;
    let token;
    if (/\s/u.test(source[i])) {
      i += 1;
      continue;
    } else if (source.startsWith('--', i)) {
      const end = source.indexOf('\n', i);
      i = end < 0 || end > to ? to : end;
      continue;
    } else if (source.startsWith('/*', i)) {
      let depth = 0;
      do {
        if (i >= to) fail('a comment', start);
        if (source.startsWith('/*', i)) { depth += 1; i += 2; } else if (source.startsWith('*/', i)) { depth -= 1; i += 2; } else i += 1;
      } while (depth > 0);
      continue;
    } else if (at(/\$\d+/y, i)) {
      token = { type: 'param', value: at(/\$\d+/y, i) };
      i += token.value.length;
    } else if (at(/\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/y, i)) {
      const tag = at(/\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/y, i);
      const end = source.indexOf(tag, i + tag.length);
      if (end < 0 || end + tag.length > to) fail('a $$ body', start);
      token = { type: 'body', value: source.slice(i + tag.length, end), from: i + tag.length, to: end };
      i = end + tag.length;
    } else if (at(/(?:[eE]|[bBxXnN]|[uU]&)?'/y, i)) {
      const escapes = /^[eE]/.test(source[i]);
      i += at(/(?:[eE]|[bBxXnN]|[uU]&)?'/y, i).length;
      const inner = i;
      for (;;) {
        if (i >= to) fail('a text', start);
        if (escapes && source[i] === '\\') i += 2;
        else if (source.startsWith("''", i)) i += 2;
        else if (source[i] === "'") break;
        else i += 1;
      }
      token = { type: 'text', value: source.slice(inner, i) };
      i += 1;
    } else if (at(/(?:[uU]&)?"/y, i)) {
      i += at(/(?:[uU]&)?"/y, i).length;
      const inner = i;
      for (;;) {
        if (i >= to) fail('a quoted name', start);
        if (source.startsWith('""', i)) i += 2;
        else if (source[i] === '"') break;
        else i += 1;
      }
      token = { type: 'quoted', value: source.slice(inner, i) };
      i += 1;
    } else if (at(/[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*/y, i)) {
      const word = at(/[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*/y, i);
      token = { type: 'word', value: word.toLowerCase() };
      i += word.length;
    } else if (at(/(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y, i)) {
      token = { type: 'number', value: at(/(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y, i) };
      i += token.value.length;
    } else if (source.startsWith('::', i)) {
      token = { type: 'punct', value: '::' };
      i += 2;
    } else if ('()[],;.:'.includes(source[i])) {
      token = { type: 'punct', value: source[i] };
      i += 1;
    } else if ('+-*/<>=~!@#%^&|`?'.includes(source[i])) {
      let j = i;
      while (j < to && '+-*/<>=~!@#%^&|`?'.includes(source[j]) && !source.startsWith('--', j) && !source.startsWith('/*', j)) j += 1;
      token = { type: 'op', value: source.slice(i, j) };
      i = j;
    } else {
      throw new Error(`${quote(source[i])} at line ${String(lineOf(source, i))} is not SQL this can read`);
    }
    list.push({ ...token, at: start, end: i });
  }
  return list;
}

function lineOf(source, at) {
  let line = 1;
  for (let i = source.indexOf('\n'); i >= 0 && i < at; i = source.indexOf('\n', i + 1)) line += 1;
  return line;
}
const wordOf = (token) => (token?.type === 'word' ? token.value : undefined);
const isName = (token) => token?.type === 'word' || token?.type === 'quoted';
const normal = (tokens) => tokens.map(({ type, value }) => `${type}:${value}`).join(' ');
const shown = (source, first, last) => source.slice(first.at, last.end).replace(/\s+/g, ' ');

/** The name at `i`, with its schema left out: { name, next }, or undefined. */
function sqlName(tokens, i) {
  let name;
  for (;;) {
    if (!isName(tokens[i])) return undefined;
    name = tokens[i].value;
    if (!isPunct(tokens[i + 1], '.')) return { name, next: i + 1 };
    i += 2;
  }
}

/** Whether tokens make a security definer function or a policy, also inside their texts and $$ bodies. */
function makesGuard(source, tokens) {
  return tokens.some((token, i) => (wordOf(token) === 'security' && wordOf(tokens[i + 1]) === 'definer')
    || (['create', 'alter'].includes(wordOf(token)) && wordOf(tokens[i + 1]) === 'policy')
    || inner(source, token));
}
/** Whether a text or $$ body makes a security definer function or a policy. */
function inner(source, token) {
  if (token.type === 'text') return guardText.test(token.value);
  if (token.type !== 'body') return false;
  try {
    return makesGuard(source, sqlTokens(source, token.from, token.to));
  } catch {
    return guardText.test(token.value);
  }
}

const operand = (token) => ['word', 'quoted', 'param', 'text', 'number'].includes(token?.type);
const symmetric = new Set(['=', '<>', '!=']);
// br_tenant, BR_TENANT or "br_tenant": a quoted name keeps its case, so "BR_TENANT" is another function.
const isTenant = (token) => isName(token) && token.value === 'br_tenant';

/** The company check of the br_tenant() call at `i` of a body: { text, canon, from, to }, from and to where it is. */
function companyCheck(source, tokens, i) {
  // <schema>.br_tenant(): the schema is part of the call.
  let first = i;
  while (isPunct(tokens[first - 1], '.') && isName(tokens[first - 2])) first -= 2;
  const call = { first: tokens[first], last: tokens[i + 2] };
  const compared = (op, other) => {
    const [a, b] = [normal(other.slice()), 'br_tenant()'].sort();
    return `${a} ${op === '!=' ? '<>' : op} ${b}`;
  };
  // After: br_tenant() = x, br_tenant() IS [NOT] DISTINCT FROM x, br_tenant() IS [NOT] NULL
  const after = (() => {
    let j = i + 3;
    let op;
    const not = wordOf(tokens[j + 1]) === 'not' ? 1 : 0;
    if (wordOf(tokens[j]) === 'is' && wordOf(tokens[j + 1 + not]) === 'null') {
      return { canon: `br_tenant() ${not ? 'is not null' : 'is null'}`, first: call.first, last: tokens[j + 1 + not] };
    }
    if (tokens[j]?.type === 'op' && symmetric.has(tokens[j].value)) { op = tokens[j].value; j += 1; } else if (wordOf(tokens[j]) === 'is') {
      const not = wordOf(tokens[j + 1]) === 'not' ? 1 : 0;
      if (wordOf(tokens[j + 1 + not]) !== 'distinct' || wordOf(tokens[j + 2 + not]) !== 'from') return undefined;
      op = not ? 'is not distinct from' : 'is distinct from';
      j += 3 + not;
    } else return undefined;
    if (!operand(tokens[j])) return undefined;
    let end = j;
    while (isPunct(tokens[end + 1], '.') && operand(tokens[end + 2])) end += 2;
    return { op, other: tokens.slice(j, end + 1), first: call.first, last: tokens[end] };
  })();
  const before = (() => {
    let j = first - 1;
    let op;
    if (tokens[j]?.type === 'op' && symmetric.has(tokens[j].value)) { op = tokens[j].value; j -= 1; } else if (wordOf(tokens[j]) === 'from' && wordOf(tokens[j - 1]) === 'distinct') {
      const not = wordOf(tokens[j - 2]) === 'not' ? 1 : 0;
      if (wordOf(tokens[j - 2 - not]) !== 'is') return undefined;
      op = not ? 'is not distinct from' : 'is distinct from';
      j -= 3 + not;
    } else return undefined;
    if (!operand(tokens[j])) return undefined;
    let start = j;
    while (isPunct(tokens[start - 1], '.') && operand(tokens[start - 2])) start -= 2;
    return { op, other: tokens.slice(start, j + 1), first: tokens[start], last: call.last };
  })();
  const found = before ?? after;
  if (found) {
    return { text: shown(source, found.first, found.last), canon: found.canon ?? compared(found.op, found.other), from: found.first.at, to: found.last.end };
  }
  // Not a comparison this knows: the tokens around the call stand for it, and its line shows where it is.
  const around = [tokens[first - 1], ...tokens.slice(first, i + 3), tokens[i + 3]].filter(Boolean);
  const start = source.lastIndexOf('\n', call.first.at) + 1;
  const end = source.indexOf('\n', call.first.at);
  return {
    text: source.slice(start, end < 0 ? source.length : end).replace(/\s+/g, ' ').trim().slice(0, 100), canon: normal(around),
    from: around[0].at, to: around.at(-1).end,
  };
}

/**
 * The guards of a migration: [{ kind, identity, key, at, spans, label, ... }]. `identity` names a function or policy,
 * `key` is it with all that a patch could change, `spans` are where its own code is: [[from, to]] in `source`. Throws
 * when the file cannot be read at all.
 */
function readSql(source) {
  const tokens = sqlTokens(source);
  const statements = [[]];
  for (const token of tokens) {
    if (isPunct(token, ';')) statements.push([]);
    else statements.at(-1).push(token);
  }
  const guards = [];
  const unreadable = (statement, what, how) => guards.push({
    kind: 'unreadable', key: 'unreadable\0' + normal(statement), at: statement[0].at, label: what, how,
  });
  const dynamic = (statement) => unreadable(statement, 'a statement that makes a security definer function or a policy in a way this cannot read',
    'write it as a plain CREATE FUNCTION or CREATE POLICY statement');
  for (const statement of statements.filter((list) => list.length)) {
    const words = statement.slice(0, 4).map(wordOf);
    const replace = words[1] === 'or' && words[2] === 'replace' ? 2 : 0;
    if (words[0] === 'create' && ['function', 'procedure'].includes(words[1 + replace])) {
      const named = sqlName(statement, 2 + replace);
      if (!named || !isPunct(statement[named.next], '(')) {
        if (makesGuard(source, statement)) dynamic(statement);
        continue;
      }
      const { name } = named;
      let close = named.next;
      for (let depth = 0; close < statement.length; close += 1) {
        if (isPunct(statement[close], '(')) depth += 1;
        if (isPunct(statement[close], ')')) depth -= 1;
        if (depth === 0) break;
      }
      const identity = `function\0${name}\0${normal(statement.slice(named.next + 1, close))}`;
      let definer = false;
      let body;
      for (let i = close + 1, depth = 0; i < statement.length; i += 1) {
        if (isPunct(statement[i], '(')) depth += 1;
        if (isPunct(statement[i], ')')) depth -= 1;
        if (depth) continue;
        if (wordOf(statement[i]) === 'security' && wordOf(statement[i + 1]) === 'definer') definer = true;
        if (wordOf(statement[i]) === 'as' && !body) body = statement[i + 1];
      }
      if (statement.some((token) => inner(source, token))) {
        unreadable(statement, `function ${name}, which makes a security definer function or a policy in its body`, 'make it in a statement of its own');
        continue;
      }
      if (!definer) continue;
      if (body?.type !== 'body') {
        unreadable(statement, `function ${name}, which has no $$ body`, 'write its body as AS $$ ... $$');
        continue;
      }
      let inside;
      try {
        inside = sqlTokens(source, body.from, body.to);
      } catch (error) {
        unreadable(statement, `function ${name}, whose body this cannot read (${error.message})`, 'write its body as plain SQL');
        continue;
      }
      guards.push({
        kind: 'function', identity, key: `${identity}\0${normal(inside)}`, at: statement[0].at, spans: [[body.from, body.to]], name, label: `function ${name}`,
      });
      for (const [i, token] of inside.entries()) {
        if (!isTenant(token) || !isPunct(inside[i + 1], '(') || !isPunct(inside[i + 2], ')')) continue;
        const { text, canon, from, to } = companyCheck(source, inside, i);
        guards.push({
          kind: 'company', identity, key: `${identity}\0company\0${canon}`, at: token.at, spans: [[from, to]], name, text,
          label: `company check ${quote(text)} in function ${name}`,
        });
      }
    } else if ((words[0] === 'create' || words[0] === 'alter') && words[1] === 'policy') {
      const named = sqlName(statement, 2);
      const table = named && wordOf(statement[named.next]) === 'on' ? sqlName(statement, named.next + 1) : undefined;
      if (!table) {
        unreadable(statement, 'a policy statement this cannot read', 'write it as CREATE POLICY <name> ON <table> ...');
        continue;
      }
      if (words[0] === 'alter' && wordOf(statement[table.next]) === 'rename') continue;
      const identity = `${words[0]} policy\0${named.name}\0${table.name}`;
      guards.push({
        kind: 'policy', identity, key: `${identity}\0${normal(statement)}`, at: statement[0].at, spans: [[statement[0].at, statement.at(-1).end]],
        name: named.name, label: `policy ${named.name} on ${table.name}`,
      });
    } else if (makesGuard(source, statement)) {
      dynamic(statement);
    }
  }
  return guards;
}

const routeMethods = new Set(['get', 'post', 'put', 'patch', 'delete', 'all', 'on', 'use']);
const controlWords = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'function']);

/** For each token, the bracket it is directly in (-1 for none), and for each closing bracket the one it closes. */
function nesting(list) {
  const parent = [];
  const opener = new Map();
  const open = [];
  for (const [i, token] of list.entries()) {
    parent.push(open.at(-1) ?? -1);
    if (token.type !== 'punct') continue;
    if ('([{'.includes(token.value)) open.push(i);
    if (')]}'.includes(token.value)) {
      opener.set(i, open.pop());
      parent[i] = open.at(-1) ?? -1;
    }
  }
  return { parent, opener };
}

/** From the end of a TypeScript return type back to the ")" before it, or `j` when there is no such type. */
function beforeReturnType(list, j) {
  for (let i = j; i > 0 && j - i < 40; i -= 1) {
    const token = list[i];
    if (isPunct(token, ':') && isPunct(list[i - 1], ')')) return i - 1;
    if (!(token.type === 'word' || token.type === 'text' || (token.type === 'punct' && '.<>|&,?[]'.includes(token.value)))) return j;
  }
  return j;
}

/** The name of the function whose body is the "{" at `k`, or undefined when it has none. */
function blockName(list, nest, k) {
  const arrow = isPunct(list[k - 1], '>') && isPunct(list[k - 2], '=');
  const end = beforeReturnType(list, k - (arrow ? 3 : 1));
  const params = isPunct(list[end], ')') ? nest.opener.get(end) : arrow && list[end]?.type === 'word' ? end : undefined;
  if (params === undefined) return undefined;
  if (!arrow) {
    // function name<T>(...) {: past the type parameters.
    let w = params - 1;
    for (let depth = 0; isPunct(list[w], '>') || depth > 0; w -= 1) {
      if (w <= 0) return undefined;
      if (isPunct(list[w], '>')) depth += 1;
      if (isPunct(list[w], '<')) depth -= 1;
      if (depth === 0) { w -= 1; break; }
    }
    const word = list[w];
    return word?.type === 'word' && !controlWords.has(word.value) ? word.value : undefined;
  }
  const before = params - (list[params - 1]?.value === 'async' ? 2 : 1);
  if ((isPunct(list[before], '=') || isPunct(list[before], ':')) && list[before - 1]?.type === 'word') {
    // const name: Type = (...) => {
    if (isPunct(list[before], '=') && isPunct(list[before - 2], ':') && list[before - 3]?.type === 'word') return list[before - 3].value;
    return list[before - 1].value;
  }
  const call = nest.parent[params];
  const method = list[call - 1];
  if (call >= 0 && isPunct(list[call], '(') && method?.type === 'word' && routeMethods.has(method.value) && isPunct(list[call - 2], '.')) {
    const [first] = argumentsAt(list, call);
    const route = first?.length === 1 && first[0].type === 'text' ? first[0].parts.map((part) => part ?? '…').join('') : '…';
    return `${method.value} '${route}'`;
  }
  return undefined;
}

/** The function a token is in: its name, the route it handles, or "(top level)". */
function ownerOf(list, nest, i) {
  for (let k = nest.parent[i]; k >= 0; k = nest.parent[k]) {
    const name = isPunct(list[k], '{') ? blockName(list, nest, k) : undefined;
    if (name) return name;
  }
  return '(top level)';
}

const normalJs = (tokens) => tokens.map((token) => (token.type === 'text' ? JSON.stringify(token.parts) : token.value)).join(' ');

/** The guards of an API source file: each `throw new ApiError('FORBIDDEN')` under an if, and the ones this cannot read. */
function readRoutes(source) {
  const { list } = scan(source, 0, false, true);
  pairBrackets(list);
  const nest = nesting(list);
  const guards = [];
  const declares = (token) => ['const', 'let', 'var'].includes(wordOf(token));
  // An "=" that gives a value: not ==, ===, !=, <=, >= or =>.
  const assigns = (j) => isPunct(list[j], '=') && !isPunct(list[j + 1], '=') && !isPunct(list[j + 1], '>')
    && !(list[j - 1]?.type === 'punct' && '=!<>'.includes(list[j - 1].value) && list[j - 1].at + 1 === list[j].at);
  // An "=" that gives a value right after the ">" of a type: let X: Foo<A>= errors. In a >= b no "<" is open.
  const assignsAfterType = (j) => isPunct(list[j], '=') && isPunct(list[j - 1], '>') && angleOpen(j - 2) !== undefined;
  // The type written after a name or a { } of const, let or var: const { ApiError: X }: { ... } = errors, const x: { ... }.
  const typed = (b) => isPunct(list[b - 1], ':')
    && ((isPunct(list[b - 2], '}') && pattern(nest.opener.get(b - 2))) || (list[b - 2]?.type === 'word' && declares(list[b - 3])));
  // A { } that takes values out of an object: after const, let or var, before "=", or as a value in one; not a type.
  const pattern = (b) => isPunct(list[b], '{') && !typed(b)
    && (declares(list[b - 1]) || assigns(list[b].close + 1) || (isPunct(list[b - 1], ':') && pattern(nest.parent[b])));
  // The ">" of "=>", which closes no angle brackets.
  const arrowEnd = (j) => isPunct(list[j], '>') && isPunct(list[j - 1], '=') && list[j - 1].at + 1 === list[j].at;
  // Back from `j`, past what is in brackets: the "<" of the angle brackets `j` is in, or undefined.
  const angleOpen = (j) => {
    for (let depth = 0; j >= 0; j -= 1) {
      const { type, value } = list[j];
      if (type !== 'punct') continue;
      if (')]}'.includes(value)) j = nest.opener.get(j);
      else if ('([{;'.includes(value)) return undefined;
      else if (value === '>' && !arrowEnd(j)) depth += 1;
      else if (value === '<' && (depth -= 1) < 0) return j;
    }
    return undefined;
  };
  // Whether the word type or interface before the name at `j` is a value and declares nothing: a word that declares has
  // its name on the same line, with only spaces between them.
  const apart = (j) => list[j]?.type === 'word' && ['type', 'interface'].includes(wordOf(list[j - 1]))
    && !/^[ \t]+$/.test(source.slice(list[j - 1].at + list[j - 1].value.length, list[j].at));
  // Whether the "<" at `p` opens the parameters of a type: type X<, interface X<, class X<, function f<, function* f<,
  // function <, or those of an arrow function, where no value can stand before a "<" (= <, (<, , <, : <, ? <).
  const typeParameters = (p) => p !== undefined && !apart(p - 1) && (
    (list[p - 1]?.type === 'word' && (['type', 'interface', 'class', 'function'].includes(wordOf(list[p - 2]))
      || (isPunct(list[p - 2], '*') && wordOf(list[p - 3]) === 'function')))
    || wordOf(list[p - 1]) === 'function'
    || ['=', '(', ',', ':', '?'].some((mark) => isPunct(list[p - 1], mark)));
  // Whether the "<" at `p` opens the parameters of a type alias: type X<.
  const aliasParameters = (p) => p !== undefined && !apart(p - 1) && list[p - 1]?.type === 'word' && wordOf(list[p - 2]) === 'type';
  // Round brackets that hold one value, and not the arguments of a call: = (X), new (X), return (X), but not f(X).
  const groups = (p) => isPunct(list[p], '(') && !isPunct(list[p - 1], ')') && !isPunct(list[p - 1], ']')
    && (list[p - 1]?.type !== 'word' || beforeExpression.has(list[p - 1].value) || ['default', 'extends'].includes(list[p - 1].value));
  // Whether the word at `k` is one of the names in the { } of an import or export: { X }, { a, X }, { type X }.
  const listed = (k) => isPunct(list[nest.parent[k]], '{')
    && ['{', ','].some((mark) => isPunct(list[wordOf(list[k - 1]) === 'type' ? k - 2 : k - 1], mark));
  // Whether the name from `start` to `k` is in brackets of its own, after await, or has a type put on it: (X), await X,
  // <any>X, X as any, X satisfies Y.
  const wrapped = (start, k) => (groups(start - 1) && isPunct(list[k + 1], ')'))
    || wordOf(list[start - 1]) === 'await'
    || (isPunct(list[start - 1], '>') && !arrowEnd(start - 1) && angleOpen(start - 2) !== undefined)
    || (['as', 'satisfies'].includes(wordOf(list[k + 1])) && !listed(k));
  const keep = 'keep it as const <name> = ApiError, const <name> = <module>.ApiError, const { ApiError: <name> } = <module>, or import { ApiError as <name> }';
  /**
   * Where the ApiError named at `k` goes on to another name in this file: { name } for one this follows, { lost } (the
   * tokens, what it is) for one it cannot, or undefined when it does not go on.
   */
  const follow = (k) => {
    const token = list[k];
    if (token.type !== 'word' || isPunct(list[k + 1], '.')) return undefined;
    const b = nest.parent[k];
    if (token.value === 'ApiError' && pattern(b) && (isPunct(list[k - 1], '{') || isPunct(list[k - 1], ','))) {
      // const { ApiError: X } = errors: X is ApiError too. const { ApiError } = errors keeps its name.
      if (!isPunct(list[k + 1], ':')) return undefined;
      if (list[k + 2]?.type === 'word' && [',', '}', '='].some((mark) => isPunct(list[k + 3], mark))) return { name: list[k + 2].value };
      return { lost: [k, list[k + 2]?.close ?? k + 2, 'ApiError taken out of an object into a name this cannot follow'] };
    }
    let start = k;
    while (isPunct(list[start - 1], '.') && list[start - 2]?.type === 'word') start -= 2;
    if (token.value === 'ApiError' && isPunct(list[start - 1], '.')) {
      // Taken out of what a call or brackets give: require('./http.ts').ApiError, (await import('./http.ts')).ApiError,
      // errors?.ApiError. import('./http.ts').ApiError without await is a type: a module not loaded has no ApiError.
      const close = start - 2;
      const open = isPunct(list[close], ')') || isPunct(list[close], ']') ? nest.opener.get(close) : close;
      if (isPunct(list[close], ')') && wordOf(list[open - 1]) === 'import' && wordOf(list[open - 2]) !== 'await') return undefined;
      return { lost: [list[open - 1]?.type === 'word' ? open - 1 : Math.max(open, 0), k, 'ApiError taken out of a value this cannot follow'] };
    }
    if (start === k ? !names.has(token.value) : token.value !== 'ApiError') return undefined;
    const shownName = list.slice(start, k + 1).map(({ value }) => value).join('');
    if (assigns(start - 1) || assignsAfterType(start - 1)) {
      const kept = { lost: [Math.max(start - 2, 0), k, `${shownName} kept under a name this cannot follow`] };
      // const X = ApiError, const X = errors.ApiError. A type of that name (type X = ApiError) is no value.
      if (list[start - 2]?.type === 'word' && declares(list[start - 3])) return { name: list[start - 2].value };
      if (apart(start - 2)) return kept;
      if (list[start - 2]?.type === 'word' && wordOf(list[start - 3]) === 'type') return undefined;
      // Nor is a type with parameters (type X<T> = ApiError), or the type a parameter of a type has when none is given
      // (function f<E = ApiError>).
      if (isPunct(list[start - 2], '>') && aliasParameters(angleOpen(start - 3))) return undefined;
      if (typeParameters(angleOpen(start - 2))) return undefined;
      return kept;
    }
    if (wordOf(list[start - 1]) === 'return') return { lost: [start - 1, k, `${shownName} given out by return`] };
    if (wrapped(start, k)) return { lost: [Math.max(start - 1, 0), k, `${shownName} used as a value this cannot follow`] };
    // import { ApiError as X }
    if (token.value === 'ApiError' && wordOf(list[k + 1]) === 'as' && list[k + 2]?.type === 'word') return { name: list[k + 2].value };
    return undefined;
  };
  // The names ApiError goes by in this file: its own, and those it is imported as, kept in or taken out as, also
  // through one another (const A = ApiError; const B = A).
  const names = new Set(['ApiError']);
  for (let size = 0; size !== names.size;) {
    size = names.size;
    for (const k of list.keys()) {
      const name = follow(k)?.name;
      if (name !== undefined) names.add(name);
    }
  }
  const how = "write each refusal as if (<condition>) throw new ApiError('FORBIDDEN', ...)";
  const unreadable = (i, from, to, what, fix) => {
    const owner = ownerOf(list, nest, i);
    guards.push({ kind: 'unreadable', key: `route\0${owner}\0unreadable\0${normalJs(list.slice(from, to + 1))}`, at: list[i].at, label: `${what}, in ${owner}`, how: fix });
  };
  for (const [i, token] of list.entries()) {
    if (token.type !== 'word' || !names.has(token.value)) continue;
    const lost = follow(i)?.lost;
    if (lost) {
      unreadable(i, lost[0], lost[1], lost[2], keep);
      continue;
    }
    // ApiError or errors.ApiError: `start` is where its name starts.
    let start = i;
    while (isPunct(list[start - 1], '.') && list[start - 2]?.type === 'word') start -= 2;
    if (wordOf(list[start - 1]) === 'extends') {
      unreadable(i, start - 1, i, `a class that extends ${token.value}`, `throw ${token.value} itself`);
      continue;
    }
    if (isPunct(list[i + 1], '.') && list[i + 2]?.type === 'word' && isPunct(list[i + 3], '(')) {
      unreadable(i, start, list[i + 3].close, `an ApiError made by ${token.value}.${list[i + 2].value}()`, how);
      continue;
    }
    if (!isPunct(list[i + 1], '(')) continue;
    // new ApiError(...) or new errors.ApiError(...): `made` is where "new" is.
    const made = start - 1;
    if (wordOf(list[made]) !== 'new' || isPunct(list[made - 1], '.')) continue;
    const [code] = argumentsAt(list, i + 1);
    const literal = code?.length === 1 && code[0].type === 'text' && !code[0].parts.includes(hole) ? code[0].parts.join('') : undefined;
    if (literal !== undefined && literal !== 'FORBIDDEN') continue;
    const owner = ownerOf(list, nest, i);
    // The ")" of the if: right before the throw, or before the "{" of the block the throw is directly in.
    let close;
    if (literal !== undefined && wordOf(list[made - 1]) === 'throw') {
      const block = nest.parent[made - 1];
      close = isPunct(list[made - 2], ')') ? made - 2 : isPunct(list[block], '{') && isPunct(list[block - 1], ')') ? block - 1 : undefined;
    }
    const open = close === undefined ? undefined : nest.opener.get(close);
    if (open === undefined || wordOf(list[open - 1]) !== 'if' || open + 1 >= close) {
      unreadable(i, made, list[i + 1].close, literal === undefined ? 'an ApiError whose code is not a plain text' : 'a FORBIDDEN refusal that is not directly under an if', how);
      continue;
    }
    const condition = list.slice(open + 1, close);
    const text = source.slice(condition[0].at, list[close].at).replace(/\s+/g, ' ').trim();
    // Its own code: the if with its condition, and the throw.
    const spans = [[list[open - 1].at, list[close].at + 1], [list[made - 1].at, list[list[i + 1].close].at + 1]];
    guards.push({
      kind: 'route', key: `route\0${owner}\0${normalJs(condition)}`, at: list[open - 1].at, spans, owner, text, label: `route check ${quote(text)} in ${owner}`,
    });
  }
  return guards;
}

/** The guards of a file, or one that says the file cannot be read. */
function guardsOf(file, source) {
  // A source file that never names ApiError has no refusal of this kind, and is not read.
  if (!migrationFile.test(file) && !/\bApiError\b/.test(source)) return [];
  try {
    return migrationFile.test(file) ? readSql(source) : readRoutes(source);
  } catch (error) {
    return [{ kind: 'unreadable', key: 'file\0' + file, at: 0, label: `${file}, which this cannot read (${error.message})`, how: 'write it so that it can be read', whole: true }];
  }
}

/** How many times each key and each function or policy is in a file. */
function counted(guards) {
  const keys = new Map();
  const names = new Map();
  const add = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
  for (const { kind, identity, key } of guards) {
    add(keys, key);
    if (kind === 'function' || kind === 'policy') add(names, identity);
  }
  return { keys, names };
}

/**
 * Whether a patch breaks this one guard: it changes the guard's own code (`hit`: the guards whose code it changes), the
 * file then has as many fewer guards that read like it as it changes, and it still has the function or policy the
 * guard is in. A patch that changes two guards that read the same but takes away one may have broken either.
 */
const breaks = (guard, hit, before, after) => {
  const same = hit.filter(({ key }) => key === guard.key);
  return same.includes(guard)
    && (guard.identity === undefined || after.names.get(guard.identity) === before.names.get(guard.identity))
    && before.keys.get(guard.key) - (after.keys.get(guard.key) ?? 0) === same.length;
};

/** Where `patched` changes `blob` (whose text is `source`): [{ from, to }] in `source`, `from` equal to `to` where it only adds. */
function changedRanges(root, source, blob, patched) {
  const starts = [0];
  for (let i = source.indexOf('\n'); i >= 0; i = source.indexOf('\n', i + 1)) starts.push(i + 1);
  const ranges = [];
  const add = (hunk) => {
    if (!hunk) return;
    // Of the lines it takes out and puts in, only what differs: the same text at the start and at the end is left out.
    const old = hunk.minus.join('\n');
    const now = hunk.plus.join('\n');
    const at = hunk.old ? starts[hunk.start - 1] : (starts[hunk.start] ?? source.length);
    let head = 0;
    while (head < old.length && head < now.length && old[head] === now[head]) head += 1;
    let tail = 0;
    while (tail < old.length - head && tail < now.length - head && old[old.length - 1 - tail] === now[now.length - 1 - tail]) tail += 1;
    ranges.push({ from: at + head, to: at + old.length - tail });
  };
  let hunk;
  for (const line of git(root, ['diff', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', blob, patched]).split('\n')) {
    const found = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (found) {
      add(hunk);
      hunk = { start: Number(found[1]), old: Number(found[2] ?? '1'), now: Number(found[3] ?? '1'), minus: [], plus: [] };
    } else if (hunk && line.startsWith('-') && hunk.minus.length < hunk.old) {
      hunk.minus.push(line.slice(1));
    } else if (hunk && line.startsWith('+') && hunk.plus.length < hunk.now) {
      hunk.plus.push(line.slice(1));
    }
  }
  add(hunk);
  return ranges;
}

/** Whether a change ({ from, to }) is in the code [from, to] of a guard; one that only adds counts at its edges too. */
const touches = (change, [from, to]) => (change.from === change.to ? from <= change.from && change.from <= to : change.from < to && from < change.to);

/** The patches in test/mutations/ that name `file`, the branch's own first. */
function patchesFor(branch, file) {
  let found;
  try {
    found = git(branch.root, ['grep', '-l', '-F', '-e', `diff --git a/${file} b/${file}`, 'HEAD', '--', folder]);
  } catch (error) {
    if (error.status === 1) return [];
    throw error;
  }
  const names = found.split('\n').map((line) => line.replace(/^HEAD:/, '')).filter((name) => patchName.test(name));
  return names.toSorted((a, b) => Number(branch.changed.has(b)) - Number(branch.changed.has(a)) || a.localeCompare(b));
}

/**
 * For each new guard of a file ({ guard, patches }), adds to `patches` the names of the patches that break it. Stops
 * when each has `enough`: as many as there are new guards in all, so that each can still get a patch of its own.
 */
function patchesBreaking(branch, file, source, guards, fresh, enough) {
  if (!/^[A-Za-z0-9._/-]+$/.test(file)) return;
  const before = counted(guards);
  const blob = git(branch.root, ['rev-parse', 'HEAD:' + file]).trim();
  const temp = mkdtempSync(path.join(tmpdir(), 'mutation-guard-'));
  try {
    const env = { GIT_INDEX_FILE: path.join(temp, 'index') };
    const patchFile = path.join(temp, 'patch');
    for (const name of patchesFor(branch, file)) {
      if (fresh.every(({ patches }) => patches.length >= enough)) break;
      writeFileSync(patchFile, git(branch.root, ['cat-file', 'blob', 'HEAD:' + name]));
      git(branch.root, ['update-index', '--add', '--cacheinfo', `${branch.modes.get(file)},${blob},${file}`], env);
      try {
        git(branch.root, ['apply', '--cached', '--include=' + file, '--whitespace=nowarn', patchFile], env);
      } catch {
        continue;
      }
      const patched = git(branch.root, ['rev-parse', ':' + file], env).trim();
      if (patched === blob) continue;
      const read = guardsOf(file, git(branch.root, ['cat-file', 'blob', patched]));
      // A file the patch leaves unreadable says nothing about one guard.
      if (read.some(({ whole }) => whole)) continue;
      const after = counted(read);
      const changes = changedRanges(branch.root, source, blob, patched);
      const hit = guards.filter(({ spans = [] }) => spans.some((span) => changes.some((change) => touches(change, span))));
      for (const item of fresh) if (breaks(item.guard, hit, before, after)) item.patches.push(name);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** The lines the branch adds to a file, by number. */
function addedLines(branch, file) {
  const lines = new Set();
  const diff = git(branch.root, ['diff', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', branch.base, 'HEAD', '--', file]);
  for (const [, start, count = '1'] of diff.matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)) {
    for (let n = 0; n < Number(count); n += 1) lines.add(Number(start) + n);
  }
  return lines;
}

/** The lines the code of a guard is on. */
function linesOf(source, guard) {
  return (guard.spans ?? [[guard.at, guard.at]]).flatMap(([from, to]) => {
    const first = lineOf(source, from);
    return Array.from({ length: lineOf(source, Math.max(from, to - 1)) - first + 1 }, (_, n) => first + n);
  });
}

/** The reason of a "no mutation patch: <why>" comment the branch adds in the comment lines right above `line`. */
function exemptionAbove(lines, line, mark, added) {
  for (let n = line - 1; n >= 1 && lines[n - 1].trim().startsWith(mark); n -= 1) {
    const reason = /^(?:--|\/\/)\s*no mutation patch:(.*)$/.exec(lines[n - 1].trim())?.[1].trim();
    if (reason !== undefined && added.has(n)) return reason;
  }
  return undefined;
}

// A reason says why no patch can break the guard, in at least 10 letters or digits.
const enoughReason = (reason) => (reason.match(/[\p{L}\p{N}]/gu) ?? []).length >= 10;

const patchAdvice = (what) => `add ${folder}<name>.patch that breaks ${what}, with # test: and # expect-red: of the test that catches it`;
const advice = {
  function: ({ name }) => patchAdvice('one check in ' + name),
  company: ({ name }) => patchAdvice('this company check in ' + name),
  policy: ({ name }) => patchAdvice('one condition of policy ' + name),
  route: () => patchAdvice('this check (its condition or its throw)'),
};

/** The guards this branch adds without a patch of their own that breaks them, and those it exempts: { failures, exempt }. */
function checkGuards(branch) {
  const isGuardFile = (file) => migrationFile.test(file) || routeFile(file);
  const files = branch.changes.filter(({ file }) => isGuardFile(file));
  // What the changed files had at the base: a guard that is still there, or moved, is not new.
  const there = new Map();
  for (const { file } of files.filter(({ status }) => status === 'M' || status === 'D')) {
    for (const { key } of guardsOf(file, git(branch.root, ['cat-file', 'blob', `${branch.base}:${file}`]))) there.set(key, (there.get(key) ?? 0) + 1);
  }
  // In the order of the files and of their guards: a failure, or a new guard ({ guard, place, patches }).
  const report = [];
  const exempt = [];
  const read = [];
  // Files the branch changes before the ones it adds: what moved into a new file is what is new there.
  const changed = files.filter(({ status }) => status !== 'D').toSorted((a, b) => Number(a.status === 'A') - Number(b.status === 'A'));
  for (const { file } of changed) {
    const source = git(branch.root, ['cat-file', 'blob', 'HEAD:' + file]);
    const guards = guardsOf(file, source);
    const lines = source.split('\n');
    const added = addedLines(branch, file);
    // Of guards that read the same, the ones on lines the branch adds are the new ones.
    const isAdded = (guard) => linesOf(source, guard).some((line) => added.has(line));
    const kept = new Set();
    for (const guard of guards.toSorted((a, b) => Number(isAdded(a)) - Number(isAdded(b)))) {
      if ((there.get(guard.key) ?? 0) === 0) continue;
      there.set(guard.key, there.get(guard.key) - 1);
      kept.add(guard);
    }
    const fresh = [];
    for (const guard of guards.filter((one) => !kept.has(one))) {
      const line = lineOf(source, guard.at);
      const place = guard.whole ? file : `${file}:${String(line)}`;
      const mark = exemptionMark(file);
      const reason = guard.whole ? undefined : exemptionAbove(lines, line, mark, added);
      if (reason !== undefined && !enoughReason(reason)) {
        report.push(`exemption too short to say why: ${guard.label} (${place}) — write after "${mark} no mutation patch:" why no patch can break this guard, in at least 10 letters or digits`);
      } else if (reason !== undefined) {
        exempt.push(`${guard.label} (${place}): ${reason}`);
      } else if (guard.kind === 'unreadable') {
        report.push(`guard this cannot read: ${guard.label} (${place}) — ${guard.how}${guard.whole ? '' : `, or put "${mark} no mutation patch: <why>" on the line above it`}`);
      } else {
        fresh.push({ guard, place, patches: [] });
        report.push(fresh.at(-1));
      }
    }
    if (fresh.length) read.push({ file, source, guards, fresh });
  }
  const count = read.reduce((sum, { fresh }) => sum + fresh.length, 0);
  for (const { file, source, guards, fresh } of read) patchesBreaking(branch, file, source, guards, fresh, count);
  // One patch for one guard. A guard takes a patch that no other has yet, or one whose guard can take another instead;
  // so as many guards as can each have a patch of their own get one.
  const holder = new Map();
  const assign = (item, seen) => item.patches.some((name) => {
    if (seen.has(name)) return false;
    seen.add(name);
    const other = holder.get(name);
    if (other && !assign(other, seen)) return false;
    holder.set(name, item);
    return true;
  });
  const covered = new Set();
  for (const item of report) if (typeof item !== 'string' && assign(item, new Set())) covered.add(item);

  const failures = [];
  for (const item of report) {
    if (typeof item === 'string') failures.push(item);
    else if (!covered.has(item)) failures.push(`guard without a patch: ${item.guard.label} (${item.place}) — ${advice[item.guard.kind](item.guard)}`);
  }
  return { failures, exempt };
}

/**
 * What to run: the patches this branch adds or changes, or what its list names, and the guards it adds without a patch:
 * { items, problems: [{ name, why }], guards: { failures, exempt } } (checkGuards; a list is not checked for guards).
 */
export function plan(root, base, from = 'changes') {
  const branch = readBranch(root, base);
  const names = from === 'list' ? readList(branch)
    : branch.changes.filter(({ file, status }) => file.startsWith(folder) && status !== 'D').map(({ file }) => file);
  const items = [];
  const problems = [];
  for (const name of names) {
    try {
      items.push(name.startsWith(folder) ? checkPatch(branch, name) : checkListedTest(branch, name));
    } catch (error) {
      problems.push({ name, why: error.message });
    }
  }
  return { items, problems, guards: from === 'changes' ? checkGuards(branch) : { failures: [], exempt: [] } };
}

/**
 * Splits items into groups of one environment each, with about the same work: [{ group, env, seconds, items }]. The
 * patches of one test file stay together, because the file runs once without any patch in each group.
 */
export function split(items, { groups: limit, longest, enough, most } = sources.changes) {
  const sum = (list) => list.reduce((total, { seconds }) => total + seconds, 0);
  const files = [...Map.groupBy(items, ({ test }) => test).values()].flatMap((list) => {
    const [{ env, seconds }] = list;
    const size = Math.max(1, Math.floor(longest / seconds) - 1);
    return Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size))
      // A listed test file is the run without a patch.
      .map((part) => ({ env, seconds: (part.filter(({ name, test }) => name !== test).length + 1) * seconds, items: part }));
  }).toSorted((a, b) => b.seconds - a.seconds || a.items[0].name.localeCompare(b.items[0].name));
  const shares = [...Map.groupBy(files, ({ env }) => env)].map(([env, list]) => ({ env, list, parts: 1 }));
  const load = ({ list, parts }) => sum(list) / parts;
  for (let left = limit - shares.length; left > 0; left -= 1) {
    const [busiest] = shares.filter(({ list, parts }) => parts < list.length).toSorted((a, b) => load(b) - load(a));
    if (!busiest || load(busiest) <= enough) break;
    busiest.parts += 1;
  }
  const groups = shares.flatMap(({ env, list, parts }) => {
    const share = Array.from({ length: parts }, () => ({ env, seconds: 0, items: [] }));
    for (const file of list) {
      const lightest = share.reduce((a, b) => (b.seconds < a.seconds ? b : a));
      lightest.seconds += file.seconds;
      lightest.items.push(...file.items);
    }
    return share;
  }).map((group, i) => ({ group: i + 1, ...group }));
  const slowest = Math.max(0, ...groups.map(({ seconds }) => seconds));
  if (slowest > most) throw new Error(`this is too much for one time: a group would take about ${String(Math.ceil(slowest / 60))} min, and the limit is ${String(most / 60)}`);
  return groups;
}

// --- Reading a run's structured results: [{ title, path, state, detail }] for the tests of one file -----------------
// state: passed, failed (the test itself failed), timeout, or another word that is neither.

function readVitest(report, root, test) {
  const { testResults } = JSON.parse(report);
  return testResults.filter(({ name }) => path.relative(root, name) === test).flatMap(({ assertionResults }) => assertionResults)
    .map(({ title, ancestorTitles, status, failureMessages }) => ({
      title, path: [...ancestorTitles.filter(Boolean), title].join(' > '),
      state: failureMessages.some((message) => /^(?:\w*Error: )?(?:Test|Hook) timed out in \d+ ?ms/.test(message)) ? 'timeout' : status,
      detail: failureMessages[0],
    }));
}

function readNode(report) {
  return report.split('\n').filter(Boolean).map((line) => JSON.parse(line)).map(({ title, passed, skipped, failure, detail }) => ({
    title, path: title, detail,
    state: skipped ? 'skipped' : passed ? 'passed' : { testCodeFailure: 'failed', testTimeoutFailure: 'timeout' }[failure] ?? failure,
  }));
}

function readPlaywright(report, root, test) {
  const found = [];
  const walk = (suite, above) => {
    for (const spec of suite.specs ?? []) {
      for (const { projectName, results } of spec.tests) {
        const last = results.at(-1);
        const state = { timedOut: 'timeout' }[last?.status] ?? last?.status ?? 'skipped';
        found.push({ file: spec.file, project: projectName, title: spec.title, path: [...above, spec.title].join(' > '), state, detail: last?.error?.message });
      }
    }
    for (const inner of suite.suites ?? []) walk(inner, [...above, inner.title]);
  };
  for (const suite of JSON.parse(report).suites) walk(suite, []);
  const setup = found.filter(({ file }) => file === 'join.setup.ts');
  if (!setup.length || setup.some(({ state }) => state !== 'passed')) throw new Error('the sign-ins before the spec did not pass');
  return found.filter(({ file }) => file === path.basename(test));
}

/** The lines of the Swift tests, and of the Rust ones with windows: "✓ name" passed, "✖ name" failed. Other lines, and the count at the end, are not results. */
export function readSwift(report) {
  return report.split('\n').flatMap((line) => {
    const result = /^([✓✖]) (\S|\S.*\S)$/u.exec(line);
    return result && !/^✖ \d+ check\(s\) failed$/.test(line) ? [{ title: result[2], path: result[2], state: result[1] === '✓' ? 'passed' : 'failed', detail: '' }] : [];
  });
}

/** The reporter for `node --test`: one JSON line for each finished test. */
export default async function* reporter(source) {
  for await (const { type, data } of source) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const error = data.details?.error;
    yield JSON.stringify({
      title: data.name, passed: type === 'test:pass', skipped: data.skip !== undefined || data.todo !== undefined,
      failure: error?.failureType, detail: String(error?.cause?.message ?? error?.message ?? ''),
    }) + '\n';
  }
}

/** The one test a name stands for, in the results of the run without the patch. */
export function findTest(tests, name) {
  const exact = tests.filter(({ title, path: full }) => title === name || full === name);
  const found = exact.length ? exact : tests.filter(({ title }) => title.includes(name));
  if (found.length > 1) throw new Error(`${quote(name)} fits ${String(found.length)} tests: write the full path or more of the title`);
  if (!found.length) throw new Error(`no test named ${quote(name)} ran without the patch`);
  if (found[0].state !== 'passed') throw new Error(`${quote(name)} must pass without the patch, but it is ${found[0].state}`);
  return found[0];
}

/** Returns the named test's result with the patch when that test itself failed; anything else throws. */
export function mustFail(tests, { title, path: full }) {
  const [now] = tests.filter((test) => test.path === full);
  if (!now) throw new Error(`${quote(title)} did not run with the patch (a file that does not load proves nothing)`);
  if (now.state === 'passed') throw new Error(`${quote(title)} still passes with the patch: it does not guard this code`);
  if (now.state !== 'failed') throw new Error(`${quote(title)} did not fail by itself with the patch, it is ${now.state}`);
  return now;
}

// --- Running --------------------------------------------------------------------------------------------------------

// Logs are public: one short line, without control characters or anything the CI log reads as a command.
function safe(text, length = 300) {
  return stripVTControlCharacters(String(text)).replace(/\p{Cc}+/gu, ' ').replaceAll('##[', '# [').slice(0, length).trim();
}
const quote = (text) => JSON.stringify(safe(text, 160));
const firstLines = (text, count = 3) => String(text ?? '').split('\n').filter((line) => line.trim()).slice(0, count).map((line) => '    | ' + safe(line));
const lastLines = (text, count = 15) => text.split('\n').filter((line) => line.trim()).slice(-count).map((line) => '    | ' + safe(line));

/**
 * Runs node (or the `file` a kind names) with an argument list and no shell, in its own process group so that a time
 * limit stops everything it started.
 */
function runNode({ cwd, file = process.execPath, args, env }, baseEnv, timeout) {
  // Tests get no CI files to write to, and no way to change what the next step sees.
  const clean = Object.fromEntries(Object.entries(baseEnv).filter(([key]) => !/^(?:GITHUB|ACTIONS|RUNNER)_/.test(key)));
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...clean, NO_COLOR: '1', ...env } });
    let output = '';
    let late = false;
    const stop = (signal) => { try { process.kill(-child.pid, signal); } catch { /* already gone */ } };
    // SIGTERM first: run-parallel.ts stops the groups it started itself.
    const timers = [setTimeout(() => { late = true; stop('SIGTERM'); }, timeout), setTimeout(() => { stop('SIGKILL'); }, timeout + 5000)];
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output = (output + chunk).slice(-200_000); });
    child.on('error', reject);
    child.on('close', (code) => {
      timers.forEach(clearTimeout);
      stop('SIGKILL');
      resolve({ code, output, late });
    });
  });
}

/**
 * Runs `use` on a new database, made with the checkout's own migrations (a patch may change one). The roles are new too:
 * they belong to the whole server, so what a patched migration does to one would stay for the next patch. Migrating takes
 * about a second, so there is no ready-made copy to keep in step with the patches. OpenFGA needs nothing here: the tests
 * make stores of their own in every run.
 */
async function withDatabase(root, env, use) {
  const name = 'mutation_run';
  // It is dropped before and after, so it must not be a database anyone keeps something in.
  if (![env.DATABASE_URL, env.DATABASE_MIGRATION_URL].every((url) => URL.parse(url ?? '')?.pathname === '/' + name)) throw new Error(`the database settings must name ${name}`);
  const { default: pg } = await import(pathToFileURL(createRequire(path.join(root, 'apps/api/package.json')).resolve('pg')).href);
  const admin = new pg.Client({ connectionString: Object.assign(new URL(env.DATABASE_MIGRATION_URL), { pathname: '/postgres' }).href });
  const names = async (query) => (await admin.query(query)).rows.map((row) => row.name);
  await admin.connect();
  try {
    // With the copies a stopped run-parallel.ts may have left.
    for (const old of await names(`SELECT quote_ident(datname) AS name FROM pg_database WHERE starts_with(datname, '${name}')`)) await admin.query(`DROP DATABASE ${old} WITH (FORCE)`);
    const roles = await names("SELECT quote_ident(rolname) AS name FROM pg_roles WHERE starts_with(rolname, 'brain_ripple_')");
    if (roles.length) await admin.query(`DROP ROLE ${roles.join(', ')}`);
    await admin.query(readFileSync(path.join(root, 'scripts/postgres/init.sql'), 'utf8'));
    await admin.query(`CREATE DATABASE ${name}`);
    for (const step of ['migrate', 'seed']) {
      const { code, output } = await runNode({ cwd: path.join(root, 'apps/api'), args: ['--experimental-strip-types', 'src/db-cli.ts', step] }, env, 2 * minute);
      if (code !== 0) throw Object.assign(new Error(`the database could not be prepared (${step})`), { lines: lastLines(output) });
    }
    const result = await use();
    // Also shows that the database was still there at the end of the run.
    await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    return result;
  } finally {
    await admin.end();
  }
}

/** Runs one test file: { code, output, tests }. Throws when the run did not finish or left no results. */
async function runTests(root, test, { env, timeout, database }) {
  const kind = kindOf(test);
  const temp = mkdtempSync(path.join(tmpdir(), 'mutation-run-'));
  try {
    const report = path.join(temp, 'report');
    const command = kind.command(root, test, report);
    const start = () => runNode(command, env, timeout ?? kind.timeout);
    const { code, output, late } = await (kind.database ? database(root, env, start) : start());
    const fail = (why) => Object.assign(new Error(why), { lines: lastLines(output) });
    if (late) throw fail('the run took too long and was stopped');
    if (code === null) throw fail('the run was stopped before it finished');
    if (!existsSync(report)) throw fail('the run left no results');
    try {
      return { code, output, tests: kind.read(readFileSync(report, 'utf8'), root, test) };
    } catch (error) {
      throw fail('the results cannot be used: ' + error.message);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** A patch that breaks the syntax makes tests fail without showing anything about the guard. */
async function checkSyntax(root, files) {
  const scripts = files.filter((name) => /\.[cm]?[jt]sx?$/.test(name));
  // Not loaded for the Swift and Rust patches: the macOS job installs no packages.
  if (!scripts.length) return;
  const { default: ts } = await import('typescript');
  for (const file of scripts) {
    const { diagnostics } = ts.transpileModule(readFileSync(path.join(root, file), 'utf8'), {
      fileName: file, reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, allowJs: true, jsx: ts.JsxEmit.Preserve },
    });
    if (diagnostics.length) throw new Error(`${file} does not compile with the patch: ${ts.flattenDiagnosticMessageText(diagnostics[0].messageText, ' ')}`);
  }
}

const dirty = (root) => git(root, ['status', '--porcelain', '-z', '--untracked-files=all']).split('\0').filter(Boolean);

/** The tests of a file without any patch, all passed. Throws when one did not. */
async function runClean(root, test, options) {
  const { code, output, tests } = await runTests(root, test, options);
  if (code === 0) return tests;
  const failed = tests.filter(({ state }) => state !== 'passed' && state !== 'skipped').slice(0, 5);
  throw Object.assign(new Error(`${test} must pass without the patch`), {
    lines: failed.length ? failed.flatMap(({ title, detail }) => ['    ' + quote(title), ...firstLines(detail)]) : lastLines(output),
  });
}

/**
 * Runs checked items one after another and returns how many are right: a patch that turned exactly the named tests red,
 * a listed test file that passed.
 */
export async function runItems(root, items, { env = process.env, timeout, log = console.log, database = withDatabase } = {}) {
  const options = { env, timeout, database };
  const clean = new Map();
  let done = 0;
  for (const { name, test, expect, files } of items) {
    if (dirty(root).length) throw new Error('the checkout is not clean, nothing more can be checked in it: ' + dirty(root).slice(0, 5).map(quote).join(', '));
    let started = Date.now();
    const took = () => `(${String(Math.round((Date.now() - started) / 1000))} s)`;
    try {
      // Once for each test file, whether it passes or not.
      if (!clean.has(test)) {
        clean.set(test, await runClean(root, test, options).then((tests) => ({ tests }), (error) => ({ error })));
        log(`${test} without a patch ${took()}`);
        started = Date.now();
      }
      const { tests: passed, error: broken } = clean.get(test);
      if (broken) throw broken;
      if (name === test) {
        if (!passed.some(({ state }) => state === 'passed')) throw new Error('none of its tests ran');
        done += 1;
        log(`ok   ${name}`);
        continue;
      }
      const named = expect.map((wanted) => findTest(passed, wanted));
      git(root, ['apply', '--whitespace=nowarn', name]);
      let failures;
      try {
        await checkSyntax(root, files);
        const { tests } = await runTests(root, test, options);
        failures = named.map((wanted) => mustFail(tests, wanted));
      } finally {
        git(root, ['restore', '--source=HEAD', '--worktree', '--', ...files]);
      }
      done += 1;
      log(`ok   ${name} ${took()}`);
      for (const { title, detail } of failures) log([`  red: ${quote(title)}`, ...firstLines(detail)].join('\n'));
    } catch (error) {
      log([`FAIL ${name} ${took()}: ${safe(error.message, 600)}`, ...(error.lines ?? [])].join('\n'));
    }
  }
  if (dirty(root).length) throw new Error('the last run left files behind: ' + dirty(root).slice(0, 5).map(quote).join(', '));
  return done;
}

/**
 * The result of the whole workflow: { ok, message }. Every planned item must have run and be right. `run` and `macos`
 * are the results of the Ubuntu and the macOS job: each one succeeded, or was skipped because it had no group.
 */
export function summarize({ plan: planned, run, macos, count, done }) {
  if (planned !== 'success') return { ok: false, message: `nothing was checked (plan: ${planned || 'missing'})` };
  if (!/^\d+$/.test(count)) return { ok: false, message: 'the plan did not say how many checks there are' };
  const jobs = `run: ${run || 'missing'}, macos: ${macos || 'missing'}`;
  if (count === '0') return run === 'skipped' && macos === 'skipped' ? { ok: true, message: 'no patches' } : { ok: false, message: `no patches, but ${jobs}` };
  const right = done.split(/, */).reduce((sum, part) => sum + (/^\d+$/.test(part) ? Number(part) : 0), 0);
  const message = `${String(right)} of ${count} checks passed (${jobs})`;
  const ran = [run, macos].filter((result) => result !== 'skipped');
  return { ok: ran.length > 0 && ran.every((result) => result === 'success') && right === Number(count), message };
}

async function main([command, ...rest]) {
  const option = (name) => rest[rest.indexOf('--' + name) + 1 || rest.length];
  const output = (name, value) => { if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`); };
  if (command === 'summary') {
    const { PLAN: planned = '', RUN: run = '', MACOS: macos = '', COUNT: count = '', DONE: done = '' } = process.env;
    const { ok, message } = summarize({ plan: planned, run, macos, count, done });
    console.log(message);
    return ok ? 0 : 1;
  }
  const base = option('base');
  const from = option('from');
  if (!['plan', 'run'].includes(command) || !base || !Object.hasOwn(sources, from ?? '')) {
    throw new Error('usage: mutation-check.mjs plan --base <commit> --from <changes or list> | run --base <commit> --from <changes or list> --group <n> | summary');
  }
  const root = git(process.cwd(), ['rev-parse', '--show-toplevel']).trim();
  const { items, problems, guards } = plan(root, base, from);
  for (const line of guards.exempt) console.log('EXEMPT ' + safe(line, 600));
  // In CI the exemptions also go to the job's summary, where they are seen without opening the log. As an indented code
  // block, so that a reason shows as plain text and never as Markdown.
  if (command === 'plan' && process.env.GITHUB_STEP_SUMMARY && guards.exempt.length) {
    const lines = guards.exempt.map((line) => '    ' + safe(line, 600) + '\n').join('');
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Guards exempted from a mutation patch\n\n${lines}\n`);
  }
  for (const { name, why } of problems) console.log(`FAIL ${quote(name)}: ${safe(why, 600)}`);
  for (const line of guards.failures) console.log('FAIL ' + safe(line, 600));
  if (problems.length || guards.failures.length) return 1;
  const groups = split(items, sources[from]);
  if (command === 'plan') {
    for (const { group, env, seconds, items: list } of groups) {
      console.log(`group ${String(group)} (${env}): ${String(list.length)} checks, about ${String(Math.ceil(seconds / 60))} min`);
      for (const { name, test } of list) console.log(name === test ? `  ${test}` : `  ${name} -> ${test}`);
    }
    console.log(items.length ? `${String(items.length)} checks` : 'no patches');
    output('count', String(items.length));
    // Two matrices: a job runs on one kind of machine.
    const matrix = (mac) => JSON.stringify(groups.filter(({ env }) => onMacos.has(env) === mac).map(({ group, env }) => ({ group, env })));
    output('groups', matrix(false));
    output('macos', matrix(true));
    // For the runs: the branch that --base names may move on before they start.
    output('base', git(root, ['merge-base', '--end-of-options', base, 'HEAD']).trim());
    return 0;
  }
  const mine = groups.find(({ group }) => String(group) === option('group'));
  if (!mine) throw new Error('there is no such group');
  const done = await runItems(root, mine.items);
  console.log(`${String(done)} of ${String(mine.items.length)} checks passed`);
  output('done_' + String(mine.group), String(done));
  return done === mine.items.length ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.log('FAIL ' + safe(error.message, 600));
    process.exitCode = 1;
  }
}
