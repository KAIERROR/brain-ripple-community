import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { RawBuilder } from 'kysely';
import { DataColumnId, DataRowId, DataTableId, UserId } from '@brain-ripple/contracts';
import {
  tableColumnCreate, tableColumnUpdate, tableCreate, tableDetail, tableList, tableRefusalMessages, tableRow,
  tableRowList, tableRowsCreate, tableRowsPage, tableRowsQuery, tableRowUpdate, tableUpdate,
} from '@brain-ripple/contracts/tables';
import type { TableRefusal } from '@brain-ripple/contracts/tables';
import { dataLevelRank } from '@brain-ripple/contracts/policy';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import { z } from 'zod';
import type { Audit } from './audit-port.ts';
import type { AuthzSync } from './authz-sync.ts';
import { refuseWhileComputerUse } from './computer-use-guard.ts';
import { withSession } from './db.ts';
import type { DbSession, DbTransaction, openDb } from './db.ts';
import { ApiError, readBody } from './http.ts';
import type { RateLimiter } from './rate-limit.ts';

type Db = ReturnType<typeof openDb>;
type TableRowOut = z.infer<typeof tableRow>;
type ColumnKind = z.infer<typeof tableColumnCreate>['kind'];

export interface ColumnDef {
  id: string; name: string; kind: ColumnKind; options: { choices: string[] } | null; position: number; required: boolean;
}

/** A table refusal (contracts tableRefusal) with its fixed message; stale_row carries the current row. */
export class TableRefused extends Error {
  readonly refusal: TableRefusal;
  readonly status: 400 | 403 | 409;
  readonly row: TableRowOut | undefined;

  constructor(refusal: TableRefusal, row?: TableRowOut) {
    super(tableRefusalMessages[refusal]);
    this.refusal = refusal;
    this.status = refusal === 'invalid_cells' || refusal === 'invalid_filter' ? 400
      : refusal === 'needs_level' || refusal === 'level_down' || refusal === 'personal_only' || refusal === 'people_looked_up' ? 403 : 409;
    this.row = row;
  }
}

const isoDate = z.iso.date();
const textKinds: ReadonlySet<ColumnKind> = new Set(['text', 'url', 'select', 'person']);

const httpUrl = (value: string) => {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
};

/** Checks cells against the table's columns. create: every required column needs a value and null cells are dropped;
 *  update: only the given keys, and null clears a cell unless the column is required. Returns the person ids to check
 *  against the company, or null when a cell does not fit. Pure, so the unit tests cover every kind. */
export function checkCells(cells: Readonly<Record<string, unknown>>, columns: readonly ColumnDef[], mode: 'create' | 'update') {
  const byId = new Map(columns.map((column) => [column.id, column]));
  const kept: Record<string, string | number | boolean | null> = {};
  const persons = new Set<string>();
  for (const [key, value] of Object.entries(cells)) {
    const column = byId.get(key);
    if (!column) return null;
    if (value === null || value === '') {
      if (column.required) return null;
      if (mode === 'update') kept[key] = null;
      continue;
    }
    const fits = column.kind === 'number' ? typeof value === 'number' && Number.isFinite(value)
      : column.kind === 'checkbox' ? typeof value === 'boolean'
      : typeof value !== 'string' || value.length > 2_000 ? false
      : column.kind === 'date' ? isoDate.safeParse(value).success
      : column.kind === 'select' ? (column.options?.choices ?? []).includes(value)
      : column.kind === 'person' ? UserId.safeParse(value).success
      : column.kind === 'url' ? httpUrl(value)
      : true;
    if (!fits) return null;
    if (column.kind === 'person') persons.add(value as string);
    kept[key] = value as string | number | boolean;
  }
  if (mode === 'create' && columns.some((column) => column.required && !(column.id in kept))) return null;
  return { cells: kept, persons: [...persons] };
}

/** The where clause of one filter, or null when the op does not fit the column kind (or the value its type). */
export function filterClause(filter: z.infer<typeof tableRowsQuery>['filters'][number], kind: ColumnKind): RawBuilder<unknown> | null {
  const cell = sql`(cells -> ${filter.column_id}::text)`;
  const text = sql`(cells ->> ${filter.column_id}::text)`;
  switch (filter.op) {
    case 'empty': return sql`coalesce(${text}, '') = ''`;
    case 'not_empty': return sql`coalesce(${text}, '') <> ''`;
    case 'eq':
      return filter.value === null || filter.value === '' ? sql`coalesce(${text}, '') = ''`
        : sql`${cell} = ${JSON.stringify(filter.value)}::jsonb`;
    case 'neq':
      return filter.value === null || filter.value === '' ? sql`coalesce(${text}, '') <> ''`
        : sql`${cell} is distinct from ${JSON.stringify(filter.value)}::jsonb`;
    case 'contains':
      // strpos, not LIKE: %, _ and \ in the value are plain characters.
      return textKinds.has(kind) ? sql`strpos(lower(coalesce(${text}, '')), lower(${filter.value}::text)) > 0` : null;
    case 'gt':
    case 'lt': {
      const op = filter.op === 'gt' ? sql`>` : sql`<`;
      if (kind === 'number' && typeof filter.value === 'number') {
        return sql`jsonb_typeof(${cell}) = 'number' and ${text}::numeric ${op} ${filter.value}::numeric`;
      }
      // Dates are stored as checked YYYY-MM-DD strings, so text order is date order.
      if (kind === 'date' && typeof filter.value === 'string') {
        return sql`jsonb_typeof(${cell}) = 'string' and ${text} ${op} ${filter.value}::text`;
      }
      return null;
    }
  }
}

function sortKey(columnId: string, kind: ColumnKind): RawBuilder<unknown> {
  const cell = sql`(cells -> ${columnId}::text)`;
  const text = sql`(cells ->> ${columnId}::text)`;
  if (kind === 'number') return sql`case when jsonb_typeof(${cell}) = 'number' then ${text}::numeric end`;
  if (kind === 'checkbox') return sql`case when jsonb_typeof(${cell}) = 'boolean' then ${text}::boolean end`;
  return text;
}

const cursorBody = z.strictObject({ o: z.int().min(0).max(5_000) });
const encodeCursor = (offset: number) => Buffer.from(JSON.stringify({ o: offset })).toString('base64url');
const decodeCursor = (cursor: string | undefined) => {
  if (cursor === undefined) return 0;
  try {
    const parsed = cursorBody.safeParse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    if (parsed.success) return parsed.data.o;
  } catch { /* falls through to the refusal */ }
  throw new ApiError('BAD_REQUEST');
};

const iso = (value: unknown) => (value instanceof Date ? value : new Date(String(value))).toISOString();

export interface TableRecord {
  id: string; name: string; description: string; data_level: string; scope: string; channel_id: string | null;
  owner_id: string; by_agent: boolean; archived: boolean; created_at: Date; updated_at: Date;
  column_count: number; row_count: number; writable: boolean;
  /** Words from the asker's own computer (migration 197): in the table at all, and in its name, description and columns. */
  from_local_notes: boolean; name_from_local: boolean;
}

// by_agent, not the agent's id: someone who reads a table or a row must not learn the id of another person's agent.
const tableFields = sql`t.id, t.name, t.description, t.data_level, t.scope, t.channel_id, t.owner_id,
  t.created_by_agent is not null as by_agent, t.archived, t.created_at, t.updated_at, t.column_count, t.row_count,
  t.from_local_notes, t.name_from_local`;
const rowFields = sql`id, cells, version, created_by, updated_by, created_at, updated_at,
  updated_by_agent is not null as by_agent`;

export const tableSummaryOf = (table: TableRecord) => ({
  id: table.id, name: table.name, description: table.description, data_level: table.data_level, scope: table.scope,
  channel_id: table.channel_id, owner_id: table.owner_id, by_agent: table.by_agent,
  archived: table.archived, created_at: iso(table.created_at), updated_at: iso(table.updated_at),
  column_count: table.column_count, row_count: table.row_count,
});
const rowOut = (row: Record<string, unknown>): TableRowOut => tableRow.parse({
  id: row.id, cells: row.cells, version: Number(row.version), created_by: row.created_by, updated_by: row.updated_by,
  created_at: iso(row.created_at), updated_at: iso(row.updated_at), by_agent: row.by_agent,
});

/** The refusal behind a database error the routes expect, or the error itself. */
function refusalOf(error: unknown): unknown {
  const pg = error as { code?: string; constraint?: string; message?: string };
  if (pg.code === '23505' && pg.constraint === 'data_tables_active_name') return new TableRefused('name_taken');
  if (pg.code === '23505' && pg.constraint === 'data_table_columns_name') return new TableRefused('column_name_taken');
  if (pg.code === '23514' && (pg.message === 'too_many_tables' || pg.message === 'table_full'
    || pg.message === 'table_columns_full')) return new TableRefused(pg.message);
  // 16 KB per row (129 CHECK on cells).
  if (pg.code === '23514' && pg.constraint === 'data_table_rows_cells_check') return new ApiError('PAYLOAD_TOO_LARGE');
  // The triggers and the insert policy: lowering a level without core, a level above the writer's tier, a guest, and a
  // channel member who archives, changes the level or removes a column of a table they may not manage (162).
  if (pg.code === '42501') return new ApiError('FORBIDDEN');
  return error;
}

// Invalid input is a bare 400: the parser's text (which can quote a cell) never goes back.
export const parseBody = async <T>(request: Request,
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }) => {
  const result = schema.safeParse(await readBody(request));
  if (!result.success) throw new ApiError('BAD_REQUEST');
  return result.data;
};
/** A malformed id is the same 404 as one that does not exist. */
export const idParam = (schema: z.ZodType<string>, value: string | undefined) => {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ApiError('NOT_FOUND');
  return parsed.data;
};

export interface TableStoreOptions { db: Db; audit: Audit; sync: AuthzSync }
export interface TableRouteOptions extends TableStoreOptions {
  /** Every change, per person: the write limit that messages, decisions and work already use. */
  limiter: RateLimiter;
  /** The list, one table and its rows, per person. */
  readLimiter: RateLimiter;
}

/** An Agent's write through its task: who to name in the audit, and how it starts. */
export interface AgentWrite {
  agentId: string; taskId: string;
  /** First in the write's transaction, before any table: locks the task and checks it as it is now. */
  begin: (tx: DbTransaction) => Promise<BegunWrite>;
}
/** What holds for the rest of the write's transaction, with the task locked. */
export interface BegunWrite {
  /** The task may have words from the asker's own computer, so what it writes marks the table (migration 197). */
  local: boolean;
  /** The level of a new table for which `asked` was asked. */
  newLevel: (asked: DataLevel) => DataLevel;
  /** Runs on the locked table record, before anything changes. */
  check: (table: TableRecord) => void;
  /** Raises the task to the level of a whole row that goes back, in the same transaction. */
  raise: (level: DataLevel) => Promise<void>;
}
type CreateInput = z.infer<typeof tableCreate>;

/** The reads and writes the people's routes and the Agent tools share: one set of checks for both. */
export function tableStore({ db, audit, sync }: TableStoreOptions) {
  const run = async <T>(session: DbSession, operation: (tx: DbTransaction) => Promise<T>) => {
    try {
      return await withSession(db, session, operation);
    } catch (error) {
      throw refusalOf(error);
    }
  };
  // Pushes the new level or scope to OpenFGA. The row is already marked pending in the same transaction (129
  // trigger), so a failure here only delays it to the next reconcile; the change itself is committed.
  const push = (session: DbSession, id: string) =>
    sync.flush(session.tenantId, [{ type: 'data_table', id }]).catch(() => undefined);
  const record = (tx: DbTransaction, session: DbSession, action: string, objectId: string, metadata: Record<string, unknown>) =>
    audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action, objectId, metadata });

  const byAgent = (agent: AgentWrite | undefined) => agent ? { agent_id: agent.agentId, task_id: agent.taskId } : {};

  /** The table if the caller can read it and it is not archived; otherwise 404. */
  const readable = async (tx: DbTransaction, session: DbSession, id: string, forUpdate = false) => {
    const table = (await sql<TableRecord>`select ${tableFields}, br_dt_can_write(t.tenant_id, t.id) as writable
      from data_tables t where t.tenant_id = ${session.tenantId} and t.id = ${id} and not t.archived
      ${forUpdate ? sql`for update` : sql``}`.execute(tx)).rows.at(0);
    if (!table) throw new ApiError('NOT_FOUND');
    return table;
  };
  // Read first, then lock: FOR UPDATE also applies the UPDATE policy, which hides a table the caller may only read,
  // and that is 403 (it can read it), not 404.
  const writable = async (tx: DbTransaction, session: DbSession, id: string, forUpdate = false) => {
    const table = await readable(tx, session, id);
    if (!table.writable) throw new ApiError('FORBIDDEN');
    return forUpdate ? readable(tx, session, id, true) : table;
  };
  const columnsOf = async (tx: DbTransaction, session: DbSession, tableId: string) =>
    (await sql<ColumnDef>`select id, name, kind, options, position, required from data_table_columns
      where tenant_id = ${session.tenantId} and table_id = ${tableId} order by position, id`.execute(tx)).rows;
  const detail = (table: TableRecord, columns: readonly ColumnDef[]) =>
    tableDetail.parse({ ...tableSummaryOf(table), columns: columns.map((column) => ({ ...column, options: column.options ?? null })) });
  /** Person cells take people of this company only (spec 2). */
  const checkPeople = async (tx: DbTransaction, session: DbSession, persons: readonly string[]) => {
    const wanted = [...new Set(persons)];
    if (wanted.length === 0) return;
    const found = (await sql<{ userId: string }>`select distinct "userId" from "member"
      where "organizationId" = ${session.tenantId} and "userId" = any(${wanted}::text[])`.execute(tx)).rows;
    if (found.length !== wanted.length) throw new TableRefused('invalid_cells');
  };
  /** The task wrote on the table, which its transaction holds locked: the table keeps the mark of the task. */
  const markLocal = async (tx: DbTransaction, session: DbSession, id: string, write: BegunWrite | undefined) => {
    if (write?.local) await sql`update data_tables set from_local_notes = true
      where tenant_id = ${session.tenantId} and id = ${id} and not from_local_notes`.execute(tx);
  };
  const cellsOrRefuse = (cells: Record<string, unknown>, columns: readonly ColumnDef[], mode: 'create' | 'update') => {
    const checked = checkCells(cells, columns, mode);
    if (!checked) throw new TableRefused('invalid_cells');
    return checked;
  };

  const listTables = (session: DbSession) => run(session, async (tx) => (await sql<TableRecord>`select ${tableFields},
      false as writable from data_tables t where t.tenant_id = ${session.tenantId} and not t.archived
        and br_dt_can_read(t.tenant_id, t.id)
      order by lower(t.name), t.id`.execute(tx)).rows);

  const readTable = (session: DbSession, id: string) => run(session, (tx) => readable(tx, session, id));

  /** A new table with its columns, owned by the session's person (the 129 trigger stamps owner_id). */
  const createTable = async (session: DbSession, input: CreateInput, agent?: AgentWrite) => {
    const id = 'dt_' + randomUUID();
    const created = await run(session, async (tx) => {
      const write = await agent?.begin(tx);
      const level = write?.newLevel(input.data_level) ?? input.data_level;
      if (input.scope === 'channel'
        && (await sql<{ role: string | null }>`select br_channel_role(${session.tenantId}, ${input.channel_id}) as role`
          .execute(tx)).rows[0]?.role == null) throw new ApiError('NOT_FOUND');
      const local = write?.local ?? false;
      await sql`insert into data_tables (tenant_id, id, name, description, data_level, scope, channel_id, created_by_agent,
          from_local_notes, name_from_local)
        values (${session.tenantId}, ${id}, ${input.name}, ${input.description ?? ''}, ${level},
          ${input.scope}, ${input.scope === 'channel' ? input.channel_id : null}, ${agent?.agentId ?? null},
          ${local}, ${local})`.execute(tx);
      for (const column of input.columns) {
        await sql`insert into data_table_columns (tenant_id, table_id, id, name, kind, options, position, required)
          values (${session.tenantId}, ${id}, ${'dc_' + randomUUID()}, ${column.name}, ${column.kind},
            ${column.kind === 'select' ? JSON.stringify(column.options) : null}::jsonb, ${column.position},
            ${column.required})`.execute(tx);
      }
      await record(tx, session, 'table.created', id, {
        scope: input.scope, channel_id: input.scope === 'channel' ? input.channel_id : null,
        data_level: level, columns: input.columns.length, ...byAgent(agent),
      });
      return detail(await readable(tx, session, id), await columnsOf(tx, session, id));
    });
    await push(session, id);
    return created;
  };

  /** One page of rows by bound filters and a sort on one of the table's columns, the columns, and the level of both. */
  const queryRows = (session: DbSession, id: string, input: z.infer<typeof tableRowsQuery>) => {
    const offset = decodeCursor(input.cursor);
    return run(session, async (tx) => {
      await readable(tx, session, id);
      // Each statement sees the table as it is when it starts, so each reads the level next to what it returns.
      const levelNow = sql`(select t.data_level from data_tables t
        where t.tenant_id = ${session.tenantId} and t.id = ${id} and not t.archived) as level_now`;
      // The same for its mark: a run may add a row with words from the asker's computer in between.
      const localNow = sql`(select t.from_local_notes or t.name_from_local from data_tables t
        where t.tenant_id = ${session.tenantId} and t.id = ${id} and not t.archived) as local_now`;
      const described = (await sql<{ columns: ColumnDef[]; level_now: string | null; local_now: boolean | null }>`
          select ${levelNow}, ${localNow},
          coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'kind', c.kind, 'options', c.options,
            'position', c.position, 'required', c.required) order by c.position, c.id) from data_table_columns c
            where c.tenant_id = ${session.tenantId} and c.table_id = ${id}), '[]'::jsonb) as columns`.execute(tx)).rows.at(0);
      const columns = described?.columns ?? [];
      const kinds = new Map(columns.map((column) => [column.id, column.kind]));
      const where: RawBuilder<unknown>[] = [sql`tenant_id = ${session.tenantId}`, sql`table_id = ${id}`];
      for (const filter of input.filters) {
        const kind = kinds.get(filter.column_id);
        const clause = kind && filterClause(filter, kind);
        if (!clause) throw new TableRefused('invalid_filter');
        where.push(clause);
      }
      let order = sql`created_at asc, id asc`;
      if (input.sort) {
        const kind = kinds.get(input.sort.column_id);
        if (!kind) throw new TableRefused('invalid_filter');
        const direction = input.sort.direction === 'desc' ? sql`desc` : sql`asc`;
        order = sql`${sortKey(input.sort.column_id, kind)} ${direction} nulls last, id asc`;
      }
      const condition = sql.join(where, sql` and `);
      const counted = (await sql<{ total: string; level_now: string | null; local_now: boolean | null }>`
        select count(*) as total, ${levelNow}, ${localNow} from data_table_rows where ${condition}`.execute(tx)).rows.at(0);
      const rows = (await sql<Record<string, unknown>>`select ${rowFields}, ${levelNow}, ${localNow}
        from data_table_rows where ${condition}
        order by ${order} limit ${input.limit + 1} offset ${offset}`.execute(tx)).rows;
      const more = rows.length > input.limit;
      const level = described?.level_now ?? null;
      return {
        page: tableRowsPage.parse({
          items: rows.slice(0, input.limit).map(rowOut), next_cursor: more ? encodeCursor(offset + input.limit) : null,
          total: Number(counted?.total ?? 0),
        }),
        columns,
        /** null: the columns, the count and the rows were not read at one level. */
        level: counted?.level_now === level && rows.every((row) => row.level_now === level) ? level : null,
        /** The table had its mark when the columns, the count or the rows were read. */
        local: [described, counted, ...rows].some((read) => read?.local_now === true),
      };
    });
  };

  /** New rows in one insert; agent: an Agent's write, checked on the locked table and audited without cells. */
  const addRows = (session: DbSession, id: string, rows: readonly Record<string, unknown>[], agent?: AgentWrite) =>
    run(session, async (tx) => {
      const write = await agent?.begin(tx);
      // An Agent's write locks the table, so its level cannot change between the check and the write.
      const table = await writable(tx, session, id, Boolean(agent));
      write?.check(table);
      const columns = await columnsOf(tx, session, id);
      const checked = rows.map((cells) => cellsOrRefuse(cells, columns, 'create'));
      await checkPeople(tx, session, [...new Set(checked.flatMap((row) => row.persons))]);
      const values = checked.map((row) =>
        sql`(${session.tenantId}, ${id}, ${'drw_' + randomUUID()}, ${JSON.stringify(row.cells)}::jsonb, ${agent?.agentId ?? null})`);
      const added = (await sql<Record<string, unknown>>`insert into data_table_rows (tenant_id, table_id, id, cells, updated_by_agent)
        values ${sql.join(values)} returning ${rowFields}`.execute(tx)).rows.map(rowOut);
      await markLocal(tx, session, id, write);
      if (agent) await record(tx, session, 'table.rows_added', id, { rows: added.length, ...byAgent(agent) });
      return added;
    });

  /** Cells merged into one row at the version the writer read; at an old version nothing changes: `stale`, the current row. */
  const changeRow = async (tx: DbTransaction, session: DbSession, id: string, rowId: string,
    input: z.infer<typeof tableRowUpdate>, agent?: AgentWrite) => {
    const write = await agent?.begin(tx);
    const table = await writable(tx, session, id, Boolean(agent));
    write?.check(table);
    // Either way a whole row goes back, so the task is raised here: if that fails, nothing is written or handed out.
    const answer = async (row: Record<string, unknown>, stale: boolean) => {
      await write?.raise(table.data_level as DataLevel);
      return { row: rowOut(row), stale };
    };
    const checked = cellsOrRefuse(input.cells, await columnsOf(tx, session, id), 'update');
    await checkPeople(tx, session, checked.persons);
    // Every write sets the label: the claimed task's agent, or null, which clears an agent's earlier one.
    // version in the WHERE: of two writers holding the same version, the second waits for the first's row lock,
    // then finds the new version and changes nothing (stale_row).
    const updated = (await sql<Record<string, unknown>>`update data_table_rows
        set cells = jsonb_strip_nulls(cells || ${JSON.stringify(checked.cells)}::jsonb),
          updated_by_agent = ${agent?.agentId ?? null}
      where tenant_id = ${session.tenantId} and table_id = ${id} and id = ${rowId} and version = ${input.version}
      returning ${rowFields}`.execute(tx)).rows.at(0);
    if (updated) {
      await markLocal(tx, session, id, write);
      if (agent) await record(tx, session, 'table.row_updated', id, { row_id: rowId, ...byAgent(agent) });
      return answer(updated, false);
    }
    const current = (await sql<Record<string, unknown>>`select ${rowFields} from data_table_rows
      where tenant_id = ${session.tenantId} and table_id = ${id} and id = ${rowId}`.execute(tx)).rows.at(0);
    if (!current) throw new ApiError('NOT_FOUND');
    return answer(current, true);
  };

  /** One changed row; an old version is stale_row with the current row. */
  const updateRow = async (session: DbSession, id: string, rowId: string, input: z.infer<typeof tableRowUpdate>,
    agent?: AgentWrite) => {
    const { row, stale } = await run(session, (tx) => changeRow(tx, session, id, rowId, input, agent));
    // Thrown after the commit, so a raise for the row that goes back stays.
    if (stale) throw new TableRefused('stale_row', row);
    return row;
  };

  return {
    run, push, record, readable, writable, columnsOf, detail, checkPeople,
    listTables, readTable, createTable, queryRows, addRows, updateRow,
  };
}

export function tableRoutes(options: TableRouteOptions) {
  const store = tableStore(options);
  const { run, push, record, readable, writable, columnsOf, detail } = store;
  const { limiter, readLimiter } = options;
  const routes = new Hono<{ Variables: { session: DbSession } }>();
  const take = (limit: RateLimiter, session: DbSession) => {
    if (!limit.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
  };

  routes.get('/tables', async (c) => {
    const session = c.get('session');
    take(readLimiter, session);
    const items = await store.listTables(session);
    return c.json(tableList.parse({ items: items.map(tableSummaryOf) }));
  });

  routes.post('/tables', async (c) => {
    const session = c.get('session');
    take(limiter, session);
    return c.json(await store.createTable(session, await parseBody(c.req.raw, tableCreate)), 201);
  });

  routes.get('/tables/:id', async (c) => {
    const session = c.get('session');
    take(readLimiter, session);
    const id = idParam(DataTableId, c.req.param('id'));
    return c.json(await run(session, async (tx) => detail(await readable(tx, session, id), await columnsOf(tx, session, id))));
  });

  routes.patch('/tables/:id', async (c) => {
    const session = c.get('session');
    take(limiter, session);
    const id = idParam(DataTableId, c.req.param('id'));
    const input = await parseBody(c.req.raw, tableUpdate);
    const { table, pushed } = await run(session, async (tx) => {
      const before = await writable(tx, session, id, true);
      // With the table locked, so a concurrent edit is either seen here or waits for this one.
      if (input.expected_data_level !== undefined && input.expected_data_level !== before.data_level) {
        throw new TableRefused('level_changed');
      }
      // A lower level lets more Agents read the table, so it waits while Computer Use may run; a higher one does not.
      if (input.data_level && dataLevelRank[input.data_level] < dataLevelRank[before.data_level as DataLevel]) {
        await refuseWhileComputerUse(tx, session);
      }
      const columns = await columnsOf(tx, session, id);
      const after = (await sql<TableRecord>`update data_tables t set
          name = ${input.name ?? before.name}, description = ${input.description ?? before.description},
          data_level = ${input.data_level ?? before.data_level}, archived = ${input.archived ?? false}
        where t.tenant_id = ${session.tenantId} and t.id = ${id}
        returning ${tableFields}, true as writable`.execute(tx)).rows.at(0);
      if (!after) throw new ApiError('NOT_FOUND');
      const leveled = after.data_level !== before.data_level;
      if (after.name !== before.name) await record(tx, session, 'table.renamed', id, {});
      if (leveled) await record(tx, session, 'table.level_changed', id, { from: before.data_level, to: after.data_level });
      if (after.archived) await record(tx, session, 'table.archived', id, {});
      return { table: detail(after, columns), pushed: leveled || after.archived };
    });
    if (pushed) await push(session, id);
    return c.json(table);
  });

  routes.post('/tables/:id/columns', async (c) => {
    const session = c.get('session');
    take(limiter, session);
    const id = idParam(DataTableId, c.req.param('id'));
    const input = await parseBody(c.req.raw, tableColumnCreate);
    const columnId = 'dc_' + randomUUID();
    const column = await run(session, async (tx) => {
      await writable(tx, session, id, true);
      await sql`insert into data_table_columns (tenant_id, table_id, id, name, kind, options, position, required)
        values (${session.tenantId}, ${id}, ${columnId}, ${input.name}, ${input.kind},
          ${input.kind === 'select' ? JSON.stringify(input.options) : null}::jsonb, ${input.position},
          ${input.required})`.execute(tx);
      await record(tx, session, 'table.column_added', id, { column_id: columnId, kind: input.kind });
      return (await columnsOf(tx, session, id)).find((item) => item.id === columnId);
    });
    return c.json({ ...column, options: column?.options ?? null }, 201);
  });

  routes.patch('/tables/:id/columns/:colId', async (c) => {
    const session = c.get('session');
    take(limiter, session);
    const id = idParam(DataTableId, c.req.param('id'));
    const columnId = idParam(DataColumnId, c.req.param('colId'));
    const input = await parseBody(c.req.raw, tableColumnUpdate);
    const column = await run(session, async (tx) => {
      await writable(tx, session, id, true);
      const before = (await columnsOf(tx, session, id)).find((item) => item.id === columnId);
      if (!before) throw new ApiError('NOT_FOUND');
      const kind = input.kind ?? before.kind;
      if (kind !== before.kind && (await sql`select 1 from data_table_rows where tenant_id = ${session.tenantId}
          and table_id = ${id} and coalesce(cells ->> ${columnId}::text, '') <> '' limit 1`.execute(tx)).rows.length > 0) {
        throw new TableRefused('column_not_empty');
      }
      const options = kind === 'select' ? (input.options === undefined ? before.options : input.options) : null;
      if ((kind === 'select') !== (options !== null) || (kind !== 'select' && input.options)) throw new ApiError('BAD_REQUEST');
      await sql`update data_table_columns set name = ${input.name ?? before.name}, kind = ${kind},
          options = ${options === null ? null : JSON.stringify(options)}::jsonb,
          position = ${input.position ?? before.position}, required = ${input.required ?? before.required}
        where tenant_id = ${session.tenantId} and table_id = ${id} and id = ${columnId}`.execute(tx);
      await record(tx, session, 'table.column_updated', id, { column_id: columnId, fields: Object.keys(input).sort() });
      return (await columnsOf(tx, session, id)).find((item) => item.id === columnId);
    });
    return c.json({ ...column, options: column?.options ?? null });
  });

  routes.delete('/tables/:id/columns/:colId', async (c) => {
    const session = c.get('session');
    take(limiter, session);
    const id = idParam(DataTableId, c.req.param('id'));
    const columnId = idParam(DataColumnId, c.req.param('colId'));
    await run(session, async (tx) => {
      await writable(tx, session, id, true);
      // 129's trigger takes the key out of every row's cells.
      const removed = await sql`delete from data_table_columns where tenant_id = ${session.tenantId}
        and table_id = ${id} and id = ${columnId} returning id`.execute(tx);
      if (removed.rows.length === 0) throw new ApiError('NOT_FOUND');
      await record(tx, session, 'table.column_removed', id, { column_id: columnId });
    });
    return c.body(null, 204);
  });

  routes.post('/tables/:id/rows/query', async (c) => {
    const session = c.get('session');
    take(readLimiter, session);
    const id = idParam(DataTableId, c.req.param('id'));
    return c.json((await store.queryRows(session, id, await parseBody(c.req.raw, tableRowsQuery))).page);
  });

  routes.post('/tables/:id/rows', async (c) => {
    const session = c.get('session');
    take(limiter, session);
    const id = idParam(DataTableId, c.req.param('id'));
    const input = await parseBody(c.req.raw, tableRowsCreate);
    return c.json(tableRowList.parse({ items: await store.addRows(session, id, input.rows) }), 201);
  });

  routes.patch('/tables/:id/rows/:rowId', async (c) => {
    const session = c.get('session');
    take(limiter, session);
    const id = idParam(DataTableId, c.req.param('id'));
    const rowId = idParam(DataRowId, c.req.param('rowId'));
    const input = await parseBody(c.req.raw, tableRowUpdate);
    return c.json(await store.updateRow(session, id, rowId, input));
  });

  routes.delete('/tables/:id/rows/:rowId', async (c) => {
    const session = c.get('session');
    take(limiter, session);
    const id = idParam(DataTableId, c.req.param('id'));
    const rowId = idParam(DataRowId, c.req.param('rowId'));
    await run(session, async (tx) => {
      await writable(tx, session, id);
      const removed = await sql`delete from data_table_rows where tenant_id = ${session.tenantId} and table_id = ${id}
        and id = ${rowId} returning id`.execute(tx);
      if (removed.rows.length === 0) throw new ApiError('NOT_FOUND');
    });
    return c.body(null, 204);
  });

  return routes;
}

