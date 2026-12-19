// A cell edit on its way to the server: in order, over the right version, and never lost when it was not saved.
import { expect, test, vi } from 'vitest';

import { ApiFailure } from './api.ts';
import { StaleRow } from './data-tables-api.ts';
import type { Cells, Row } from './data-tables-api.ts';
import { cellSaver, keepDraft, newestRows } from './data-tables-edits.ts';

const row = (version: number, cells: Cells = {}): Row => ({
  id: 'drw_1', cells, version, created_by: 'usr_a', updated_by: 'usr_a', by_agent: false,
  created_at: '2026-12-12T09:00:00.000Z', updated_at: '2026-12-12T09:00:00.000Z',
});
const draft = { row: 'drw_1', column: 'dc_1', value: '我打的字', version: 3 };

test('a save that never arrived keeps the typed text and its version, with a reason', () => {
  expect(keepDraft(draft, new TypeError('Failed to fetch')))
    .toEqual({ ...draft, problem: '目前無法讀取或儲存資料，請確認本機服務已啟動後再試。' });
  expect(keepDraft(draft, new ApiFailure(409, undefined, 'CONFLICT'))).toMatchObject({ value: '我打的字', version: 3 });
});

test('after stale_row the typed text stays, to be saved over the row as it is now', () => {
  expect(keepDraft(draft, new StaleRow(row(7, { dc_1: '別人寫的' }))))
    .toEqual({ ...draft, version: 7, problem: '這一列剛被別人改過，已換成最新內容。' });
});

test('nothing is left when the row already holds the typed value', () => {
  expect(keepDraft(draft, new StaleRow(row(4, { dc_1: '我打的字' })))).toBeNull();
  expect(keepDraft({ ...draft, value: null }, new StaleRow(row(4)))).toBeNull();
});

test('two quick edits of one row: the second waits and follows the version the first one made', async () => {
  const sent: number[] = [];
  let answerFirst: () => void = () => undefined;
  const held = new Promise<void>(resolve => { answerFirst = resolve; });
  const save = cellSaver({ updateRow: async (_table, _row, cells, version) => {
    sent.push(version);
    if (sent.length === 1) await held;
    return row(version + 1, cells);
  } }, 'dt_1');
  const first = save('drw_1', { dc_1: 'a' }, 3), second = save('drw_1', { dc_2: 'b' }, 3);
  await Promise.resolve();
  expect(sent).toEqual([3]);
  answerFirst();
  await first;
  await expect(second).resolves.toMatchObject({ version: 5 });
  expect(sent).toEqual([3, 4]);
});

test('a version someone else made is not followed, and one failure does not stop the next save', async () => {
  const updateRow = vi.fn<(table: string, id: string, cells: Cells, version: number) => Promise<Row>>()
    .mockRejectedValueOnce(new StaleRow(row(9))).mockResolvedValue(row(10));
  const save = cellSaver({ updateRow }, 'dt_1');
  const refused = save('drw_1', { dc_1: 'a' }, 3), next = save('drw_1', { dc_1: 'b' }, 3);
  await expect(refused).rejects.toBeInstanceOf(StaleRow);
  await next;
  expect(updateRow.mock.calls.map(call => call[3])).toEqual([3, 3]);
});

test('rows read before a save ended do not put the older values back', () => {
  expect(newestRows([row(3, { dc_1: '舊' })], [row(4, { dc_1: '新' })])).toEqual([row(4, { dc_1: '新' })]);
  expect(newestRows([row(5, { dc_1: '更新' })], [row(4, { dc_1: '新' })])).toEqual([row(5, { dc_1: '更新' })]);
});
