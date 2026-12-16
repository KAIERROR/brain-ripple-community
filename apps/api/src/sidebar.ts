import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'kysely';
import {
  agentConversationList, agentConversationRead, agentFiling, agentFolderCreate, agentFolderList, agentFolderMax, agentFolderOrder, agentFolderRecord,
  agentFolderRefusalMessages, agentFolderRename, defaultFolderNames, defaultPinned, navCategory, sidebarPrefs,
  sidebarPrefsUpdate, systemFolderNames,
} from '@brain-ripple/contracts/sidebar';
import { stripInvisible } from '@brain-ripple/contracts/sidebar';
import type { AgentFolderRefusal, NavCategory } from '@brain-ripple/contracts/sidebar';

import { agentConversations, markConversationRead } from './agent-conversations.ts';
import type { AgentAccess } from './agents.ts';
import { withSession, withSessionReadOnly } from './db.ts';
import type { DbSession, DbTransaction, openDb } from './db.ts';
import { ApiError, readBody } from './http.ts';
import type { RateLimiter } from './rate-limit.ts';

type Db = ReturnType<typeof openDb>;
interface FolderRow { id: string; name: string; system: 'pinned' | 'archived' | null; position: number }

/** A folder refusal (contracts agentFolderRefusal) with its fixed message: 400, or 409 for stale_order. */
export class FolderRefused extends Error {
  readonly refusal: AgentFolderRefusal;
  readonly status: 400 | 409;

  constructor(refusal: AgentFolderRefusal) {
    super(agentFolderRefusalMessages[refusal]);
    this.refusal = refusal;
    this.status = refusal === 'stale_order' ? 409 : 400;
  }
}

export const folderNameKey = (name: string) =>
  stripInvisible(stripInvisible(name).normalize('NFKC').toLowerCase());

export interface SidebarRouteOptions {
  access: AgentAccess;
  limiter: RateLimiter;
  /** Marking an Agent conversation read: opening one sends it, so it has the `read` limit, as channels do. */
  readLimiter: RateLimiter;
}

export function sidebarRoutes(db: Db, { access, limiter, readLimiter }: SidebarRouteOptions) {
  const routes = new Hono<{ Variables: { session: DbSession } }>();
  // A concurrent create or rename can still hit the unique name index: name_taken, never the database error.
  const run = async <T>(session: DbSession, operation: (tx: DbTransaction) => Promise<T>) => {
    try {
      return await withSession(db, session, operation);
    } catch (error) {
      if ((error as { constraint?: string }).constraint === 'agent_folders_name') throw new FolderRefused('name_taken');
      throw error;
    }
  };
  const takeSlot = (session: DbSession) => {
    if (!limiter.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
  };
  // Invalid input is a bare 400: the parser's own text (which may quote the name) never goes back.
  const parse = async <T>(request: Request, schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }) => {
    const result = schema.safeParse(await readBody(request));
    if (!result.success) throw new ApiError('BAD_REQUEST');
    return result.data;
  };
  const param = (value: string | undefined) => {
    if (!value) throw new ApiError('NOT_FOUND');
    return value;
  };

  /** One folder change at a time per person (the 50-folder limit and the order check count rows that a concurrent
   *  transaction may be adding). */
  const lockFolders = (tx: DbTransaction, session: DbSession) =>
    sql`select pg_advisory_xact_lock(hashtextextended(${'agent_folders:' + session.tenantId + ':' + session.userId}, 0))`
      .execute(tx);
  /** 置頂 and 封存 exist for everyone from their first use, after any folders already there. Note: this writes, and
   *  GET /agent-folders calls it, so that GET needs a read-write transaction (withSession, not withSessionReadOnly);
   *  ON CONFLICT DO NOTHING on the one-per-system index makes two first reads at once harmless. */
  const ensureSystem = async (tx: DbTransaction, session: DbSession) => {
    for (const system of ['pinned', 'archived'] as const) {
      const name = systemFolderNames[system];
      await sql`insert into agent_folders (id, tenant_id, user_id, name, name_key, system, position)
        select ${'afd_' + randomUUID()}, ${session.tenantId}, ${session.userId}, ${name}, ${folderNameKey(name)}, ${system},
          coalesce((select max(position) + 1 from agent_folders where tenant_id = ${session.tenantId} and user_id = ${session.userId}), 0)
        on conflict (tenant_id, user_id, system) where system is not null do nothing`.execute(tx);
    }
    const due = await sql`update agent_folders set defaults_made = true where tenant_id = ${session.tenantId}
      and user_id = ${session.userId} and system = 'pinned' and not defaults_made returning id`.execute(tx);
    if (due.rows.length > 0) await seedDefaults(tx, session);
  };
  const seedDefaults = async (tx: DbTransaction, session: DbSession) => {
    const own = (await folders(tx, session)).filter((folder) => !folder.system).length;
    if (own > agentFolderMax - 2) return;
    const usable = await access.usable(tx, session);
    const groups = [
      [defaultFolderNames.personal, usable.filter((agent) => agent.kind === 'personal' && agent.owner_id === session.userId)],
      [defaultFolderNames.team, usable.filter((agent) => agent.kind === 'team')],
    ] as const;
    for (const [name, agents] of groups) {
      const id = 'afd_' + randomUUID();
      const made = await sql`insert into agent_folders (id, tenant_id, user_id, name, name_key, system, position)
        select ${id}, ${session.tenantId}, ${session.userId}, ${name}, ${folderNameKey(name)}, null,
          coalesce((select max(position) + 1 from agent_folders where tenant_id = ${session.tenantId} and user_id = ${session.userId}), 0)
        on conflict (tenant_id, user_id, name_key) do nothing returning id`.execute(tx);
      if (made.rows.length === 0) continue;
      for (const agent of agents) {
        await sql`insert into agent_folder_items (tenant_id, user_id, agent_id, folder_id)
          values (${session.tenantId}, ${session.userId}, ${agent.id}, ${id})
          on conflict (tenant_id, user_id, agent_id) do nothing`.execute(tx);
      }
    }
  };
  const folders = async (tx: DbTransaction, session: DbSession) => (await sql<FolderRow>`select id, name, system, position
    from agent_folders where tenant_id = ${session.tenantId} and user_id = ${session.userId}
    order by position, id`.execute(tx)).rows;
  const folderOf = async (tx: DbTransaction, session: DbSession, id: string) => (await sql<FolderRow>`select id, name, system,
    position from agent_folders where tenant_id = ${session.tenantId} and user_id = ${session.userId} and id = ${id}
    for update`.execute(tx)).rows.at(0);

  /** Every folder in order, each with the agents the caller can see now (most recently filed last). */
  const list = async (tx: DbTransaction, session: DbSession) => {
    await ensureSystem(tx, session);
    const rows = await folders(tx, session);
    const items = (await sql<{ folder_id: string; agent_id: string }>`select folder_id, agent_id from agent_folder_items
      where tenant_id = ${session.tenantId} and user_id = ${session.userId} order by filed_at, agent_id`.execute(tx)).rows;
    const visible = await access.visibleIds(tx, session, items.map((item) => item.agent_id));
    return agentFolderList.parse({
      items: rows.map((row, position) => ({
        id: row.id, name: row.system ? systemFolderNames[row.system] : row.name, system: row.system, position,
        agent_ids: items.filter((item) => item.folder_id === row.id && visible.has(item.agent_id)).map((item) => item.agent_id),
      })),
    });
  };
  const one = async (tx: DbTransaction, session: DbSession, id: string) =>
    agentFolderRecord.parse((await list(tx, session)).items.find((folder) => folder.id === id));

  routes.get('/me/sidebar', async (c) => {
    const session = c.get('session');
    const row = await run(session, async (tx) => (await sql<{ pinned: string[]; updated_at: Date }>`select pinned, updated_at
      from sidebar_prefs where tenant_id = ${session.tenantId} and user_id = ${session.userId}`.execute(tx)).rows.at(0));
    // A category removed since it was saved is dropped.
    const known = (items: readonly string[]) => items.filter((item): item is NavCategory => navCategory.safeParse(item).success);
    return c.json(sidebarPrefs.parse(row
      ? { pinned: known(row.pinned), updated_at: row.updated_at.toISOString() }
      : { pinned: [...defaultPinned], updated_at: null }));
  });

  routes.put('/me/sidebar', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const input = await parse(c.req.raw, sidebarPrefsUpdate);
    const row = await run(session, async (tx) => (await sql<{ pinned: string[]; updated_at: Date }>`insert into sidebar_prefs
      (tenant_id, user_id, pinned) values (${session.tenantId}, ${session.userId}, ${input.pinned})
      on conflict (tenant_id, user_id) do ${input.only_if_unsaved ? sql`nothing` : sql`update set pinned = excluded.pinned,
      updated_at = now()`} returning pinned, updated_at`.execute(tx)).rows.at(0));
    if (!row && input.only_if_unsaved) throw new ApiError('CONFLICT');
    if (!row) throw new ApiError('INTERNAL');
    return c.json(sidebarPrefs.parse({ pinned: row.pinned, updated_at: row.updated_at.toISOString() }));
  });

  routes.get('/agent-folders', async (c) => {
    const session = c.get('session');
    return c.json(await run(session, (tx) => list(tx, session)));
  });

  routes.post('/agent-folders', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const { name } = await parse(c.req.raw, agentFolderCreate);
    const created = await run(session, async (tx) => {
      await lockFolders(tx, session);
      await ensureSystem(tx, session);
      const own = (await folders(tx, session)).filter((row) => row.system === null);
      if (own.length >= agentFolderMax) throw new FolderRefused('too_many');
      const id = 'afd_' + randomUUID();
      // ON CONFLICT on the name: 置頂 and 封存 are taken by the system folders themselves.
      const inserted = await sql`insert into agent_folders (id, tenant_id, user_id, name, name_key, system, position)
        select ${id}, ${session.tenantId}, ${session.userId}, ${name}, ${folderNameKey(name)}, null,
          coalesce((select max(position) + 1 from agent_folders where tenant_id = ${session.tenantId} and user_id = ${session.userId}), 0)
        on conflict (tenant_id, user_id, name_key) do nothing returning id`.execute(tx);
      if (inserted.rows.length === 0) throw new FolderRefused('name_taken');
      return one(tx, session, id);
    });
    return c.json(created, 201);
  });

  routes.patch('/agent-folders/:id', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const id = param(c.req.param('id'));
    const { name } = await parse(c.req.raw, agentFolderRename);
    return c.json(await run(session, async (tx) => {
      const folder = await folderOf(tx, session, id);
      if (!folder) throw new ApiError('NOT_FOUND');
      if (folder.system) throw new FolderRefused('system_folder');
      const clash = (await sql`select 1 from agent_folders where tenant_id = ${session.tenantId} and user_id = ${session.userId}
        and name_key = ${folderNameKey(name)} and id <> ${id}`.execute(tx)).rows.length > 0;
      if (clash) throw new FolderRefused('name_taken');
      await sql`update agent_folders set name = ${name}, name_key = ${folderNameKey(name)}
        where tenant_id = ${session.tenantId} and user_id = ${session.userId} and id = ${id}`.execute(tx);
      return one(tx, session, id);
    }));
  });

  // The agents in it go back to no folder (their rows go with it, ON DELETE CASCADE).
  routes.delete('/agent-folders/:id', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const id = param(c.req.param('id'));
    await run(session, async (tx) => {
      await lockFolders(tx, session);
      const folder = await folderOf(tx, session, id);
      if (!folder) throw new ApiError('NOT_FOUND');
      if (folder.system) throw new FolderRefused('system_folder');
      await sql`delete from agent_folders where tenant_id = ${session.tenantId} and user_id = ${session.userId}
        and id = ${id}`.execute(tx);
    });
    return c.body(null, 204);
  });

  routes.put('/agent-folders/order', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const { folder_ids: order } = await parse(c.req.raw, agentFolderOrder);
    return c.json(await run(session, async (tx) => {
      await lockFolders(tx, session);
      await ensureSystem(tx, session);
      const rows = (await sql<{ id: string }>`select id from agent_folders where tenant_id = ${session.tenantId}
        and user_id = ${session.userId} for update`.execute(tx)).rows;
      const own = new Set(rows.map((row) => row.id));
      if (order.length !== own.size || !order.every((id) => own.has(id))) throw new FolderRefused('stale_order');
      for (const [position, id] of order.entries()) {
        await sql`update agent_folders set position = ${position} where tenant_id = ${session.tenantId}
          and user_id = ${session.userId} and id = ${id}`.execute(tx);
      }
      return list(tx, session);
    }));
  });

  routes.put('/agent-folders/agents/:agentId', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const agentId = param(c.req.param('agentId'));
    const { folder_id: folderId } = await parse(c.req.raw, agentFiling);
    return c.json(await run(session, async (tx) => {
      // 1. Can the caller see this agent? Missing and hidden look the same.
      const found = await access.levelOf(tx, session, agentId);
      if (!found) throw new ApiError('NOT_FOUND');
      // 2. Is the folder theirs? Someone else's and missing look the same (RLS shows neither).
      await ensureSystem(tx, session);
      const folder = await folderOf(tx, session, folderId);
      if (!folder) throw new ApiError('NOT_FOUND');
      if (!folder.system && found.row.kind === 'staff') throw new FolderRefused('staff_folder');
      await sql`insert into agent_folder_items (tenant_id, user_id, agent_id, folder_id)
        values (${session.tenantId}, ${session.userId}, ${agentId}, ${folderId})
        on conflict (tenant_id, user_id, agent_id) do update set folder_id = excluded.folder_id, filed_at = clock_timestamp()`
        .execute(tx);
      return list(tx, session);
    }));
  });

  // Out of its folder; nothing to do is still 204 (the answer is the same whatever the agent is).
  routes.delete('/agent-folders/agents/:agentId', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const agentId = param(c.req.param('agentId'));
    await run(session, (tx) => sql`delete from agent_folder_items where tenant_id = ${session.tenantId}
      and user_id = ${session.userId} and agent_id = ${agentId}`.execute(tx));
    return c.body(null, 204);
  });

  routes.get('/agent-conversations', async (c) => {
    const session = c.get('session');
    return c.json(agentConversationList.parse({
      items: await withSessionReadOnly(db, session, (tx) => agentConversations(tx, session, access)),
    }));
  });

  routes.post('/agent-conversations/:agentId/read', async (c) => {
    const session = c.get('session');
    if (!readLimiter.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
    const agentId = param(c.req.param('agentId'));
    const { message_id: messageId } = await parse(c.req.raw, agentConversationRead);
    return c.json(await run(session, (tx) => markConversationRead(tx, session, access, agentId, messageId)));
  });

  return routes;
}
