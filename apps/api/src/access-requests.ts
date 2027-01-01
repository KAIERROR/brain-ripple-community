import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'kysely';
import {
  accessRequestCreate, accessRequestDecided, accessRequestDecision, accessRequestList, accessRequestListQuery, accessRequestOwn,
  accessRequestReview,
} from '@brain-ripple/contracts/access-requests';
import type { Audit } from './audit-port.ts';
import type { AuthzSync } from './authz-sync.ts';
import { addChannelMember, requirePlainAdd } from './chat.ts';
import { refuseWhileComputerUse } from './computer-use-guard.ts';
import type { DbSession, DbTransaction, openDb } from './db.ts';
import { withSession } from './db.ts';
import { ApiError, readBody } from './http.ts';
import { lockMembership } from './members.ts';
import type { TierChanges } from './members.ts';
import { retryDeadlockOnce } from './message-removal.ts';
import { slidingWindowLimiter } from './rate-limit.ts';
import type { RateLimiter } from './rate-limit.ts';

type Db = ReturnType<typeof openDb>;
type Kind = 'channel' | 'doc';

export interface AccessRequestOptions {
  sync: AuthzSync;
  changes: Pick<TierChanges, 'notify'>;
  /** Changes per person; default 20 a minute. */
  limiter?: RateLimiter;
}

interface OwnRow { id: string; kind: Kind; target_id: string; state: 'open' | 'granted' | 'withdrawn' | 'closed';
  created_at: Date; granted_at: Date | null }
interface ReviewRow { id: string; kind: Kind; target_id: string; target_name: string | null; requested_by: string;
  requester_name: string; created_at: Date }
interface Held { id: string; kind: Kind; target_id: string; requested_by: string }

// Fixed sentences: staff conversations reach an AI model, so no name and no title goes in. The person who asked hears
// only a yes: a no would tell them the channel or document exists.
const askedNotice = '有人申請看你的頻道或文件。';
const grantedNotice = '你申請看的頻道或文件，擁有者已經開給你了。';
const closedMessage = '這筆申請已經結案。';
const changedMessage = '對方現在不能加入或讀取這份資料，這筆申請已關閉。';
const pageSize = 50;

const own = (row: OwnRow) => accessRequestOwn.parse({
  view: 'requester', id: row.id, kind: row.kind, target_id: row.target_id, state: row.state,
  created_at: row.created_at.toISOString(), granted_at: row.granted_at ? row.granted_at.toISOString() : null,
});
const review = (row: ReviewRow) => accessRequestReview.parse({
  view: 'owner', id: row.id, kind: row.kind, target: { id: row.target_id, name: row.target_name ?? '' },
  requester: { id: row.requested_by, name: row.requester_name }, created_at: row.created_at.toISOString(),
});

async function parse<T>(request: Request, schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }) {
  const result = schema.safeParse(await readBody(request));
  if (!result.success) throw new ApiError('BAD_REQUEST');
  return result.data;
}

async function readOwn(tx: DbTransaction, id: string | null, before: string | null) {
  return (await sql<OwnRow>`select id, kind, target_id, state, created_at, granted_at
    from br_my_access_requests(${id}, ${before}, ${pageSize + 1})`.execute(tx)).rows;
}

/** Names come through the caller's own access: an owner reads the channel or document they own. */
async function readToMe(tx: DbTransaction, session: DbSession, id: string | null, before: string | null) {
  return (await sql<ReviewRow>`select r.id, r.kind, r.target_id, r.requested_by, r.created_at, u.name as requester_name,
      coalesce(c.name, d.title) as target_name
    from br_access_requests_to_me(${id}, ${before}, ${pageSize + 1}) r
    join "user" u on u.id = r.requested_by
    left join channels c on r.kind = 'channel' and c.tenant_id = ${session.tenantId} and c.id = r.target_id
    left join kb_docs d on r.kind = 'doc' and d.tenant_id = ${session.tenantId} and d.id = r.target_id
    order by r.created_at desc, r.id desc`.execute(tx)).rows;
}

export function accessRequestRoutes(db: Db, audit: Audit, { sync, changes, limiter }: AccessRequestOptions) {
  const slots = limiter ?? slidingWindowLimiter(20, 60_000);
  const routes = new Hono<{ Variables: { session: DbSession } }>();
  const takeSlot = (session: DbSession) => {
    if (!slots.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
  };
  // No target id in the audit: core members read the audit, and a request for a personal document is not theirs to see.
  const record = (tx: DbTransaction, session: DbSession, action: 'created' | 'granted' | 'declined' | 'withdrawn' | 'void',
    row: { id: string; kind: Kind; requested_by: string }) => audit.record(tx, {
    tenantId: session.tenantId, actorId: session.userId, action: 'access_request.' + action, objectId: row.id,
    metadata: { kind: row.kind, requester_id: row.requested_by },
  });
  const close = async (tx: DbTransaction, id: string, status: 'granted' | 'declined' | 'void') => {
    const done = (await sql<{ ok: boolean }>`select br_close_access_request(${id}, ${status}) as ok`.execute(tx)).rows.at(0)?.ok;
    if (done !== true) throw new ApiError('CONFLICT', closedMessage);
  };

  /** Work for after the commit when there is none. */
  const nothing = () => Promise.resolve();

  /** Adds the person to the channel, or answers false when the owner may not add them now. */
  const grantChannel = async (tx: DbTransaction, session: DbSession, held: Held) => {
    const already = (await sql`select 1 from channel_members where tenant_id = ${session.tenantId}
      and channel_id = ${held.target_id} and user_id = ${held.requested_by}`.execute(tx)).rows.length > 0;
    if (already) return { ok: true, after: nothing };
    try {
      await requirePlainAdd(tx, session, held.target_id, held.requested_by);
    } catch (error) {
      if (error instanceof ApiError) return { ok: false, after: nothing };
      throw error;
    }
    const [status] = await addChannelMember(tx, session, { audit, sync }, held.target_id, held.requested_by, { plain: true });
    if (status !== 201) throw new ApiError('CONFLICT', changedMessage);
    return { ok: true, after: () => sync.flush(session.tenantId, [{ type: 'channel', id: held.target_id }]) };
  };
  /** Like any other share, it waits while the owner's Computer Use may run; the request then stays open. */
  const grantDoc = async (tx: DbTransaction, session: DbSession, held: Held) => {
    await refuseWhileComputerUse(tx, session);
    const answer = (await sql<{ answer: string }>`select br_kb_share_on_request(${held.id}) as answer`.execute(tx)).rows.at(0)?.answer;
    if (answer === 'readable') return { ok: true, after: nothing };
    if (answer !== 'shared') return { ok: false, after: nothing };
    await sync.markPending(tx, session.tenantId, [{ type: 'kb_doc', id: held.target_id }]);
    return { ok: true, after: () => sync.flush(session.tenantId, [{ type: 'kb_doc', id: held.target_id }]) };
  };

  /**
   * Tells the owners of a committed request, in a transaction of its own. The route starts it once the answer is on
   * its way, so the answer takes the same time whether there is somebody to tell or nothing at all. A notice that
   * fails is logged and the request stands; the owner still finds it in their list.
   */
  const tellOwners = (session: DbSession, id: string) => withSession(db, session, async (tx) => {
    const owners = (await sql<{ owner: string }>`select br_access_request_owners(${id}) as owner`.execute(tx)).rows
      .map((owner) => owner.owner).filter((owner) => owner !== session.userId);
    if (owners.length > 0) await changes.notify(tx, session, owners, askedNotice);
  }).catch((error: unknown) => {
    console.error('[access-requests] the owners were not told of a new request:', error instanceof Error ? error.name : 'unknown');
  });

  routes.use('/access-requests/*', async (c, next) => {
    c.header('cache-control', 'no-store');
    await next();
  });
  routes.use('/access-requests', async (c, next) => {
    c.header('cache-control', 'no-store');
    await next();
  });

  routes.post('/access-requests', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const input = await parse(c.req.raw, accessRequestCreate);
    const row = await retryDeadlockOnce(() => withSession(db, session, async (tx) => {
      const id = 'acr_' + randomUUID().replaceAll('-', '');
      const answer = (await sql<{ answer: string }>`select br_request_access(${id}, ${input.kind}, ${input.target_id}) as answer`
        .execute(tx)).rows.at(0)?.answer;
      if (answer === 'forbidden') throw new ApiError('FORBIDDEN');
      if (answer === 'duplicate') throw new ApiError('CONFLICT', '你已經申請過，還在等對方回覆。');
      if (answer === 'limit') throw new ApiError('CONFLICT', '你的申請已達上限（最多 10 筆等待中、24 小時內 10 筆）。');
      if (answer !== 'ok') throw new ApiError('CONFLICT');
      await record(tx, session, 'created', { id, kind: input.kind, requested_by: session.userId });
      return (await readOwn(tx, id, null)).at(0);
    }));
    if (!row) throw new Error('The new access request is not readable');
    setImmediate(() => { void tellOwners(session, row.id); });
    return c.json(own(row), 201);
  });

  routes.get('/access-requests', async (c) => {
    const session = c.get('session');
    const query = accessRequestListQuery.safeParse(c.req.query());
    if (!query.success) throw new ApiError('BAD_REQUEST');
    const { view, before } = query.data;
    const items = await withSession(db, session, async (tx) => {
      // A guest gets the answer of a list that does not exist, as for requests to raise a tier.
      const tier = (await sql<{ tier: string | null }>`select br_tier() as tier`.execute(tx)).rows.at(0)?.tier;
      if (!tier || tier === 'guest') throw new ApiError('NOT_FOUND');
      return view === 'mine'
        ? (await readOwn(tx, null, before ?? null)).map(own)
        : (await readToMe(tx, session, null, before ?? null)).map(review);
    });
    const page = items.slice(0, pageSize);
    return c.json(accessRequestList.parse({ items: page, next_before: items.length > pageSize ? page.at(-1)?.id : null }));
  });

  routes.post('/access-requests/:id/withdraw', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const id = c.req.param('id');
    const row = await withSession(db, session, async (tx) => {
      const before = (await readOwn(tx, id, null)).at(0);
      if (!before) throw new ApiError('NOT_FOUND');
      const answer = (await sql<{ answer: string }>`select br_withdraw_access_request(${id}) as answer`.execute(tx)).rows.at(0)?.answer;
      if (answer === 'missing') throw new ApiError('NOT_FOUND');
      if (answer !== 'ok') throw new ApiError('CONFLICT', closedMessage);
      await record(tx, session, 'withdrawn', { id, kind: before.kind, requested_by: session.userId });
      return (await readOwn(tx, id, null)).at(0);
    });
    if (!row) throw new Error('The withdrawn access request is not readable');
    return c.json(own(row));
  });

  routes.post('/access-requests/:id/decision', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const id = c.req.param('id');
    const { decision } = await parse(c.req.raw, accessRequestDecision);
    const done = await retryDeadlockOnce(() => withSession(db, session, async (tx) => {
      // Locks in this order: membership (tiers stay as read), then the request, then the channel or document.
      await lockMembership(tx, session.tenantId);
      const held = (await sql<Held>`select id, kind, target_id, requested_by from br_hold_access_request(${id})`.execute(tx)).rows.at(0);
      if (!held) throw new ApiError('NOT_FOUND');
      if (decision === 'decline') {
        await close(tx, id, 'declined');
        await record(tx, session, 'declined', held);
        return { state: 'declined' as const, after: nothing };
      }
      const granted = held.kind === 'channel' ? await grantChannel(tx, session, held) : await grantDoc(tx, session, held);
      if (!granted.ok) {
        // Committed before the 409: the facts changed, so nobody should be asked about it again.
        await close(tx, id, 'void');
        await record(tx, session, 'void', held);
        return { state: 'void' as const, after: nothing };
      }
      await close(tx, id, 'granted');
      await record(tx, session, 'granted', held);
      await changes.notify(tx, session, [held.requested_by], grantedNotice);
      return { state: 'granted' as const, after: granted.after };
    }));
    if (done.state === 'void') throw new ApiError('CONFLICT', changedMessage);
    await done.after();
    return c.json(accessRequestDecided.parse({ id, state: done.state }));
  });

  return routes;
}

export const accessRequestSweepRows = (tx: DbTransaction, openDays: number, closedDays: number) =>
  sql<{ id: string; kind: Kind; requested_by: string }>`select id, kind, requested_by
    from br_sweep_access_requests(${openDays}, ${closedDays})`.execute(tx);

