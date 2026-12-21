// Fake tables for the VITE_CHAT_MOCK preview, behind the same interface as the HTTP client (data-tables-api.ts).
// Lives in memory: a reload starts over. Keeps the server's rules the screen shows: duplicate names, required cells,
// a kind change only on an empty column, the row version, and the level last seen.
import { refused, StaleRow } from './data-tables-api.ts';
import type { Cell, Cells, Column, DataTablesApi, Row, RowFilter, TableDetail } from './data-tables-api.ts';
import { ApiFailure } from './api.ts';

interface Table { detail: TableDetail; rows: Row[] }
const stamp = '2026-12-12T09:00:00.000Z';
const newId = (prefix: string) => `${prefix}_mock_${crypto.randomUUID()}`;
const same = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
const blank = (value: Cell | undefined) => value === undefined || value === null || value === '';

function sampleTables(userId: string): Table[] {
  const column = (id: string, name: string, kind: Column['kind'], position: number, choices?: string[]): Column =>
    ({ id, name, kind, position, required: id === 'dc_mock_item', options: choices ? { choices } : null });
  const item = column('dc_mock_item', '項目', 'text', 0);
  const base = {
    data_level: 'internal' as const, channel_id: null, owner_id: userId, by_agent: false, archived: false,
    created_at: stamp, updated_at: stamp, column_count: 0, row_count: 0,
  };
  const row = (id: string, cells: Cells, byAgent = false): Row =>
    ({ id, cells, version: 1, created_by: userId, updated_by: userId, by_agent: byAgent, created_at: stamp, updated_at: stamp });
  return [
    {
      detail: { ...base, id: 'dt_mock_notes', name: '我的待辦', description: '記下要處理的事項與截止日。', scope: 'personal', columns: [
        item, column('dc_mock_status', '狀態', 'select', 1, ['待處理', '處理中', '已完成']),
        column('dc_mock_due', '截止日', 'date', 2), column('dc_mock_done', '已確認', 'checkbox', 3),
      ] },
      rows: [
        row('drw_mock_notes_1', { dc_mock_item: '整理交接紀錄', dc_mock_status: '處理中', dc_mock_due: '2026-12-16', dc_mock_done: false }),
        row('drw_mock_notes_2', { dc_mock_item: '核對範例資料', dc_mock_status: '已完成', dc_mock_due: '2026-12-18', dc_mock_done: true }, true),
      ],
    },
    { detail: { ...base, id: 'dt_mock_company', name: '公司聯絡窗口', description: '', scope: 'tenant', data_level: 'public', columns: [item] }, rows: [] },
  ];
}

function matches(row: Row, filter: RowFilter) {
  const cell = row.cells[filter.column_id] ?? null;
  switch (filter.op) {
    case 'empty': return blank(cell);
    case 'not_empty': return !blank(cell);
    case 'eq': return cell === filter.value;
    case 'neq': return cell !== filter.value;
    case 'contains': return typeof cell === 'string' && cell.toLowerCase().includes(filter.value.toLowerCase());
    case 'gt': return typeof cell === typeof filter.value && cell !== null && cell > filter.value;
    case 'lt': return typeof cell === typeof filter.value && cell !== null && cell < filter.value;
  }
}

export function createMockDataTables(userId: string): DataTablesApi {
  const tables = sampleTables(userId);
  const find = (id: string) => {
    const table = tables.find(entry => entry.detail.id === id && !entry.detail.archived);
    if (!table) throw new ApiFailure(404);
    return table;
  };
  const view = ({ detail, rows }: Table): TableDetail => ({ ...detail, column_count: detail.columns.length, row_count: rows.length });
  const checkName = (next: Pick<TableDetail, 'name' | 'scope' | 'channel_id' | 'data_level'>, own?: string) => {
    if (tables.some(({ detail }) => !detail.archived && detail.id !== own && detail.scope === next.scope
      && detail.channel_id === next.channel_id && detail.data_level === next.data_level && same(detail.name, next.name))) throw refused(409, 'name_taken');
  };
  const checkColumn = (table: Table, name: string, own?: string) => {
    if (table.detail.columns.some(column => column.id !== own && same(column.name, name))) throw refused(409, 'column_name_taken');
  };
  const checkCells = (table: Table, cells: Cells) => {
    if (table.detail.columns.some(column => column.required && blank(cells[column.id]))) throw refused(400, 'invalid_cells');
  };
  // Async methods, so a refusal is a rejected promise as it is over HTTP.
  /* eslint-disable @typescript-eslint/require-await */
  return {
    async list() { return tables.filter(({ detail }) => !detail.archived).map(view); },
    async get(id) { return view(find(id)); },
    async create(input) {
      const detail: TableDetail = {
        id: newId('dt'), name: input.name, description: input.description ?? '', data_level: input.data_level, scope: input.scope,
        channel_id: input.channel_id ?? null, owner_id: userId, by_agent: false, archived: false,
        created_at: stamp, updated_at: stamp, column_count: 0, row_count: 0, columns: [],
      };
      checkName(detail);
      tables.push({ detail, rows: [] });
      return detail;
    },
    async update(id, input) {
      const table = find(id);
      if (input.expected_data_level !== undefined && input.expected_data_level !== table.detail.data_level) throw refused(409, 'level_changed');
      checkName({ ...table.detail, name: input.name ?? table.detail.name, data_level: input.data_level ?? table.detail.data_level }, id);
      table.detail = {
        ...table.detail, name: input.name ?? table.detail.name, description: input.description ?? table.detail.description,
        data_level: input.data_level ?? table.detail.data_level, archived: input.archived ?? false,
      };
      return view(table);
    },
    async addColumn(id, input) {
      const table = find(id);
      checkColumn(table, input.name);
      const column: Column = {
        id: newId('dc'), name: input.name, kind: input.kind, position: input.position, required: input.required,
        options: input.kind === 'select' ? input.options : null,
      };
      table.detail = { ...table.detail, columns: [...table.detail.columns, column] };
      return column;
    },
    async updateColumn(id, columnId, input) {
      const table = find(id);
      const before = table.detail.columns.find(column => column.id === columnId);
      if (!before) throw new ApiFailure(404);
      if (input.name) checkColumn(table, input.name, columnId);
      const kind = input.kind ?? before.kind;
      if (kind !== before.kind && table.rows.some(row => !blank(row.cells[columnId]))) throw refused(409, 'column_not_empty');
      const column: Column = {
        ...before, name: input.name ?? before.name, required: input.required ?? before.required, kind,
        options: kind === 'select' ? input.options ?? before.options : null,
      };
      table.detail = { ...table.detail, columns: table.detail.columns.map(entry => entry.id === columnId ? column : entry) };
      return column;
    },
    async removeColumn(id, columnId) {
      const table = find(id);
      table.detail = { ...table.detail, columns: table.detail.columns.filter(column => column.id !== columnId) };
      table.rows = table.rows.map(row => columnId in row.cells ? {
        ...row, version: row.version + 1, by_agent: false, cells: Object.fromEntries(Object.entries(row.cells).filter(([key]) => key !== columnId)),
      } : row);
    },
    async query(id, { filters = [], sort, limit = 50, cursor }) {
      const found = find(id).rows.filter(row => filters.every(filter => matches(row, filter)));
      if (sort) {
        const sign = sort.direction === 'asc' ? 1 : -1;
        found.sort((a, b) => {
          const left = a.cells[sort.column_id] ?? null, right = b.cells[sort.column_id] ?? null;
          if (left === right) return 0;
          if (left === null || right === null) return left === null ? 1 : -1;
          return left < right ? -sign : sign;
        });
      }
      const from = Number(cursor ?? 0);
      return { items: found.slice(from, from + limit), next_cursor: from + limit < found.length ? String(from + limit) : null, total: found.length };
    },
    async addRow(id, cells) {
      const table = find(id);
      checkCells(table, cells);
      const row: Row = { id: newId('drw'), cells, version: 1, created_by: userId, updated_by: userId, by_agent: false, created_at: stamp, updated_at: stamp };
      table.rows.push(row);
      return row;
    },
    async updateRow(id, rowId, cells, version) {
      const table = find(id);
      const before = table.rows.find(row => row.id === rowId);
      if (!before) throw new ApiFailure(404);
      if (before.version !== version) throw new StaleRow(before);
      const row: Row = { ...before, cells: { ...before.cells, ...cells }, version: version + 1, updated_by: userId, by_agent: false };
      checkCells(table, row.cells);
      table.rows = table.rows.map(entry => entry.id === rowId ? row : entry);
      return row;
    },
    async removeRow(id, rowId) {
      const table = find(id);
      table.rows = table.rows.filter(row => row.id !== rowId);
    },
  };
  /* eslint-enable @typescript-eslint/require-await */
}
