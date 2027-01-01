import type { ActionLevel, DataLevel } from '@brain-ripple/contracts/policy';
import { actionLevelRank, dataLevelRank } from '@brain-ripple/contracts/policy';
import type { tableCreate, tableQaInsert, tableQaQuery, tableRowUpdate } from '@brain-ripple/contracts/tables';
import { sql } from 'kysely';
import type { z } from 'zod';
import type { KbAudience } from './kb-answer.ts';
import { withSession } from './db.ts';
import type { DbSession, DbTransaction } from './db.ts';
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

/** The task as a write's transaction finds it, locked until that transaction ends (kb-routes lockTask). */
export interface LockedTask extends Pick<TableTask, 'dataLevel' | 'actionCeiling'> {
  /** The task has read something that not the whole company may read (agent_tasks.limited_touched). */
  limited: boolean;
  /** The task may have used files on the asker's computer, or took over from a task that may have (agent_tasks.local_touched). */
  local: boolean;
  /** The task was given words of a run that used files on the asker's computer (agent_tasks.local_notes_read). */
  localNotes: boolean;
  /**
   * Raises the task to the level of a table, in the same transaction; `narrow` also marks it (limited_touched), and so does
   * `fromLocal` (local_notes_read).
   */
  raise: (level: DataLevel, narrow: boolean, fromLocal: boolean) => Promise<void>;
}
/** Locks the task and refuses one that ended, or that this Bridge no longer holds. */
export type LockTask = (tx: DbTransaction) => Promise<LockedTask>;

const rank = (level: string) => dataLevelRank[level as DataLevel];
/**
 * A table that not the whole company reads: a channel's or a person's own. Like a document outside the company space,
 * reading it, its name and its columns included, marks the task.
 */
export const narrowTable = (table: Pick<TableRecord, 'scope'>) => table.scope !== 'tenant';
/** A table that holds words from its writer's own computer: reading its rows or its columns marks the task (local_notes_read). */
const localTable = (table: Pick<TableRecord, 'from_local_notes' | 'name_from_local'>) => table.from_local_notes || table.name_from_local;
/**
 * A task with any of the three marks writes only to the asker's own personal tables, which nobody else can open. A mark
 * does not say who may read what it came from, so a channel never counts.
 */
const refuseWider = (task: Pick<LockedTask, 'limited' | 'local' | 'localNotes'>, scope: string) => {
  if ((task.limited || task.local || task.localNotes) && scope !== 'personal') throw new TableRefused('personal_only');
};
/** Members asked at once when checking a channel audience (each is one short read-only transaction). */
const memberBatch = 8;

export function tableTools(options: TableRouteOptions) {
  const store = tableStore(options);
  const { db, limiter, readLimiter } = options;
  const asker = (task: TableTask): DbSession => ({ tenantId: task.tenantId, userId: task.originUserId });

  /**
   * The ids of these tables that the task's audience may read (all of them when the answer goes to the asker only), at
   * the levels given: a table that is at another level when a member's access is read does not count as readable.
   * In a private channel: what all its members may read. In a public channel, which the whole company reads: also only
   * company-wide tables.
   */
  const inAudience = async (task: TableTask, tables: readonly Pick<TableRecord, 'id' | 'data_level' | 'scope'>[]) => {
    const { audience } = task;
    if (!audience) return new Set(tables.map((table) => table.id));
    const levels = new Map(tables.map((table) => [table.id, table.data_level]));
    let keep = tables.filter((table) => rank(table.data_level) <= dataLevelRank[audience.maxLevel]).map((table) => table.id);
    if (!task.channelId || keep.length === 0) return new Set(keep);
    const { visibility, members } = await withSession(db, asker(task), async (tx) => ({
      visibility: (await sql<{ visibility: string }>`select visibility from channels
        where tenant_id = ${task.tenantId} and id = ${task.channelId}`.execute(tx)).rows.at(0)?.visibility,
      members: (await sql<{ user_id: string }>`select user_id from channel_members
        where tenant_id = ${task.tenantId} and channel_id = ${task.channelId} order by user_id`
        .execute(tx)).rows.map((row) => row.user_id),
    }));
    // Fail closed: a channel whose members the asker cannot list shares nothing.
    if (members.length === 0) return new Set<string>();
    // A channel counts as private only when it says so; every other one gets company-wide tables only.
    if (visibility !== 'private') {
      const companyWide = new Set(tables.filter((table) => table.scope === 'tenant').map((table) => table.id));
      keep = keep.filter((id) => companyWide.has(id));
    }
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

  const needsA2 = (task: Pick<TableTask, 'actionCeiling'>) => {
    if (actionLevelRank[task.actionCeiling] < actionLevelRank.A2) throw new TableRefused('needs_level');
  };
  /**
   * The level of a new table: max(asked, the task's level). Above what the task's audience may see, the same 404 as for
   * a table that cannot be read. Nothing is looked up before that, so it never says whether the name is taken there.
   */
  const newLevel = (task: TableTask, taskLevel: DataLevel, asked: DataLevel) => {
    const level = rank(asked) < rank(taskLevel) ? taskLevel : asked;
    if (task.audience && rank(level) > rank(task.audience.maxLevel)) throw new ApiError('NOT_FOUND');
    return level;
  };
  /**
   * A write: the task was read before the request's body, so it is locked and checked again in the write's transaction.
   * `checkedAt`: the level at which the table's audience was checked; at another level by now, the write is refused.
   * `scope`: of a new table, checked before anything is looked up, so a refusal never says whether a name is taken.
   */
  const writeFor = (task: TableTask, lock: LockTask, checkedAt?: string, scope?: string): AgentWrite => ({
    agentId: task.agentId, taskId: task.taskId,
    begin: async (tx) => {
      const now = await lock(tx);
      needsA2(now);
      if (scope !== undefined) refuseWider(now, scope);
      let written: TableRecord | undefined;
      return {
        local: now.local || now.localNotes,
        newLevel: (asked) => newLevel(task, now.dataLevel, asked),
        check: (table) => {
          if (table.data_level !== checkedAt) throw new ApiError('CONFLICT');
          if (rank(table.data_level) < rank(now.dataLevel)) throw new TableRefused('level_down');
          refuseWider(now, table.scope);
          written = table;
        },
        // The row that goes back is read too: from a narrow table it marks the task, and so it does from one with words from
        // the asker's computer. Without a checked table, both.
        raise: (level) => now.raise(level, written === undefined || narrowTable(written), written === undefined || localTable(written)),
      };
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

    /**
     * table_query: the caller raises the task to `level`, and marks it when the table is `narrow` or holds words from the
     * asker's computer (`local`), before the rows or the columns leave the service.
     */
    async query(task: TableTask, id: string, input: z.infer<typeof tableQaQuery>) {
      // The audience was checked at one level. If the table was read at another, both are done again, once.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const table = await audienceTable(task, id);
        const { page, columns, level, local } = await store.queryRows(asker(task), id, input);
        if (level === table.data_level) {
          return { page: { ...page, columns }, level: level as DataLevel, narrow: narrowTable(table), local };
        }
      }
      throw new ApiError('CONFLICT');
    },

    /** table_create (A2): at max(asked, the task's level), owned by the asker, created_by_agent the Agent. */
    async create(task: TableTask, input: z.infer<typeof tableCreate>, lock: LockTask) {
      needsA2(task);
      // Before the database is asked anything; again in the write's transaction, where the task may be higher.
      newLevel(task, task.dataLevel, input.data_level);
      return store.createTable(asker(task), input, writeFor(task, lock, undefined, input.scope));
    },

    /** table_insert (A2): up to 20 rows. The answer holds only the cells sent, so the task is not raised. */
    async insert(task: TableTask, id: string, input: z.infer<typeof tableQaInsert>, lock: LockTask) {
      needsA2(task);
      const table = await audienceTable(task, id);
      return store.addRows(asker(task), id, input.rows, writeFor(task, lock, table.data_level));
    },

    /**
     * table_update (A2): at the version read. The changed row comes back whole, and stale_row hands back the current
     * one, so both raise the task to the table's level in the write's transaction; when that fails, nothing is
     * written and no row comes back.
     */
    async update(task: TableTask, id: string, rowId: string, input: z.infer<typeof tableRowUpdate>, lock: LockTask) {
      needsA2(task);
      const table = await audienceTable(task, id);
      return store.updateRow(asker(task), id, rowId, input, writeFor(task, lock, table.data_level));
    },
  };
}

export type TableTools = ReturnType<typeof tableTools>;

