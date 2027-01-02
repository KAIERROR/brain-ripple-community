import { Hono } from 'hono';
import { sql } from 'kysely';

import { storageUsage, storageUsagePath } from '@brain-ripple/contracts/attachments';

import type { AuthzSync } from './authz-sync.ts';
import { withSession } from './db.ts';
import type { DbSession, openDb } from './db.ts';

type Db = ReturnType<typeof openDb>;

/**
 * Who uses the workspace's room, as files or as document versions, so the core tier can see what fills it. Checked
 * twice: the core tier here (manage_tiers), and br_storage_usage refuses everyone else (migrations 208 and 231). Files in
 * direct messages, with a person or with an agent, are in none of the numbers; used_bytes is the sum of the rows and
 * nothing more.
 */
export function storageUsageRoutes(db: Db, sync: AuthzSync) {
  const routes = new Hono<{ Variables: { session: DbSession } }>();
  routes.get(storageUsagePath.replace(/^\/api/, ''), async (c) => {
    const session = c.get('session');
    c.header('cache-control', 'no-store');
    const usage = await withSession(db, session, async (tx) => {
      await sync.require(tx, session, 'manage_tiers');
      // A name only for someone still in the workspace; the totals come from the database function alone.
      const items = (await sql<{ user_id: string | null; name: string | null; file_bytes: number; version_bytes: number }>`
        select s.user_id, u.name, s.file_bytes::float8 as file_bytes, s.version_bytes::float8 as version_bytes
        from br_storage_usage() s
        left join "member" m on m."organizationId" = ${session.tenantId} and m."userId" = s.user_id
        left join "user" u on u.id = m."userId"
        order by s.file_bytes + s.version_bytes desc, s.user_id nulls last`.execute(tx)).rows;
      const limits = (await sql<{ workspace: number }>`select workspace_bytes::float8 as workspace
        from br_attachment_limit_settings()`.execute(tx)).rows.at(0);
      return {
        workspace_bytes: limits?.workspace ?? 0,
        used_bytes: items.reduce((sum, item) => sum + item.file_bytes + item.version_bytes, 0),
        items,
      };
    });
    return c.json(storageUsage.parse(usage));
  });
  return routes;
}

