// Reads a diff as an Agent writes it, also when no tool could apply it.
// Paths with spaces and git's quoted paths are read, a hunk header that counts too many lines does not take in
// the next file when its names can be told from changed lines (see `namesPaths`), and what is neither code nor a header
// we draw stays as a note. Each line is read in one pass.

/** One line of code, with its numbers when a hunk header gave a start. */
export interface DiffLine { kind: 'add' | 'del' | 'same'; text: string; oldLine?: number; newLine?: number }
/** A line that is not code: a hunk's header, or words around the changes. It stays as it was written. */
export interface DiffNote { kind: 'note'; text: string }
export type DiffRow = DiffLine | DiffNote;

export interface DiffFile {
  /** Empty when the diff names no file. */
  path: string;
  /** The path before a rename. */
  from?: string;
  status: 'changed' | 'added' | 'deleted' | 'renamed';
  rows: DiffRow[];
}
export interface Diff { files: DiffFile[]; added: number; removed: number }

const hunkHeader = /^@@ -(\d{1,9})(?:,(\d{1,9}))? \+(\d{1,9})(?:,(\d{1,9}))? @@/;
// Said again by the paths, the status or the lines themselves. A new file that can be run, or that is a link, is not.
const saidElsewhere = /^(?:index |similarity index |dissimilarity index |new file mode 100644$|deleted file mode )/;
/** Drawing more lines than this one by one can make the page slow. */
const mostLines = 3000;
const nothing = '/dev/null';

/** git writes a name that is not plain ASCII in quotes, with its bytes in octal: "a/\345\240\261.md". */
const unquoted = (name: string) => name.startsWith('"')
  ? name.replace(/^"|"$/g, '').replace(/(?:\\[23][0-7]{2})+/g, bytes =>
    new TextDecoder().decode(Uint8Array.from(bytes.slice(1).split('\\'), byte => parseInt(byte, 8)))).replace(/\\(["\\])/g, '$1')
  : name;

/** A path as a header writes it, without a/ or b/ before it or a time after it. */
const pathOf = (header: string) => {
  const path = unquoted((header.split('\t')[0] ?? '').trim());
  return path === nothing ? path : path.replace(/^[ab]\//, '');
};

/** The two paths of `diff --git a/old b/new`. A name can have spaces, so one path written twice is cut in the middle. */
function gitPaths(names: string): [from: string, to: string] {
  const middle = Math.floor(names.length / 2);
  const same = pathOf(names.slice(middle + 1));
  if (names[middle] === ' ' && pathOf(names.slice(0, middle)) === same) return [same, same];
  const cut = Math.max(names.indexOf(' b/'), names.indexOf(' "b/'));
  return cut < 0 ? ['', ''] : [pathOf(names.slice(0, cut)), pathOf(names.slice(cut + 1))];
}

interface Place {
  /** Among the lines about a file that come before its code. */
  inHeader: boolean;
  /** The numbers of the next line, once a hunk's header gave them. */
  oldLine?: number | undefined;
  newLine?: number | undefined;
  /** How many lines the hunk's header says are still to come. */
  oldLeft: number;
  newLeft: number;
}

/**
 * A diff as an Agent writes one, which is often not a patch that a tool could apply: without headers, with wrong counts,
 * or only half written. Nothing in it is an error. It is undefined when no line is added or removed, when it is a
 * three-way diff, and when it is very long.
 */
export function readDiff(text: string): Diff | undefined {
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
  // Three-way diffs have two signs before each line.
  if (lines.length > mostLines || lines.some(line => line.startsWith('@@@ '))) return undefined;
  const namesFiles = (at: number) => (lines[at] ?? '').startsWith('--- ') && (lines[at + 1] ?? '').startsWith('+++ ');
  /** Names as git writes them, with a/ and b/ before them. Changed lines hardly ever look like this. */
  const namesPaths = (at: number) => /^--- (?:"?a\/|\/dev\/null)/.test(lines[at] ?? '') && /^\+\+\+ (?:"?b\/|\/dev\/null)/.test(lines[at + 1] ?? '');
  const firstHeader = lines.findIndex((line, at) => line.startsWith('diff --git ') || line.startsWith('@@') || namesFiles(at));

  const files: DiffFile[] = [];
  const here: Place = { inHeader: false, oldLeft: 0, newLeft: 0 };
  let added = 0;
  let removed = 0;

  const count = (from?: RegExpExecArray | null) => {
    here.oldLine = from ? Number(from[1]) : undefined;
    here.newLine = from ? Number(from[3]) : undefined;
    here.oldLeft = from ? Number(from[2] ?? 1) : 0;
    here.newLeft = from ? Number(from[4] ?? 1) : 0;
  };
  const start = (): DiffFile => {
    const file: DiffFile = { path: '', status: 'changed', rows: [] };
    files.push(file);
    here.inHeader = true;
    count();
    return file;
  };
  const name = (target: DiffFile, from: string, to: string) => {
    target.path = to === nothing ? from : to;
    if (to === nothing) target.status = 'deleted';
    else if (from === nothing) target.status = 'added';
    else if (from !== to) Object.assign(target, { status: 'renamed', from });
  };

  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at] ?? '';
    const file = files.at(-1);
    if (at < firstHeader) {
      // Words before the first change, such as a commit message.
      (file ?? start()).rows.push({ kind: 'note', text: line });
      continue;
    }
    // No line of code in a hunk can start like this, whatever the count says.
    if (line.startsWith('diff --git ')) {
      name((at === firstHeader ? file : undefined) ?? start(), ...gitPaths(line.slice('diff --git '.length)));
      continue;
    }
    const counted = here.oldLeft > 0 || here.newLeft > 0;
    // A removed line that starts with -- and an added one that starts with ++ look like names without a/ and b/. Those are
    // names when a hunk follows, but not when they are just the last two lines that the count still expects.
    const lastTwo = here.oldLeft === 1 && here.newLeft === 1;
    if (namesFiles(at) && (!counted || namesPaths(at) || ((lines[at + 2] ?? '').startsWith('@@') && !lastTwo))) {
      name(file && here.inHeader ? file : start(), pathOf(line.slice(4)), pathOf((lines[at + 1] ?? '').slice(4)));
      here.inHeader = false;
      at += 1;
      continue;
    }
    const target = file ?? start();
    if (line.startsWith('@@')) {
      count(hunkHeader.exec(line));
      here.inHeader = false;
      target.rows.push({ kind: 'note', text: line });
      continue;
    }
    const header = here.inHeader && firstHeader >= 0;
    if (header) {
      if (line.startsWith('new file mode ')) target.status = 'added';
      if (line.startsWith('deleted file mode ')) target.status = 'deleted';
      if (saidElsewhere.test(line) || (target.path !== '' && /^rename (?:from|to) /.test(line))) continue;
    }
    const mark = line.charAt(0);
    const marked = /^(?:[-+ ]|$)/.test(line);
    // "\ No newline at end of file", a file that is not text, and what follows the last line of a hunk.
    if (line.startsWith('\\ ') || (header && !marked) || (here.oldLine !== undefined && !counted && (!marked || /^-- ?$/.test(line)))) {
      target.rows.push({ kind: 'note', text: line });
      continue;
    }
    here.inHeader = false;
    const row: DiffLine = { kind: mark === '+' ? 'add' : mark === '-' ? 'del' : 'same', text: marked ? line.slice(1) : line };
    if (row.kind !== 'add' && here.oldLine !== undefined) { row.oldLine = here.oldLine; here.oldLine += 1; here.oldLeft -= 1; }
    if (row.kind !== 'del' && here.newLine !== undefined) { row.newLine = here.newLine; here.newLine += 1; here.newLeft -= 1; }
    if (row.kind === 'add') added += 1;
    if (row.kind === 'del') removed += 1;
    target.rows.push(row);
  }
  return added + removed > 0 ? { files, added, removed } : undefined;
}
