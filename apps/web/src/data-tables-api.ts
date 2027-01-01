// The client of the shared tables. Shapes and paths come from @brain-ripple/contracts/tables; the server decides what
// each person may read and write. A table someone may not read is 404, never 403.
import { dataLevel, dataLevelRank, tierDataCeiling } from '@brain-ripple/contracts/policy';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import type { Channel } from '@brain-ripple/contracts/chat';
import type { Tier } from '@brain-ripple/contracts/members';
import {
  tableApiPaths, tableColumn, tableDetail, tableList, tableRefusal, tableRefusalMessages, tableRow, tableRowList, tableRowsPage,
  tableStaleRowError,
} from '@brain-ripple/contracts/tables';
import type {
  tableCellValue, tableColumnCreate, tableColumnKind, tableColumnUpdate, tableCreate, TableRefusal, tableRowFilter,
  tableRowsQuery, tableScope, tableSummary, tableUpdate,
} from '@brain-ripple/contracts/tables';
import type { z } from 'zod';

import { apiFailure, ApiFailure, errorCode, fetchWithLimits, request } from './api.ts';

export type Cell = z.infer<typeof tableCellValue>;
export type Cells = Record<string, Cell>;
export type Column = z.infer<typeof tableColumn>;
export type ColumnKind = z.infer<typeof tableColumnKind>;
export type ColumnCreate = z.infer<typeof tableColumnCreate>;
export type ColumnUpdate = z.infer<typeof tableColumnUpdate>;
export type Row = z.infer<typeof tableRow>;
export type RowFilter = z.infer<typeof tableRowFilter>;
export type RowsPage = z.infer<typeof tableRowsPage>;
export type RowsQuery = z.input<typeof tableRowsQuery>;
export type TableCreate = z.infer<typeof tableCreate>;
export type TableDetail = z.infer<typeof tableDetail>;
export type TableScope = z.infer<typeof tableScope>;
export type TableSummary = z.infer<typeof tableSummary>;
export type TableUpdate = z.infer<typeof tableUpdate>;

export interface DataTablesApi {
  list(): Promise<TableSummary[]>;
  get(id: string): Promise<TableDetail>;
  create(input: TableCreate): Promise<TableDetail>;
  update(id: string, input: TableUpdate): Promise<TableDetail>;
  addColumn(id: string, input: ColumnCreate): Promise<Column>;
  updateColumn(id: string, columnId: string, input: ColumnUpdate): Promise<Column>;
  removeColumn(id: string, columnId: string): Promise<void>;
  query(id: string, input: RowsQuery): Promise<RowsPage>;
  addRow(id: string, cells: Cells): Promise<Row>;
  /** Fails with StaleRow (409 stale_row) when someone changed the row since `version`. */
  updateRow(id: string, rowId: string, cells: Cells, version: number): Promise<Row>;
  removeRow(id: string, rowId: string): Promise<void>;
}

/** The failure of a refusal, with the contract's sentence for it. */
export const refused = (status: number, code: TableRefusal) => new ApiFailure(status, { [status]: tableRefusalMessages[code] }, code);

/** 409 stale_row with the row as it is now, so that the page can show it without reading the table again. */
export class StaleRow extends ApiFailure {
  constructor(readonly row: Row) {
    super(409, { 409: tableRefusalMessages.stale_row }, 'stale_row');
  }
}

const messages = {
  400: '內容不符合格式，請檢查後再試一次。',
  403: '你沒有權限做這項變更。這張表的設定或你的身分可能剛改過，請重新整理。',
  404: '找不到這張資料表、欄位或這一列：可能剛被刪除，或你已經沒有權限。',
  413: '這一列的內容太多，請縮短後再試。',
};
const createMessages = {
  ...messages,
  403: '你不能建立這個等級的資料表。',
  404: '找不到這個頻道，或你已經不在裡面。',
};

/** The same failure, with the contract's sentence when it is one of the tables' own refusals. */
function worded(problem: unknown) {
  const code = problem instanceof ApiFailure ? tableRefusal.safeParse(problem.code) : undefined;
  return problem instanceof ApiFailure && code?.success ? refused(problem.status, code.data) : problem;
}

async function send(path: string, body?: object, method?: string, words: Readonly<Record<number, string>> = messages) {
  try {
    return await request(path, body, method, words);
  } catch (problem) {
    throw worded(problem);
  }
}

/** Not through request(): a 409 stale_row also carries the current row, which ApiFailure does not keep. */
async function sendCells(path: string, cells: Cells, version: number) {
  const response = await fetchWithLimits(path, {
    credentials: 'include', cache: 'no-store', method: 'PATCH',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cells, version }),
  });
  if (response.ok) return tableRow.parse(await response.json());
  const stale = response.status === 409 ? tableStaleRowError.safeParse(await response.clone().json().catch(() => null)) : undefined;
  if (stale?.success) throw new StaleRow(stale.data.row);
  throw worded(apiFailure(response.status, messages, await errorCode(response)));
}

export const httpDataTablesApi: DataTablesApi = {
  async list() { return tableList.parse(await send(tableApiPaths.tables)).items; },
  async get(id) { return tableDetail.parse(await send(tableApiPaths.table(id))); },
  async create(input) { return tableDetail.parse(await send(tableApiPaths.tables, input, 'POST', createMessages)); },
  async update(id, input) { return tableDetail.parse(await send(tableApiPaths.table(id), input, 'PATCH')); },
  async addColumn(id, input) { return tableColumn.parse(await send(tableApiPaths.columns(id), input)); },
  async updateColumn(id, columnId, input) {
    return tableColumn.parse(await send(tableApiPaths.column(id, columnId), input, 'PATCH'));
  },
  async removeColumn(id, columnId) { await send(tableApiPaths.column(id, columnId), undefined, 'DELETE'); },
  async query(id, input) { return tableRowsPage.parse(await send(tableApiPaths.query(id), input)); },
  async addRow(id, cells) {
    const row = tableRowList.parse(await send(tableApiPaths.rows(id), { rows: [cells] })).items.at(0);
    if (!row) throw new Error('The new row is missing from the answer');
    return row;
  },
  updateRow: (id, rowId, cells, version) => sendCells(tableApiPaths.row(id, rowId), cells, version),
  async removeRow(id, rowId) { await send(tableApiPaths.row(id, rowId), undefined, 'DELETE'); },
};

// ---- What the screen offers (for showing or hiding controls only; the server decides) ----------------------------

/** `tier` is undefined until the server has said who this is: no controls until then. */
export interface Viewer { userId: string; tier?: Tier | undefined }
/** A channel the person is in. */
export type TableChannel = Pick<Channel, 'id' | 'name' | 'my_role' | 'archived'>;
type Place = Pick<TableSummary, 'scope' | 'owner_id' | 'channel_id'>;

export const canCreate = ({ tier }: Viewer) => tier !== undefined && tier !== 'guest';
/** A company table is changed by its creator and the core tier; other readable tables by everyone but guests. */
export const canWrite = (table: Place, viewer: Viewer) =>
  canCreate(viewer) && (table.scope !== 'tenant' || table.owner_id === viewer.userId || viewer.tier === 'core');
/** Archiving, changing the level and removing a column: the table's creator, an owner of its channel, or the core tier. */
export const canManage = (table: Place, viewer: Viewer, channels: readonly TableChannel[]) =>
  canWrite(table, viewer) && (table.owner_id === viewer.userId || viewer.tier === 'core'
    || (table.scope === 'channel' && channels.some(channel => channel.id === table.channel_id && channel.my_role === 'owner')));

/** The line 「你只能看，不能改。」: only once the server has said who this is, and that person may not change the table. */
export const readsOnly = (table: Place, viewer: Viewer) => viewer.tier !== undefined && !canWrite(table, viewer);

/** Which controls a table page shows. The server checks every change again. */
export const accessOf = (table: Place, viewer: Viewer, channels: readonly TableChannel[]) =>
  ({ write: canWrite(table, viewer), manage: canManage(table, viewer, channels) });

/** Levels up to the person's own; for an existing table (`from`) only the core tier sees lower ones. */
export function levelChoices({ tier }: Viewer, from?: DataLevel): DataLevel[] {
  const highest = dataLevelRank[tier ? tierDataCeiling[tier] : 'public'];
  const lowest = from && tier !== 'core' ? dataLevelRank[from] : 0;
  return dataLevel.options.filter(level => dataLevelRank[level] >= lowest && dataLevelRank[level] <= highest);
}

export interface FilterOp { key: string; label: string; value: boolean }
const emptyOps: FilterOp[] = [{ key: 'empty', label: '是空白', value: false }, { key: 'not_empty', label: '有內容', value: false }];
const equalOps: FilterOp[] = [{ key: 'eq', label: '等於', value: true }, { key: 'neq', label: '不等於', value: true }];
/** The comparisons a column kind takes (apps/api tables.ts filterClause). */
export function filterOps(kind: ColumnKind): FilterOp[] {
  switch (kind) {
    case 'text': case 'url': return [{ key: 'contains', label: '包含', value: true }, ...equalOps, ...emptyOps];
    case 'number': return [...equalOps, { key: 'gt', label: '大於', value: true }, { key: 'lt', label: '小於', value: true }, ...emptyOps];
    case 'date': return [...equalOps, { key: 'gt', label: '晚於', value: true }, { key: 'lt', label: '早於', value: true }, ...emptyOps];
    // A box nobody touched has no value, so 「未勾選」 is "not true", not "false".
    case 'checkbox': return [{ key: 'eq', label: '已勾選', value: false }, { key: 'neq', label: '未勾選', value: false }];
    case 'select': case 'person': return [...equalOps, ...emptyOps];
  }
}

/** The filter to send, or null while its value is missing or not finished. */
export function makeFilter(column: Pick<Column, 'id' | 'kind'>, op: string, value: Cell): RowFilter | null {
  const column_id = column.id;
  if (op === 'empty' || op === 'not_empty') return { column_id, op };
  if ((op === 'eq' || op === 'neq') && column.kind === 'checkbox') return { column_id, op, value: true };
  if (value === null || value === '' || Number.isNaN(value)) return null;
  if (op === 'eq' || op === 'neq') return { column_id, op, value };
  if (op === 'contains' && typeof value === 'string') return { column_id, op, value };
  if ((op === 'gt' || op === 'lt') && typeof value !== 'boolean') return { column_id, op, value };
  return null;
}

/** What a settings form showed as it opened: the table's level then (`seen`), the level its choice started at, and the choices. */
export interface OpenedLevel { seen: DataLevel; level: DataLevel; levels: DataLevel[] }
export function openedLevel(viewer: Viewer, seen: DataLevel): OpenedLevel {
  const levels = levelChoices(viewer, seen);
  return { seen, level: levels.includes(seen) ? seen : levels.at(-1) ?? seen, levels };
}
/** The level part of a save: nothing while the choice is the one shown at opening, else the choice with the level the person saw. */
export const levelUpdate = (opened: OpenedLevel, chosen: DataLevel | ''): Pick<TableUpdate, 'data_level' | 'expected_data_level'> =>
  chosen && chosen !== opened.level ? { data_level: chosen, expected_data_level: opened.seen } : {};

