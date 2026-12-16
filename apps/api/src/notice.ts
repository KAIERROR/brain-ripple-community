import { Hono } from 'hono';
import type { MiddlewareHandler } from 'hono';
import { sql } from 'kysely';

import {
  joinNoticeAccept, joinNoticePaths, joinNoticeRequired, joinNoticeVersion, joinNoticeView,
} from '@brain-ripple/contracts/auth';

import type { DbSession, DbTransaction, openDb } from './db.ts';
import { withSession } from './db.ts';
import { ApiError, readBody } from './http.ts';

export interface NoticeOptions {
  /** Dev fixture only (apps/api/test/desktop-fixture.ts): emails that count as having accepted, so e2e sign-ins of
   *  the fixture people go straight in. Production leaves it unset. */
  preaccepted?: ReadonlySet<string>;
  /** The write gate (auth.ts) is on unless this is false: integration tests of other areas only. */
  gate?: boolean;
}

/** When the caller accepted the current version during their current membership (null = not yet). */
async function acceptedAt(tx: DbTransaction, session: DbSession) {
  return (await sql<{ accepted_at: Date }>`select a.accepted_at from notice_acceptances a
    join "member" m on m."organizationId" = a.tenant_id and m."userId" = a.user_id
    where a.tenant_id = ${session.tenantId} and a.user_id = ${session.userId} and a.version = ${joinNoticeVersion}
      and a.accepted_at >= m."createdAt"
    order by a.accepted_at desc limit 1`.execute(tx)).rows.at(0)?.accepted_at ?? null;
}

async function preaccepted(tx: DbTransaction, session: DbSession, options: NoticeOptions) {
  if (!options.preaccepted?.size) return false;
  const email = (await sql<{ email: string }>`select email from "user" where id = ${session.userId}`.execute(tx))
    .rows.at(0)?.email;
  return email !== undefined && options.preaccepted.has(email);
}

async function view(tx: DbTransaction, session: DbSession, options: NoticeOptions) {
  const at = await acceptedAt(tx, session);
  const accepted = at !== null || await preaccepted(tx, session, options);
  return joinNoticeView.parse({ version: joinNoticeVersion, accepted, accepted_at: at?.toISOString() ?? null });
}

const reads = new Set(['GET', 'HEAD', 'OPTIONS']);
// memberApiPaths.acceptInvitation(id)
const acceptInvitation = /^\/api\/invitations\/[^/]+\/accept$/;
export function noticeExempt(method: string, path: string) {
  return reads.has(method.toUpperCase()) || path === joinNoticePaths.accept
    || path.startsWith('/api/auth/') || acceptInvitation.test(path)
    // Bridge-token and webhook routes: no user session (the Bridge's pairing, /api/bridges, is gated).
    || path.startsWith('/api/bridge/') || path.startsWith('/api/hooks/');
}

export function noticeGate(db: ReturnType<typeof openDb>, resolveSession: (request: Request) => Promise<DbSession | null>,
  options: NoticeOptions = {}): MiddlewareHandler {
  return async (c, next) => {
    if (noticeExempt(c.req.method, c.req.path)) { await next(); return; }
    const session = await resolveSession(c.req.raw);
    if (session && !await withSession(db, session, async (tx) =>
      await acceptedAt(tx, session) !== null || await preaccepted(tx, session, options))) {
      return c.json({ error: { code: joinNoticeRequired, message: '請先閱讀加入時的告知，按「我已了解」。', retryable: false } }, 403);
    }
    await next();
  };
}

export function noticeRoutes(db: ReturnType<typeof openDb>, options: NoticeOptions = {}) {
  const routes = new Hono<{ Variables: { session: DbSession } }>();
  const path = (full: string) => full.replace(/^\/api/, '');
  routes.get(path(joinNoticePaths.notice), async (c) => c.json(await withSession(db, c.get('session'), (tx) => view(tx, c.get('session'), options))));
  routes.post(path(joinNoticePaths.accept), async (c) => {
    const input = joinNoticeAccept.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    // Read on an older page: the text has changed since; it must be read again.
    if (input.data.version !== joinNoticeVersion) throw new ApiError('CONFLICT', '告知內容已更新，請重新閱讀後再按「我已了解」。');
    const session = c.get('session');
    return c.json(await withSession(db, session, async (tx) => {
      if (!await acceptedAt(tx, session)) {
        await sql`insert into notice_acceptances (tenant_id, user_id, version, accepted_at)
          values (${session.tenantId}, ${session.userId}, ${joinNoticeVersion}, clock_timestamp())`.execute(tx);
      }
      return view(tx, session, options);
    }));
  });
  return routes;
}
