import { z } from 'zod';
import { ChannelId, DataColumnId, DataRowId, DataTableId, UserId } from './ids.ts';
import { dataLevel } from './policy.ts';

const tableName = z.string().trim().min(1).max(60);
const description = z.string().max(2_000);
const timestamp = z.iso.datetime({ offset: true });

export const tableMaxPerTenant = 200;
export const tableMaxColumns = 30;
export const tableMaxRows = 5_000;

export const tableScope = z.enum(['personal', 'channel', 'tenant']);
export const tableColumnKind = z.enum(['text', 'number', 'date', 'checkbox', 'select', 'person', 'url']);
export const tableColumnOptions = z.strictObject({ choices: z.array(z.string().max(40)).max(50) });
const columnFields = {
  name: z.string().trim().min(1).max(40),
  position: z.int().min(-2_147_483_648).max(2_147_483_647),
  required: z.boolean(),
};

export const tableColumnCreate = z.discriminatedUnion('kind', [
  z.strictObject({ ...columnFields, kind: tableColumnKind.exclude(['select']), required: z.boolean().default(false) }),
  z.strictObject({ ...columnFields, kind: z.literal('select'), options: tableColumnOptions, required: z.boolean().default(false) }),
]);

export const tableColumnUpdate = z.strictObject({
  ...columnFields, kind: tableColumnKind, options: tableColumnOptions.nullable(),
}).partial();

const tableCreateFields = {
  name: tableName,
  description: description.optional(),
  data_level: dataLevel,
  columns: z.array(tableColumnCreate).max(tableMaxColumns),
};

export const tableCreate = z.discriminatedUnion('scope', [
  z.strictObject({ ...tableCreateFields, scope: z.literal('channel'), channel_id: ChannelId }),
  z.strictObject({ ...tableCreateFields, scope: z.enum(['personal', 'tenant']), channel_id: z.null().optional() }),
]);

export const tableUpdate = z.strictObject({
  name: tableName, description, data_level: dataLevel, archived: z.literal(true), // nobody restores an archived table
  // The level the client last saw. If it has changed since, the update is 409 level_changed and nothing is saved.
  expected_data_level: dataLevel,
}).partial()
  // An update with a level always says which level the client saw. dependentRequired is the same rule in JSON Schema, for the OpenAPI.
  .refine((update) => update.data_level === undefined || update.expected_data_level !== undefined,
    { path: ['expected_data_level'], message: 'data_level needs expected_data_level' })
  .meta({ dependentRequired: { data_level: ['expected_data_level'] } });

export const tableSummary = z.object({
  id: DataTableId, name: tableName, description, data_level: dataLevel, scope: tableScope,
  channel_id: ChannelId.nullable(), owner_id: UserId,
  // True when an agent made the table for owner_id; later edits do not change it. Which agent is in the audit, not here.
  by_agent: z.boolean(),
  archived: z.boolean(), created_at: timestamp, updated_at: timestamp,
  column_count: z.int().nonnegative(), row_count: z.int().nonnegative(),
});
export const tableColumn = z.object({
  id: DataColumnId, ...columnFields, kind: tableColumnKind, options: tableColumnOptions.nullable(),
});
export const tableDetail = tableSummary.extend({ columns: z.array(tableColumn) });

export const tableCellValue = z.union([z.string().max(2_000), z.number(), z.boolean(), z.null()]);
// At most one cell per column. The refine is the limit; maxProperties (JSON Schema, so the OpenAPI shows it too) tells scripts/contract-input-limits.test.mjs it is there.
export const tableCells = z.record(DataColumnId, tableCellValue)
  .refine((cells) => Object.keys(cells).length <= tableMaxColumns, { message: 'at most one cell per column' })
  .meta({ maxProperties: tableMaxColumns });
export const tableRow = z.object({
  id: DataRowId, cells: tableCells, version: z.int().positive(),
  created_by: UserId, updated_by: UserId, created_at: timestamp, updated_at: timestamp,
  // True when an agent made the last change for updated_by. For display only; which agent is in the audit, not here.
  by_agent: z.boolean(),
});
export const tableRowsCreate = z.strictObject({ rows: z.array(tableCells).min(1).max(50) });
export const tableRowUpdate = z.strictObject({ cells: tableCells, version: z.int().positive() });

const filterColumn = { column_id: DataColumnId };
export const tableRowFilter = z.discriminatedUnion('op', [
  z.strictObject({ ...filterColumn, op: z.enum(['eq', 'neq']), value: tableCellValue }),
  z.strictObject({ ...filterColumn, op: z.literal('contains'), value: z.string().max(2_000) }),
  z.strictObject({ ...filterColumn, op: z.enum(['gt', 'lt']), value: z.union([z.number(), z.iso.date()]) }),
  z.strictObject({ ...filterColumn, op: z.enum(['empty', 'not_empty']) }),
]);

export const tableRowsQuery = z.strictObject({
  filters: z.array(tableRowFilter).max(5).default([]),
  sort: z.strictObject({ column_id: DataColumnId, direction: z.enum(['asc', 'desc']) }).optional(),
  limit: z.int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(1_024).optional(),
});
export const tableRowsPage = z.object({
  items: z.array(tableRow), next_cursor: z.string().nullable(), total: z.int().nonnegative(),
});

export const tableApiPaths = {
  tables: '/api/tables',
  table: (id: string) => `/api/tables/${encodeURIComponent(id)}`,
  columns: (id: string) => `/api/tables/${encodeURIComponent(id)}/columns`,
  column: (id: string, columnId: string) => `/api/tables/${encodeURIComponent(id)}/columns/${encodeURIComponent(columnId)}`,
  query: (id: string) => `/api/tables/${encodeURIComponent(id)}/rows/query`,
  rows: (id: string) => `/api/tables/${encodeURIComponent(id)}/rows`,
  row: (id: string, rowId: string) => `/api/tables/${encodeURIComponent(id)}/rows/${encodeURIComponent(rowId)}`,
} as const;

export const tableList = z.object({ items: z.array(tableSummary) });
export type TableList = z.infer<typeof tableList>;
export type TableDetail = z.infer<typeof tableDetail>;
export type TableRow = z.infer<typeof tableRow>;
export const tableRowList = z.object({ items: z.array(tableRow) });

export const tableRefusal = z.enum([
  'name_taken', // 409: an unarchived table with this name already sits in the same place at the same level (case-insensitive)
  'column_name_taken', // 409: the table already has a column with this name (case-insensitive)
  'too_many_tables', // 409: tableMaxPerTenant unarchived tables in the workspace
  'table_columns_full', // 409: tableMaxColumns columns
  'table_full', // 409: tableMaxRows rows
  'column_not_empty', // 409: the kind of a column only changes while no row has a value in it
  'stale_row', // 409: someone changed the row since that version; the body carries the current row
  'level_changed', // 409: the table is not at expected_data_level; nothing was saved
  'invalid_cells', // 400: unknown column, wrong type for the column, a required cell left empty, or another company's person
  'invalid_filter', // 400: a filter or sort names a column the table does not have, or an op the column kind does not take
  // Agent tools only (403, the text is for the model):
  'needs_level', // the task's action limit is below A2; the model asks the asker with request_level_raise
  'level_down', // the table's level is below the task's current level: what the task read must not go into it
  'personal_only', // the task used the asker's local files or read what not the whole company may read: only the asker's personal tables
  'people_looked_up', // the task looked colleagues or channels up for a change draft: no table at all, the asker's own included
]);
export type TableRefusal = z.infer<typeof tableRefusal>;
export const tableRefusalMessages: Record<TableRefusal, string> = {
  name_taken: '這裡已經有同名的資料表。',
  column_name_taken: '這張表已經有同名的欄位。',
  too_many_tables: `工作區最多 ${String(tableMaxPerTenant)} 張資料表，請先封存不用的。`,
  table_columns_full: `每張表最多 ${String(tableMaxColumns)} 欄。`,
  table_full: `每張表最多 ${String(tableMaxRows)} 列。`,
  column_not_empty: '欄位裡已經有資料，清空後才能改型別。',
  stale_row: '這一列剛被別人改過，已換成最新內容。',
  level_changed: '這張表的等級剛被改過，這次沒有儲存。請重新讀取後再改。',
  invalid_cells: '有格子的內容不符合欄位型別或必填。',
  invalid_filter: '篩選或排序的欄位不在這張表裡，或這種欄位不能這樣比。',
  needs_level: '寫入資料表需要 A2 動作權限，這個工作目前不夠。請用 request_level_raise 請提問人放寬到 A2，核准後再寫。',
  level_down: '這個工作已經讀過等級較高的資料，不能寫進等級較低的表。請改寫進等級不低於工作目前等級的表，或請提問人自己處理。',
  personal_only: '這個工作可能用到不是全公司都能看的資料，只能寫進提問人自己的個人表。要寫進其他表，請提問人自己在網頁上填。',
  people_looked_up: '這個工作查過同事或頻道的名單，不能寫進任何資料表，個人表也不行。請直接回答提問人；要寫進表裡，請提問人自己在網頁上填。',
};
/** 409 stale_row body: the usual error plus the row as it is now. */
export const tableStaleRowError = z.object({
  error: z.object({ code: z.literal('stale_row'), message: z.string(), retryable: z.literal(false) }),
  row: tableRow,
});

/** The Agent tools. The Bridge that claimed the task calls them; the server acts as the task's asker. */
export const tableQaBridgePaths = {
  list: (taskId: string) => `/api/bridge/tasks/${taskId}/tables/list`, // POST {} → 200 tableList
  create: (taskId: string) => `/api/bridge/tasks/${taskId}/tables/create`, // POST tableCreate → 201 tableDetail
  query: (taskId: string, tableId: string) => `/api/bridge/tasks/${taskId}/tables/${tableId}/query`, // POST tableQaQuery → 200 tableQaPage
  insert: (taskId: string, tableId: string) => `/api/bridge/tasks/${taskId}/tables/${tableId}/rows`, // POST tableQaInsert → 201 tableRowList
  update: (taskId: string, tableId: string, rowId: string) =>
    `/api/bridge/tasks/${taskId}/tables/${tableId}/rows/${rowId}`, // POST tableRowUpdate → 200 tableRow, 409 tableStaleRowError
} as const;
export const tableQaQuery = tableRowsQuery.extend({ limit: z.int().min(1).max(50).default(20) });
/** table_query: the rows with the table's columns (ids, kinds, options), all read at the level the task was raised to. */
export const tableQaPage = tableRowsPage.extend({ columns: z.array(tableColumn).max(tableMaxColumns) });
export type TableQaPage = z.infer<typeof tableQaPage>;
export const tableQaInsert = z.strictObject({ rows: z.array(tableCells).min(1).max(20) });

