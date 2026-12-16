import type { ActionLevel, DataLevel } from '@brain-ripple/contracts/policy';
import { actionLevelRank, dataLevelRank } from '@brain-ripple/contracts/policy';
import type { tableCreate, tableQaInsert, tableQaQuery, tableRowUpdate } from '@brain-ripple/contracts/tables';
import { sql } from 'kysely';
import type { z } from 'zod';
import type { KbAudience } from './kb-answer.ts';
import { withSession } from './db.ts';
import type { DbSession } from './db.ts';
import { ApiError } from './http.ts';
import type { RateLimiter } from './rate-limit.ts';
import { TableRefused, tableStore } from './tables.ts';
import type { AgentWrite, TableRecord, TableRouteOptions } from './tables.ts';

/** What the tools need of a claimed task (kb-routes claimedTask). */
export interface TableTask {
  taskId: string; tenantId: string; originUserId: string; agentId: string;
  /** The task's current data level: what it has read so far. */
  dataLevel: DataLevel;
  actionCeiling: ActionLevel;
  audience: KbAudience | null;
  /** The channel the answer goes to, when there is one. */
  channelId: string | null;
}

const rank = (level: string) => dataLevelRank[level as DataLevel];
/** Members asked at once when checking a channel audience (each is one short read-only transaction). */
const memberBatch = 8;

export function tableTools(options: TableRouteOptions) {
  const store = tableStore(options);
  const { db, limiter, readLimiter } = options;
  const asker = (task: TableTask): DbSession => ({ tenantId: task.tenantId, userId: task.originUserId });

  /**
   * The ids of these tables that the task's audience may read (all of them when the answer goes to the asker only), at
   * the levels given: a table that is at another level when a member's access is read does not count as readable.
   */
  const inAudience = async (task: TableTask, tables: readonly Pick<TableRecord, 'id' | 'data_level'>[]) => {
    const { audience } = task;
    if (!audience) return new Set(tables.map((table) => table.id));
    const levels = new Map(tables.map((table) => [table.id, table.data_level]));
    let keep = tables.filter((table) => rank(table.data_level) <= dataLevelRank[audience.maxLevel]).map((table) => table.id);
    if (!task.channelId || keep.length === 0) return new Set(keep);
    const members = await withSession(db, asker(task), async (tx) => (await sql<{ user_id: string }>`select user_id
      from channel_members where tenant_id = ${task.tenantId} and channel_id = ${task.channelId} order by user_id`
      .execute(tx)).rows.map((row) => row.user_id));
    // Fail closed: a channel whose members the asker cannot list shares nothing.
    if (members.length === 0) return new Set<string>();
    for (let start = 0; start < members.length && keep.length > 0; start += memberBatch) {
      const lists = await Promise.all(members.slice(start, start + memberBatch).map((userId) =>
        withSession(db, { tenantId: task.tenantId, userId }, async (tx) => (await sql<Pick<TableRecord, 'id' | 'data_level'>>`
          select t.id, t.data_level from data_tables t where t.tenant_id = ${task.tenantId} and t.id = any(${keep}::text[])
            and not t.archived and br_dt_can_read(t.tenant_id, t.id)`
          .execute(tx)).rows.filter((row) => row.data_level === levels.get(row.id)).map((row) => row.id))));
      for (const ids of lists) {
        const readable = new Set(ids);
        keep = keep.filter((id) => readable.has(id));
      }
    }
    return new Set(keep);
  };

  /** The table for this task, or the same 404 as a table the asker cannot read. */
  const audienceTable = async (task: TableTask, id: string) => {
    const table = await store.readTable(asker(task), id);
    if (!(await inAudience(task, [table])).has(id)) throw new ApiError('NOT_FOUND');
    return table;
  };

  const needsA2 = (task: TableTask) => {
    if (actionLevelRank[task.actionCeiling] < actionLevelRank.A2) throw new TableRefused('needs_level');
  };
  /** A write into a table whose audience was checked at `level`: at another level by now, it is refused. */
  const writeFor = (task: TableTask, level: string): AgentWrite => ({
    agentId: task.agentId, taskId: task.taskId,
    check: (table) => {
      if (table.data_level !== level) throw new ApiError('CONFLICT');
      if (rank(table.data_level) < dataLevelRank[task.dataLevel]) throw new TableRefused('level_down');
    },
  });

  const take = (limit: RateLimiter, task: TableTask) => {
    if (!limit.take(task.tenantId + ':' + task.originUserId)) throw new ApiError('RATE_LIMITED');
  };

  return {
    /** Called before the body is read, like the asker's own requests. */
    takeRead: (task: TableTask) => { take(readLimiter, task); },
    takeWrite: (task: TableTask) => { take(limiter, task); },

    async list(task: TableTask) {
      const tables = (await store.listTables(asker(task)))
        .filter((table) => rank(table.data_level) <= dataLevelRank[task.dataLevel]);
      const shared = await inAudience(task, tables);
      return tables.filter((table) => shared.has(table.id));
    },

    /** table_query: the caller raises the task to `level` before the rows leave the service. */
    async query(task: TableTask, id: string, input: z.infer<typeof tableQaQuery>) {
      // The audience was checked at one level. If the rows were read at another, both are done again, once.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const table = await audienceTable(task, id);
        const { page, level } = await store.queryRows(asker(task), id, input);
        if (level === table.data_level) return { page, level: level as DataLevel };
      }
      throw new ApiError('CONFLICT');
    },

    /** table_create (A2): at max(asked, the task's level), owned by the asker, created_by_agent the Agent. */
    async create(task: TableTask, input: z.infer<typeof tableCreate>) {
      needsA2(task);
      const level = rank(input.data_level) < dataLevelRank[task.dataLevel] ? task.dataLevel : input.data_level;
      return store.createTable(asker(task), { ...input, data_level: level }, { agentId: task.agentId, taskId: task.taskId });
    },

    /** table_insert (A2): up to 20 rows. The answer holds only the cells sent, so the task is not raised. */
    async insert(task: TableTask, id: string, input: z.infer<typeof tableQaInsert>) {
      needsA2(task);
      const table = await audienceTable(task, id);
      return store.addRows(asker(task), id, input.rows, writeFor(task, table.data_level));
    },

    /**
     * table_update (A2): at the version read. The changed row comes back whole, and stale_row hands back the current
     * one, so both raise the task to the table's level first; when that fails, no row comes back.
     */
    async update(task: TableTask, id: string, rowId: string, input: z.infer<typeof tableRowUpdate>,
      raise: (level: DataLevel) => Promise<void>) {
      needsA2(task);
      const table = await audienceTable(task, id);
      // Also the level of the locked table: writeFor refuses any other.
      const level = table.data_level as DataLevel;
      try {
        const row = await store.updateRow(asker(task), id, rowId, input, writeFor(task, level));
        await raise(level);
        return row;
      } catch (error) {
        if (error instanceof TableRefused && error.row) await raise(level);
        throw error;
      }
    },
  };
}

export type TableTools = ReturnType<typeof tableTools>;
