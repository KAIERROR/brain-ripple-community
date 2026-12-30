// What happens to a cell edit between leaving the cell and the server's answer: edits go out one after another, and one
// that was not saved stays on the page as a draft.
import { StaleRow } from './data-tables-api.ts';
import type { Cell, Cells, DataTablesApi, Row } from './data-tables-api.ts';
import { errorMessage } from './home.tsx';

/** A typed value the server does not have yet: being saved, or refused when `problem` is set. */
export interface Draft { row: string; column: string; value: Cell; version: number; problem?: string }

export const sameCell = (left: Pick<Draft, 'row' | 'column'>, right: Pick<Draft, 'row' | 'column'>) =>
  left.row === right.row && left.column === right.column;

/**
 * What is left of an edit after a failure. Trying again after stale_row goes over the row as it is now. Null when that
 * row already holds the typed value: an earlier try arrived and only its answer was lost.
 */
export function keepDraft(draft: Draft, failure: unknown): Draft | null {
  const problem = errorMessage(failure);
  if (!(failure instanceof StaleRow)) return { ...draft, problem };
  if ((failure.row.cells[draft.column] ?? null) === draft.value) return null;
  return { ...draft, version: failure.row.version, problem };
}

/**
 * Saves the cells of one table in the order they were typed. Every save raises the version of its row, so a second
 * edit typed before the first one is answered still names the old version. The versions this page raised itself are
 * followed here; anyone else's change is still a stale_row.
 */
export function cellSaver(api: Pick<DataTablesApi, 'updateRow'>, tableId: string) {
  const raised = new Map<string, number>();
  let last: Promise<unknown> = Promise.resolve();
  return (rowId: string, cells: Cells, version: number): Promise<Row> => {
    const save = async () => {
      let current = version;
      for (let next = raised.get(`${rowId} ${String(current)}`); next !== undefined; next = raised.get(`${rowId} ${String(current)}`)) current = next;
      const saved = await api.updateRow(tableId, rowId, cells, current);
      raised.set(`${rowId} ${String(current)}`, saved.version);
      return saved;
    };
    const result = last.then(save);
    last = result.catch(() => undefined);
    return result;
  };
}


/** Rows read while a save was on its way may be older than the ones already shown. */
export const newestRows = (read: readonly Row[], shown: readonly Row[]) =>
  read.map(row => shown.find(other => other.id === row.id && other.version > row.version) ?? row);
