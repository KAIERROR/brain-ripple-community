import { z } from 'zod';
import { AgentId, ChannelId, DataColumnId, DataRowId, DataTableId, UserId } from './ids.ts';
import { dataLevel } from './policy.ts';

const tableName = z.string().trim().min(1).max(60);
const description = z.string().max(2_000);
const timestamp = z.iso.datetime({ offset: true });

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
  columns: z.array(tableColumnCreate).max(30),
};

export const tableCreate = z.discriminatedUnion('scope', [
  z.strictObject({ ...tableCreateFields, scope: z.literal('channel'), channel_id: ChannelId }),
  z.strictObject({ ...tableCreateFields, scope: z.enum(['personal', 'tenant']), channel_id: z.null().optional() }),
]);

export const tableUpdate = z.strictObject({
  name: tableName, description, data_level: dataLevel, archived: z.boolean(),
}).partial();

export const tableSummary = z.object({
  id: DataTableId, name: tableName, description, data_level: dataLevel, scope: tableScope,
  channel_id: ChannelId.nullable(), owner_id: UserId, created_by_agent: AgentId.nullable(),
  archived: z.boolean(), created_at: timestamp, updated_at: timestamp,
  column_count: z.int().nonnegative(), row_count: z.int().nonnegative(),
});
export const tableColumn = z.object({
  id: DataColumnId, ...columnFields, kind: tableColumnKind, options: tableColumnOptions.nullable(),
});
export const tableDetail = tableSummary.extend({ columns: z.array(tableColumn) });

export const tableCellValue = z.union([z.string().max(2_000), z.number(), z.boolean(), z.null()]);
export const tableCells = z.record(DataColumnId, tableCellValue);
export const tableRow = z.object({
  id: DataRowId, cells: tableCells, version: z.int().positive(),
  created_by: UserId, updated_by: UserId, created_at: timestamp, updated_at: timestamp,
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
