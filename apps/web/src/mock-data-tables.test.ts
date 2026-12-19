import { expect, test } from 'vitest';
import { createMockDataTables } from './mock-data-tables.ts';

const me = 'usr_alice';

test('stale cell edits are refused and leave the current value in place', async () => {
  const api = createMockDataTables(me);
  const saved = await api.updateRow('dt_mock_notes', 'drw_mock_notes_1', { dc_mock_item: '新值' }, 1);
  expect(saved).toMatchObject({ version: 2, cells: { dc_mock_item: '新值', dc_mock_status: '處理中' } });
  await expect(api.updateRow('dt_mock_notes', 'drw_mock_notes_1', { dc_mock_item: '舊編輯' }, 1)).rejects
    .toMatchObject({ status: 409, code: 'stale_row', row: { version: 2, cells: { dc_mock_item: '新值' } } });
  expect((await api.query('dt_mock_notes', {})).items[0]?.cells['dc_mock_item']).toBe('新值');
});

test('removing a column preserves the rest of the cells and bumps changed row versions', async () => {
  const api = createMockDataTables(me);
  await api.removeColumn('dt_mock_notes', 'dc_mock_status');
  expect((await api.get('dt_mock_notes')).columns.map(column => column.id)).not.toContain('dc_mock_status');
  const { items } = await api.query('dt_mock_notes', {});
  expect(items[0]).toMatchObject({ version: 2, cells: { dc_mock_item: '整理交接紀錄' } });
  expect(items.every(row => !('dc_mock_status' in row.cells))).toBe(true);
});

test('rows are filtered, sorted and paged', async () => {
  const api = createMockDataTables(me);
  expect((await api.query('dt_mock_notes', { filters: [{ column_id: 'dc_mock_done', op: 'neq', value: true }] })).total).toBe(1);
  const sort = { column_id: 'dc_mock_due', direction: 'desc' as const };
  const first = await api.query('dt_mock_notes', { sort, limit: 1 });
  expect(first).toMatchObject({ total: 2, items: [{ id: 'drw_mock_notes_2' }] });
  const second = await api.query('dt_mock_notes', { sort, limit: 1, ...(first.next_cursor && { cursor: first.next_cursor }) });
  expect(second).toMatchObject({ next_cursor: null, items: [{ id: 'drw_mock_notes_1' }] });
});

test('a person\'s edit takes the Agent label off; the person stays the one who changed it', async () => {
  const api = createMockDataTables(me);
  expect((await api.query('dt_mock_notes', {})).items[1]).toMatchObject({ id: 'drw_mock_notes_2', by_agent: true, updated_by: me });
  await api.updateRow('dt_mock_notes', 'drw_mock_notes_2', { dc_mock_status: '處理中' }, 1);
  expect((await api.query('dt_mock_notes', {})).items[1]).toMatchObject({ id: 'drw_mock_notes_2', by_agent: false, updated_by: me });
});

test('two tables may share a name at different levels, never at the same one', async () => {
  const api = createMockDataTables(me);
  const input = { name: '我的待辦', description: '', scope: 'personal' as const, columns: [] };
  await expect(api.create({ ...input, data_level: 'internal' })).rejects.toMatchObject({ status: 409, code: 'name_taken' });
  const twin = await api.create({ ...input, data_level: 'confidential' });
  await expect(api.update(twin.id, { data_level: 'internal', expected_data_level: 'confidential' })).rejects
    .toMatchObject({ status: 409, code: 'name_taken' });
});

test('an update with a level the table no longer has is refused and changes nothing', async () => {
  const api = createMockDataTables(me);
  await expect(api.update('dt_mock_notes', { name: '新名稱', data_level: 'public', expected_data_level: 'confidential' })).rejects
    .toMatchObject({ status: 409, code: 'level_changed' });
  expect(await api.get('dt_mock_notes')).toMatchObject({ name: '我的待辦', data_level: 'internal' });
  expect(await api.update('dt_mock_notes', { data_level: 'public', expected_data_level: 'internal' })).toMatchObject({ data_level: 'public' });
});

test('removing a column takes the Agent label off the rows it changed', async () => {
  const api = createMockDataTables(me);
  await api.removeColumn('dt_mock_notes', 'dc_mock_status');
  expect((await api.query('dt_mock_notes', {})).items.find(row => row.id === 'drw_mock_notes_2')).toMatchObject({ by_agent: false, updated_by: me });
});
