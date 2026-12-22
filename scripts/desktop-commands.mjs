// The desktop app's outside programs (apps/desktop/src-tauri/src): a new program the app waits for goes through
// src/limited_run.rs, which has a time and an output limit. Read by scripts/desktop-commands.test.mjs.
//
// 1. `Command::new` outside limited_run.rs: each file may have no more than desktop-commands-baseline.json gives it.
//    The baseline holds the calls that are older than this rule and the programs that keep running beside the app
//    (the Bridge, the engine). It only goes down: a call moved into limited_run.rs takes one off its file.
// 2. The `.setup` closure in src/lib.rs runs on the main thread before the first window: it may not wait for a
//    program, a thread or a channel itself. What runs in a thread it starts there is not counted.

/** The file that may start programs the app waits for. */
export const sharedFile = 'apps/desktop/src-tauri/src/limited_run.rs';

/** What waits when written straight in the `.setup` closure. */
export const setupWaits = [
  'Command::new(', 'limited_run::run(', '.output()', '.wait()', '.join()', '.recv()', 'thread::sleep(',
];

/** `text` with comments, strings and char literals made blank (lines and columns kept). */
export function blankLiterals(text) {
  const out = text.split('');
  const blank = (from, to) => {
    for (let i = from; i < to; i += 1) if (out[i] !== '\n') out[i] = ' ';
  };
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('//', i)) {
      const end = text.indexOf('\n', i);
      const to = end === -1 ? text.length : end;
      blank(i, to);
      i = to;
    } else if (text.startsWith('/*', i)) {
      // Rust block comments nest.
      let depth = 1;
      let j = i + 2;
      while (j < text.length && depth > 0) {
        if (text.startsWith('/*', j)) {
          depth += 1;
          j += 2;
        } else if (text.startsWith('*/', j)) {
          depth -= 1;
          j += 2;
        } else j += 1;
      }
      blank(i, j);
      i = j;
    } else if (/^b?r#*"/.test(text.slice(i, i + 40)) && !/[\w]/.test(text[i - 1] ?? '')) {
      // Raw string: r"…", r#"…"#, br"…".
      const [open] = text.slice(i).match(/^b?r(#*)"/);
      const hashes = open.length - open.indexOf('r') - 2;
      const close = '"' + '#'.repeat(hashes);
      const end = text.indexOf(close, i + open.length);
      const to = end === -1 ? text.length : end + close.length;
      blank(i, to);
      i = to;
    } else if (text[i] === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      blank(i, j + 1);
      i = j + 1;
    } else if (text[i] === "'" && /^'(\\.|[^\\'\n])'/.test(text.slice(i, i + 4))) {
      // A char literal ('a', '\n'); a lifetime ('a) has no closing quote.
      const to = i + text.slice(i).match(/^'(\\.|[^\\'\n])'/)[0].length;
      blank(i, to);
      i = to;
    } else i += 1;
  }
  return out.join('');
}

/** Index just past the bracket that closes the one at `open` (`{` or `(`), or the text's length. */
function closing(text, open) {
  const [left, right] = text[open] === '(' ? ['(', ')'] : ['{', '}'];
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === left) depth += 1;
    else if (text[i] === right) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
}

/** `text` (already without literals) with every item under `#[cfg(test)]` made blank. */
export function withoutTests(text) {
  const out = text.split('');
  const item = /#\[cfg\(test\)\]\s*(pub(\([^)]*\))?\s+)?(mod|fn|impl)\b[^{;]*\{/g;
  for (let found = item.exec(text); found; found = item.exec(text)) {
    const open = found.index + found[0].length - 1;
    const end = closing(text, open);
    for (let i = found.index; i < end; i += 1) if (out[i] !== '\n') out[i] = ' ';
  }
  return out.join('');
}

const lineOf = (text, index) => text.slice(0, index).split('\n').length;

/** The lines of `source` that start a program with `Command::new` outside tests. */
export function commandSites(source) {
  const text = withoutTests(blankLiterals(source));
  const sites = [];
  const call = /\bCommand\s*::\s*new\s*\(/g;
  for (let found = call.exec(text); found; found = call.exec(text)) sites.push(lineOf(text, found.index));
  return sites;
}

/** Each file over its baseline, and each baseline entry that is now too high: one message each. */
export function overBaseline(counts, baseline) {
  const problems = [];
  for (const [file, count] of Object.entries(counts)) {
    if (file === sharedFile) continue;
    const allowed = baseline[file] ?? 0;
    if (count > allowed) {
      problems.push(`${file}: ${count} Command::new, ${allowed} allowed — run the program through limited_run::run`);
    }
  }
  for (const [file, allowed] of Object.entries(baseline)) {
    const count = counts[file] ?? 0;
    if (count < allowed) {
      problems.push(`${file}: ${count} Command::new, baseline says ${allowed}`
        + ` — lower it to ${count} in scripts/desktop-commands-baseline.json`);
    }
  }
  return problems;
}

/** What waits straight in the `.setup(…)` closure of `source`: { line, wait }. Thread bodies started there are skipped. */
export function waitsInSetup(source) {
  const text = blankLiterals(source);
  const start = text.indexOf('.setup(');
  if (start === -1) return [];
  const open = start + '.setup'.length;
  const end = closing(text, open);
  const own = text.slice(0, end).split('');
  // What a thread runs is not the main thread's wait: blank the arguments of each spawn call.
  const spawn = /\b(thread::spawn|thread::Builder::new\(\)[^;]*?\.spawn|async_runtime::spawn|async_runtime::spawn_blocking)\s*\(/g;
  spawn.lastIndex = open;
  for (let found = spawn.exec(text); found && found.index < end; found = spawn.exec(text)) {
    const paren = found.index + found[0].length - 1;
    const close = closing(text, paren);
    for (let i = paren + 1; i < close - 1; i += 1) if (own[i] !== '\n') own[i] = ' ';
  }
  const body = own.join('');
  const found = [];
  for (const wait of setupWaits) {
    for (let at = body.indexOf(wait, open); at !== -1 && at < end; at = body.indexOf(wait, at + wait.length)) {
      found.push({ line: lineOf(body, at), wait });
    }
  }
  return found.sort((a, b) => a.line - b.line);
}
