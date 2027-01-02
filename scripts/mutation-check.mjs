// Checks that a test really guards the code it names. A patch in test/mutations/ removes one guard; the test it names
// must pass without the patch and fail with it. .github/workflows/mutations.yml runs this for the patches a pull
// request adds or changes. It patches the checkout it runs in, so it only starts on a clean one.
//
// A check/ branch (.github/workflows/listed-checks.yml) runs what its test/check-list.txt names instead: one patch or
// test file on each line, and nothing else. A listed patch follows the same rules; a listed test file only has to pass.
//
// The nightly run (.github/workflows/nightly.yml) checks every patch on main, one part of them at a time (--part 2/9). A
// patch's part comes from its own name alone, so it stays in the same part while main moves on during the night. A
// patch that no longer applies, or breaks another rule, is counted as failed and the other patches still run.
//
// A patch is the output of `git diff`, with a header of exactly these two kinds of lines on top:
//
//   # test: <one test file, from the repository root>
//   # expect-red: <the name of a test that must fail>     (one line per test, at least one)
//
// A name is a test's title, its full path ('suite > title'), or a part of the title that fits one test only. The plan
// already refuses a name that no test the file declares can have (checkNames). A patch may only change files that the
// branch changes, unless main already has the same patch and the branch changes only its expect-red lines, for example
// the name of a test that was renamed. The plan prints a header-only line with the patch name below such a patch.
// One more exception: a later migration may replace the function a patch of main changes. The branch may then point that
// patch at the later migration, when the header and every line it takes out or puts in stay the same (movedWith).
// And a branch may rewrite all below the header of a patch of main, when that patch still applies on main, the header and
// the files it changes stay the same, and the branch leaves its test file alone (changesSameFiles). The plan names both
// kinds below the patch, and it always runs.
// The header holds no command: the runner builds it from where the test file is, and never goes through a shell.
//
//   node scripts/mutation-check.mjs plan --base <commit> --from <changes or list>                check it all, split it into groups
//   node scripts/mutation-check.mjs run --base <commit> --from <changes or list> --group <n>     run one group
//   node scripts/mutation-check.mjs plan --base HEAD --from all --part <n>/<parts>              the same for one part of every patch
//   node scripts/mutation-check.mjs summary    the one result, from the PLAN, RUN, COUNT and DONE variables
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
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
  all: { groups: 10, longest: 40 * 60, enough: 0, most: 60 * 60 },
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

function git(root, args, env = {}, encoding = 'utf8') {
  return execFileSync('git', ['--literal-pathspecs', '-c', 'core.quotePath=true', ...args],
    { cwd: root, encoding, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
}

/** `git diff --raw -z --no-renames` as [{ file, status, before, after, blob }], the modes before and after, and the blob after. */
function rawDiff(root, args, env) {
  const fields = git(root, [...args, '--raw', '-z', '--no-renames', '--no-abbrev'], env).split('\0');
  const entries = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [before, after, , blob, status] = fields[i].slice(1).split(' ');
    entries.push({ file: fields[i + 1], status, before, after, blob });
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
  return { root, from, modes, changes, changed: new Set(changes.filter(({ status }) => status !== 'D').map(({ file }) => file)) };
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
 * punctuation marks. `inside` a template's ${...} it stops after the "}" that ends it, and returns where: { list, end }.
 * Throws at a string, template, comment or regular expression that does not end.
 */
function scan(source, start, inside) {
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
      list.push({ type: 'text', parts: [unescapeText(source.slice(i + 1, j))] });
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
          j = scan(source, j + 2, true).end - 1;
          from = j + 1;
        }
      }
      parts.push(unescapeText(source.slice(from, j)));
      list.push({ type: 'text', parts });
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
      list.push({ type: 'regex' });
      i = j;
    } else if (nameCharacter.test(c)) {
      let j = i + 1;
      while (j < source.length && nameCharacter.test(source[j])) j += 1;
      list.push({ type: 'word', value: source.slice(i, j) });
      i = j;
    } else {
      if (inside && c === '}' && depth === 0) return { list, end: i + 1 };
      if (inside && c === '{') depth += 1;
      if (inside && c === '}') depth -= 1;
      list.push({ type: 'punct', value: c });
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

/** The files git really changes when it applies the patch, tried on a copy of the index. `commit`: the patch and the files as they are there. */
function filesChangedBy(branch, name, commit = 'HEAD') {
  const temp = mkdtempSync(path.join(tmpdir(), 'mutation-index-'));
  try {
    const env = { GIT_INDEX_FILE: path.join(temp, 'index') };
    let patch = name;
    if (commit !== 'HEAD') {
      patch = path.join(temp, 'patch');
      writeFileSync(patch, readBytes(branch, `${commit}:${name}`), 'latin1');
    }
    git(branch.root, ['read-tree', commit], env);
    try {
      git(branch.root, ['apply', '--cached', '--whitespace=nowarn', patch], env);
    } catch (error) {
      throw new Error('it does not apply: ' + quote(String(error.stderr).trim().split('\n')[0]), { cause: error });
    }
    return rawDiff(branch.root, ['diff-index', '--cached', commit], env);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** The environment a test file needs, and about how many seconds one run of it takes. */
function cost(root, test) {
  const { env, seconds } = kindOf(test);
  return { env, seconds: seconds(statSync(path.join(root, test)).size / 1024) };
}

/**
 * A patch as the commit the branch starts from has it, or undefined. That commit is the merge base with --base: main
 * for the check of a pull request, origin/main for a check/ branch.
 */
function patchAtStart(branch, name) {
  try {
    return parseHeader(git(branch.root, ['cat-file', 'blob', `${branch.from}:${name}`]));
  } catch {
    return undefined;
  }
}

/** Whether the patch of main with this name changes exactly the files that `entries` lists. No, when it does not apply there. */
function changesSameFiles(branch, name, entries) {
  const names = (list) => JSON.stringify(list.map(({ file }) => file));
  try {
    return names(filesChangedBy(branch, name, branch.from)) === names(entries);
  } catch {
    return false;
  }
}

/** Throws when the "# test:" and "# expect-red:" lines of a patch are not, byte for byte, those it has on main. */
function checkSameHeader(branch, name) {
  const [old, now] = [branch.from, 'HEAD'].map((commit) => readBytes(branch, `${commit}:${name}`));
  const top = (text) => text.slice(0, text.search(/^diff --git /m));
  if (top(old) !== top(now)) throw new Error('its "# test:" and "# expect-red:" lines must stay the same');
}

// --- A patch that follows a function to a later migration ------------------------------------------------------------
// A later migration can hold a new version of a function (CREATE OR REPLACE). A patch belongs in the last version, also
// when the branch leaves that file alone. movedWith lets it move there when all of this holds, and refuses everything
// it cannot read:
//
//   - the header is the same, byte for byte, so the patch still names the same tests;
//   - the lines it takes out and puts in are the same, byte for byte and in the same order;
//   - both versions of the patch change one place (hunk) in one file that is directly in apps/api/migrations/;
//   - both places are inside the body of the same function, found by reading the SQL, never from the text after "@@";
//   - that is the last version of the function, in the order the migrations run, and nothing drops or alters it later.
//
// Texts are read as latin1 here, one character for each byte, so that no two different bytes look the same.

const migration = /^apps\/api\/migrations\/[^/]+\.sql$/;
const readBytes = (branch, object) => git(branch.root, ['cat-file', 'blob', object], {}, 'latin1');

/** A patch of one hunk: { file, at, header, changes, before, after, runs }. `runs` are the lines it takes out, and where. */
function readHunk(text) {
  const start = text.search(/^diff --git /m);
  const [, file, at, count = '1', to, size = '1', body] = /^diff --git a\/(\S+) b\/\1\n(?:index .*\n)?--- a\/\1\n\+\+\+ b\/\1\n@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@.*\n([^]*)\n$/.exec(text.slice(start)) ?? [];
  const lines = body?.split('\n') ?? [];
  const side = (other) => lines.filter((line) => line[0] !== other).map((line) => line.slice(1));
  const [before, after] = [side('+'), side('-')];
  // The counts tell git where the hunk ends. It skips text after that, so there must be none.
  const whole = lines.every((line) => /^[ +-]/.test(line)) && before.length === Number(count) && after.length === Number(size);
  if (!migration.test(file) || !whole) throw new Error('the old and the new patch must each change one place (hunk) in one file of apps/api/migrations/');
  const runs = [];
  let line = Number(at);
  for (const [i, one] of lines.entries()) {
    if (one[0] !== ' ' && !/^[+-]/.test(lines[i - 1] ?? '')) runs.push({ line, gone: [] });
    if (one[0] === '-') runs.at(-1).gone.push(one.slice(1));
    if (one[0] !== '+') line += 1;
  }
  return { file, at: at === to ? Number(at) : NaN, header: text.slice(0, start), changes: lines.filter((line) => line[0] !== ' ').join('\n'), before, after, runs };
}

// One token of SQL. A block comment and a $$ text are only recognised by how they start; readSql finds their end.
const sqlToken = new RegExp([
  /(?<space>[ \t\r\n\f\v]+|--[^\r\n]*)/, /(?<comment>\/\*)/, /(?<quoted>"[^"]*(?:""[^"]*)*"(?!"))/,
  /(?<text>'[^']*(?:''[^']*)*'(?!')|[eE]'[^'\\]*(?:(?:\\[^]|'')[^'\\]*)*'(?![ \t\r\n\f\v]*'))/,
  /(?<unknown>['"]|[eE]'|[uU]&['"])/, /(?<word>[A-Za-z_\x80-\xff][\w$\x80-\xff]*)/,
  /(?<body>\$(?:[A-Za-z_\x80-\xff][\w\x80-\xff]*)?\$)/, /(?<other>\d[\w.]*|[^])/,
].map(({ source }) => source).join('|'), 'y');

/** The statements of an SQL file, each a list of tokens { type, value, from, to }. A word is in lower case, as PostgreSQL reads it. */
function readSql(source, file) {
  const statements = [[]];
  const fail = (at) => { throw new Error(`cannot read the SQL in ${quote(file)} at line ${String(source.slice(0, at).split('\n').length)}`); };
  for (let i = 0; i < source.length;) {
    sqlToken.lastIndex = i;
    const { 0: found, groups } = sqlToken.exec(source);
    const type = Object.keys(groups).find((name) => groups[name] !== undefined);
    const at = i;
    i += found.length;
    if (type === 'unknown') fail(at);
    if (type === 'comment') {
      // Comments may hold comments.
      for (let depth = 1; depth; i += 2) {
        while (i < source.length && !['/*', '*/'].includes(source.slice(i, i + 2))) i += 1;
        if (i >= source.length) fail(at);
        depth += source[i] === '/' ? 1 : -1;
      }
    } else if (type === 'body') {
      const end = source.indexOf(found, i);
      if (end < 0) fail(at);
      statements.at(-1).push({ type, value: source.slice(i, end), from: i, to: end });
      i = end + found.length;
    } else if (found === ';') {
      statements.push([]);
    } else if (type !== 'space') {
      const value = type === 'word' ? found.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : type === 'quoted' ? found.slice(1, -1).replaceAll('""', '"') : found;
      statements.at(-1).push({ type, value, from: at, to: i });
    }
  }
  return statements.filter((tokens) => tokens.length);
}

/** The function a statement makes, or undefined: { name, plain, replaces, args, from, to }, the last two being where its $$ body is. */
function functionOf(tokens) {
  const words = tokens.map(({ type, value }) => (type === 'word' ? value : undefined));
  const kind = words[1] === 'or' ? 3 : 1;
  if (words[0] !== 'create' || !['function', 'procedure', 'aggregate'].includes(words[kind])) return undefined;
  const is = (n, mark) => tokens[n]?.type === 'other' && tokens[n].value === mark;
  let named = kind + 1;
  while (is(named + 1, '.')) named += 2;
  let close = named + 1;
  for (let depth = 0; close < tokens.length; close += 1) {
    depth += is(close, '(') ? 1 : is(close, ')') ? -1 : 0;
    if (!depth) break;
  }
  const bodies = tokens.filter(({ type }, n) => type === 'body' && n > close && words[n - 1] === 'as');
  const { from, to } = (bodies.length === 1 && bodies[0]) || {};
  return {
    name: tokens[named]?.value, plain: words[kind] === 'function' && named === kind + 1 && words[named] !== undefined, replaces: kind === 3,
    args: JSON.stringify(tokens.slice(named + 1, close + 1).map(({ value }) => value)), from, to,
  };
}

/** The function a hunk changes in `source`. All that it takes out must be inside the body, and there only once. */
function functionAt(source, { file, at, before, runs }) {
  const lines = source.split('\n');
  const same = (all, n, some) => some.every((line, i) => line === all[n + i]);
  if (!same(lines, at - 1, before)) throw new Error(`its lines are not in ${quote(file)} at the line it gives`);
  const offset = (line) => lines.slice(0, line - 1).reduce((sum, { length }) => sum + length + 1, 0);
  const places = runs.map(({ line, gone }) => [offset(line), offset(line + gone.length)]);
  const found = readSql(source, file).map(functionOf).find((one) => one && places.every(([from, to]) => one.from <= from && to <= one.to));
  if (!found?.replaces || !found.plain) throw new Error(`it must change the body of one CREATE OR REPLACE FUNCTION in ${quote(file)}`);
  const body = source.slice(found.from, found.to).split('\n');
  const once = ({ gone }) => gone.length && body.filter((_, n) => same(body, n, gone)).length === 1;
  if (!runs.every(once)) throw new Error(`the lines it takes out must be in ${found.name} in ${quote(file)} exactly once`);
  return found;
}

// What the statements of a migration may start with. Others can undo or redirect one above them: ROLLBACK, SET search_path.
const sqlStarts = new Set(['alter', 'comment', 'create', 'delete', 'do', 'drop', 'grant', 'insert', 'lock', 'revoke', 'select', 'update', 'with']);
const rowSecurity = /^set local row_security = (?:on|off)$/;
// A text or body with SQL of its own that makes or changes functions, and the names that lead to the text of a function.
const functionText = /\bpg_(?:proc|get_functiondef)\b/i;
const hiddenChange = new RegExp(String.raw`\b(?:create|alter|drop)\b[^;]*\b(?:function|procedure|routine|aggregate|schema)\b|\bsearch_path\b|${functionText.source}`, 'i');

/** The last version of a function in the migrations: { file, from }. Throws when it may not be the version that runs. */
function lastVersion(branch, name) {
  let last;
  let changed;
  // The order of apps/api/src/db-cli.ts, which runs them.
  for (const file of [...branch.modes.keys()].filter((one) => migration.test(one)).sort()) {
    if (!regular(branch.modes.get(file))) throw new Error(`${quote(file)} is not a regular file`);
    for (const tokens of readSql(readBytes(branch, 'HEAD:' + file), file)) {
      const [first, second] = tokens.map(({ value }) => value);
      const starts = sqlStarts.has(first) || rowSecurity.test(tokens.map(({ value }) => value).join(' '));
      const other = ['alter', 'drop'].includes(first) && ['schema', 'owned'].includes(second);
      const hidden = tokens.some(({ type, value }) => (['text', 'body'].includes(type) ? hiddenChange : functionText).test(value));
      if (!starts || other || hidden) throw new Error(`${quote(file)} has a statement this cannot judge: ${quote(tokens.slice(0, 4).map(({ value }) => value).join(' '))}`);
      const has = (word) => tokens.some(({ type, value }) => ['word', 'quoted'].includes(type) && value === word);
      const made = functionOf(tokens);
      if (made?.name === name) {
        if (!made.plain || (last && last.args !== made.args)) throw new Error(`${quote(file)} has another kind of ${name}, or one with other arguments`);
        last = { file, ...made };
        changed = undefined;
      } else if (['alter', 'drop'].includes(first) && (has(name) || (first === 'drop' && has('cascade')))) {
        if (has('rename')) throw new Error(`${quote(file)} renames ${name}, or another function to it`);
        changed = file;
      }
    }
  }
  if (changed) throw new Error(`${quote(changed)} alters or drops ${name} after its last version`);
  return last;
}

/** The name of the function that a patch of main follows to its last version. Throws the first condition that does not hold. */
function movedWith(branch, name, [{ blob }]) {
  const old = readHunk(readBytes(branch, `${branch.from}:${name}`));
  const now = readHunk(readBytes(branch, 'HEAD:' + name));
  if (old.header !== now.header) throw new Error('its "# test:" and "# expect-red:" lines must stay the same');
  if (old.changes !== now.changes) throw new Error('the lines it takes out and puts in must stay the same');
  const source = readBytes(branch, 'HEAD:' + now.file);
  const was = functionAt(readBytes(branch, `${branch.from}:${old.file}`), old);
  const is = functionAt(source, now);
  if (was.name !== is.name) throw new Error(`it changed ${was.name}, and now changes ${is.name}`);
  // git may put a hunk at another place than the line it gives, for example at the end of the file.
  const lines = source.split('\n');
  lines.splice(now.at - 1, now.before.length, ...now.after);
  if (readBytes(branch, blob) !== lines.join('\n')) throw new Error('git applies it at another place than the line it gives');
  const last = lastVersion(branch, is.name);
  if (last.file !== now.file || last.from !== is.from) throw new Error(`the last version of ${is.name} is in ${quote(last.file)}`);
  return is.name;
}

/**
 * One patch, checked: { name, test, expect, files, env, seconds }, and for one that changes files this branch leaves
 * alone also why it may: kept: true when only its header changed, rewritten: true when only its lines changed, or moved:
 * the function it follows to a later migration (movedWith). Throws the first reason to refuse it.
 */
export function checkPatch(branch, name, { anyFile = false } = {}) {
  if (!patchName.test(name)) throw new Error(`only lower-case *.patch files go directly in ${folder}`);
  if (branch.modes.get(name) !== '100644') throw new Error('it is not a regular file');
  const { test, expect, body } = parseHeader(git(branch.root, ['cat-file', 'blob', 'HEAD:' + name]));
  checkTestFile(branch, test);
  checkNames(branch, test, expect);
  checkSections(body);
  const entries = filesChangedBy(branch, name);
  if (!entries.length) throw new Error('it changes nothing');
  // A patch the branch changes, but not in its test file or its changes, so that only its expect-red lines differ,
  // already stood on main with these changes, so it may keep them. A patch the branch leaves alone gets no such leave.
  const start = branch.changed.has(name) ? patchAtStart(branch, name) : undefined;
  const known = anyFile || (start?.test === test && start.body === body);
  const kept = !anyFile && known && entries.some(({ file }) => !branch.changed.has(file));
  let moved;
  let rewritten = false;
  // test.sh writes the report a Swift test is judged by, so a patch for one may change Swift sources only. One for a Rust
  // test may change Rust sources only.
  const only = !onMacos.has(kindOf(test)?.env) ? undefined : test.endsWith('.rs') ? { kind: 'Rust', end: '.rs' } : { kind: 'Swift', end: '.swift' };
  for (const { file, status, before, after } of entries) {
    if (status !== 'M' || before !== after || !regular(after)) throw new Error(`it may only change lines of existing files; ${quote(file)} is added, deleted or of another type`);
    if (!product.test(file) || notProduct.test(file)) throw new Error(`it may only change product code, not ${quote(file)}`);
    if (only && !file.endsWith(only.end)) throw new Error(`a patch for a ${only.kind} test may only change ${only.kind} files, not ${quote(file)}`);
    if (known || branch.changed.has(file)) continue;
    const refused = `it may only change files this branch changes, not ${quote(file)}`;
    if (!start) throw new Error(refused);
    const same = changesSameFiles(branch, name, entries);
    try {
      if (branch.changed.has(test)) throw new Error('this branch also changes its test file');
      if (same) checkSameHeader(branch, name);
      else moved = movedWith(branch, name, entries);
      rewritten = same;
    } catch (error) {
      const why = same ? 'It may not have other lines than on main either'
        : 'On main it changes other files, or does not apply. It does not follow a function to its last version either';
      throw new Error(`${refused}. ${why}: ${error.message}`, { cause: error });
    }
  }
  return { name, test, expect, files: entries.map(({ file }) => file), ...cost(branch.root, test), ...(kept ? { kept } : {}), ...(rewritten ? { rewritten } : {}), ...(moved ? { moved } : {}) };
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

/** Which of `total` parts a patch belongs to, from 1: from its name alone, so it never moves, and the parts are about as long. */
export function partOf(name, total) {
  return (createHash('sha256').update(name).digest().readUInt32BE(0) % total) + 1;
}

/** '2/5' as [2, 5]; throws for anything else. */
export function readPart(part) {
  const [, index, total] = (/^([1-9])\/([1-9])$/.exec(part ?? '') ?? []).map(Number);
  if (!index || index > total) throw new Error(`not a part, use for example 1/5: ${quote(part ?? '')}`);
  return [index, total];
}

/** The patches in the folder that are in this part. */
function patchesOfPart(branch, part) {
  const [index, total] = readPart(part);
  return [...branch.modes.keys()].filter((name) => name.startsWith(folder) && partOf(name, total) === index);
}

/**
 * What to run: the patches this branch adds or changes, what its list names, or every patch of one part.
 * { items, problems: [{ name, why }] }.
 */
export function plan(root, base, from = 'changes', part = undefined) {
  const branch = readBranch(root, base);
  const names = from === 'list' ? readList(branch)
    : from === 'all' ? patchesOfPart(branch, part)
      : branch.changes.filter(({ file, status }) => file.startsWith(folder) && status !== 'D').map(({ file }) => file);
  const items = [];
  const problems = [];
  for (const name of names) {
    try {
      items.push(name.startsWith(folder) ? checkPatch(branch, name, { anyFile: from === 'all' }) : checkListedTest(branch, name));
    } catch (error) {
      problems.push({ name, why: error.message });
    }
  }
  return { items, problems };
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
export function safe(text, length = 300) {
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

/**
 * One run of a test file as it is in the checkout, on a new database when it needs one: [{ title, path, state, detail }]
 * and the exit code. For scripts/flaky-check.mjs. Throws when the run did not finish or left no results.
 */
export async function runOnce(root, test, { env = process.env, database = withDatabase } = {}) {
  const { code, tests } = await runTests(root, test, { env, database });
  return { code, tests };
}

/** Checks a test file the way a patch's "# test:" line is checked. */
export function checkTest(root, test) {
  checkTestFile(readBranch(root, 'HEAD'), test);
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
  // Only every patch comes in parts; the workflow passes an empty one otherwise.
  const part = option('part') || undefined;
  if (!['plan', 'run'].includes(command) || !base || !Object.hasOwn(sources, from ?? '') || (from === 'all') !== (part !== undefined)) {
    throw new Error('usage: mutation-check.mjs plan --base <commit> --from <changes or list> | run --base <commit> --from <changes or list> --group <n> | plan or run with --from all --part <n>/<parts> | summary');
  }
  if (part !== undefined) readPart(part);
  const root = git(process.cwd(), ['rev-parse', '--show-toplevel']).trim();
  const { items, problems } = plan(root, base, from, part);
  // Every patch: one that cannot run counts as failed, and the others still run.
  if (command === 'plan' || from !== 'all') for (const { name, why } of problems) console.log(`FAIL ${quote(name)}: ${safe(why, 600)}`);
  if (problems.length && from !== 'all') return 1;
  const groups = split(items, sources[from]);
  if (command === 'plan') {
    for (const { group, env, seconds, items: list } of groups) {
      console.log(`group ${String(group)} (${env}): ${String(list.length)} checks, about ${String(Math.ceil(seconds / 60))} min`);
      for (const { name, test, kept, rewritten, moved } of list) {
        console.log(name === test ? `  ${test}` : `  ${name} -> ${test}`);
        if (kept) console.log(`    header-only: ${name} may change files this branch leaves alone, because main has the same changes`);
        if (rewritten) console.log(`    rewritten: ${name} has other lines than on main, for the same files and the same tests`);
        if (moved) console.log(`    moved: ${name} makes the same change as on main, in the last version of ${moved}`);
      }
    }
    console.log(items.length ? `${String(items.length)} checks` : 'no patches');
    if (problems.length) console.log(`${String(problems.length)} more cannot run, and count as failed`);
    output('count', String(items.length + problems.length));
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
