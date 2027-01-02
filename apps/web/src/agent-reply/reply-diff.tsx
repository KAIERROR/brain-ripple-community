// A diff in an Agent's reply: its files, and each line with its sign, and its numbers when the diff gives them.
// Long runs of unchanged lines are folded.
import { useState } from 'react';

import type { Diff, DiffFile, DiffLine, DiffNote } from './unified-diff.ts';

/** Lines that did not change, more than 6 in a row. */
interface Unchanged { kind: 'unchanged'; lines: DiffLine[] }
interface FileName { kind: 'file'; file: DiffFile }
export type ShownRow = DiffLine | DiffNote | Unchanged | FileName;

const named = (file: DiffFile) => (file.path || '改動')
  + (file.status === 'added' ? '（新檔案）' : file.status === 'deleted' ? '（已刪除）' : file.from ? `（原名 ${file.from}）` : '');

export const diffTitle = ({ files }: Diff) => files.length > 1 ? `${String(files.length)} 個檔案的改動` : files.map(named).join('');

export function DiffCounts({ diff: { added, removed } }: { diff: Diff }) {
  return (
    <span className="diff-counts">
      <span className="diff-add"><span className="sr-only">新增行數 </span>+{added}</span>{' '}
      <span className="diff-del"><span className="sr-only">刪除行數 </span>−{removed}</span>
    </span>
  );
}

/** The rows as they are first shown. A long run of unchanged lines is one row, but the line next to a change stays. */
export function laidOut({ files }: Diff): ShownRow[] {
  return files.flatMap(file => {
    const shown: ShownRow[] = files.length > 1 ? [{ kind: 'file', file }] : [];
    let run: DiffLine[] = [];
    const endRun = (beforeChange: boolean) => {
      const last = shown.at(-1)?.kind;
      const from = last === 'add' || last === 'del' ? 1 : 0;
      const to = run.length - (beforeChange ? 1 : 0);
      if (run.length > 6) shown.push(...run.slice(0, from), { kind: 'unchanged', lines: run.slice(from, to) }, ...run.slice(to));
      else shown.push(...run);
      run = [];
    };
    for (const row of file.rows) {
      if (row.kind === 'same') { run.push(row); continue; }
      endRun(row.kind !== 'note');
      shown.push(row);
    }
    endRun(false);
    return shown;
  });
}

const signs = { add: '+', del: '−', same: '' };
const said = { add: '新增：', del: '刪除：', same: '' };

/** `digits` is how wide the numbers are, or 0 for a diff that has none. */
function Line({ line, digits }: { line: DiffLine; digits: number }) {
  const number = (value: number | undefined) => String(value ?? '').padStart(digits);
  return (
    <div className={'diff-row diff-' + line.kind}>
      {digits > 0 && <>
        <span className="diff-number old" aria-hidden="true">{number(line.oldLine)}</span>
        <span className="diff-number" aria-hidden="true">{number(line.newLine)}</span>
      </>}
      <span className="diff-sign" aria-hidden="true">{signs[line.kind]}</span>
      <span className="diff-text">{said[line.kind] && <span className="sr-only">{said[line.kind]}</span>}{line.text || ' '}</span>
    </div>
  );
}

function UnchangedLines({ lines, digits, all }: { lines: DiffLine[]; digits: number; all: boolean }) {
  const [open, setOpen] = useState(all);
  return <>
    <button type="button" className="reply-button diff-fold" aria-expanded={open} onClick={() => { setOpen(!open); }}>
      {`${open ? '收合' : '展開'} ${String(lines.length)} 行未改動`}
    </button>
    {open && lines.map((line, at) => <Line key={at} line={line} digits={digits} />)}
  </>;
}

const widest = (rows: ShownRow[]): number => rows.reduce((most, row) =>
  row.kind === 'unchanged' ? Math.max(most, widest(row.lines))
    : row.kind === 'file' || row.kind === 'note' ? most : Math.max(most, row.oldLine ?? 0, row.newLine ?? 0), 0);

/** `all` opens every run of unchanged lines from the start. */
export function DiffRows({ rows, all }: { rows: ShownRow[]; all: boolean }) {
  const last = widest(rows);
  const digits = last > 0 ? String(last).length : 0;
  return (
    <div className="diff-lines" tabIndex={0} role="region" aria-label="改動對照，可左右捲動">
      <div>
        {rows.map((row, at) => row.kind === 'unchanged' ? <UnchangedLines key={at} lines={row.lines} digits={digits} all={all} />
          : row.kind === 'file' ? <strong key={at} className="diff-file"><bdi>{named(row.file)}</bdi></strong>
            : row.kind === 'note' ? <div key={at} className="diff-row diff-note">{row.text || ' '}</div>
              : <Line key={at} line={row} digits={digits} />)}
      </div>
    </div>
  );
}
