import { Hono } from 'hono';
import { sql } from 'kysely';
import {
  refSearchMax, refSearchQuery, refSearchResult, refShare, refShareCheck, refShareCheckResult, refShareResult,
  refShareRevoke, refShareRevokeResult,
} from '@brain-ripple/contracts/refs';
import type { MessageRef, RefInput, RefType } from '@brain-ripple/contracts/refs';
import type { Audit } from './audit-port.ts';
import type { AuthzSync } from './authz-sync.ts';
import { withSession } from './db.ts';
import type { DbSession, DbTransaction, openDb } from './db.ts';
import { ApiError, readBody } from './http.ts';
import { refuseWhileComputerUse } from './computer-use-guard.ts';
import type { KbService } from './kb.ts';
import type { RateLimiter } from './rate-limit.ts';

type Db = ReturnType<typeof openDb>;
export type RefScope = 'channel' | 'dm';

/** 404 unless the author can read every ref now (one answer for missing, another company's and not readable). */
export async function checkRefs(tx: DbTransaction, session: DbSession, refs: readonly RefInput[]) {
  if (refs.length === 0) return;
  const readable = (await sql<{ count: string }>`select count(*) as count
    from unnest(${refs.map((ref) => ref.type)}::text[], ${refs.map((ref) => ref.id)}::text[]) as r(type, id)
    where br_ref_object_readable(${session.tenantId}, r.type, r.id)`.execute(tx)).rows[0]?.count;
  if (Number(readable) !== refs.length) throw new ApiError('NOT_FOUND');
}

/** Writes a message's refs; replace first removes the old ones (an edit). Call checkRefs before. */
export async function writeRefs(tx: DbTransaction, session: DbSession, scope: RefScope, messageId: string,
  refs: readonly RefInput[], replace = false) {
  if (replace) {
    await sql`delete from message_object_refs where tenant_id = ${session.tenantId} and scope = ${scope}
      and message_id = ${messageId}`.execute(tx);
  }
  if (refs.length === 0) return;
  await sql`insert into message_object_refs (tenant_id, scope, message_id, ord, object_type, object_id)
    select ${session.tenantId}, ${scope}, ${messageId}, r.ord - 1, r.type, r.id
      from unnest(${refs.map((ref) => ref.type)}::text[], ${refs.map((ref) => ref.id)}::text[])
        with ordinality as r(type, id, ord)`.execute(tx);
}

interface RefRow { message_id: string; object_type: RefType; object_id: string; title: string | null; status: string | null }

/** The refs of these messages as this reader sees them, by message id. Rows and titles come through RLS only. */
export async function refsOf(tx: DbTransaction, session: DbSession, scope: RefScope, messageIds: readonly string[]) {
  const byMessage = new Map<string, MessageRef[]>();
  if (messageIds.length === 0) return byMessage;
  const rows = (await sql<RefRow>`select r.message_id, r.object_type, r.object_id, o.title, o.status
    from message_object_refs r
    left join lateral (
      select w.title, w.status from work_items w
       where r.object_type = 'work' and w.tenant_id = r.tenant_id and w.id = r.object_id and br_work_level_readable(w.data_level)
      union all
      select d.title, d.status from decisions d
       where r.object_type = 'decision' and d.tenant_id = r.tenant_id and d.id = r.object_id and br_work_level_readable(d.data_level)
      union all
      select k.title, null::text from kb_docs k
       where r.object_type = 'doc' and k.tenant_id = r.tenant_id and k.id = r.object_id and k.trashed_at is null
    ) o on true
    where r.tenant_id = ${session.tenantId} and r.scope = ${scope} and r.message_id = any(${[...messageIds]}::text[])
    order by r.message_id, r.ord`.execute(tx)).rows;
  for (const row of rows) {
    const ref: MessageRef = row.title === null
      ? { visible: false, type: row.object_type, id: null }
      : { visible: true, type: row.object_type, id: row.object_id, title: row.title, status: row.status };
    byMessage.set(row.message_id, [...(byMessage.get(row.message_id) ?? []), ref]);
  }
  return byMessage;
}

/** Adds each message's refs for this reader (none on a tombstone). */
export async function withRefs<T extends { id: string; deleted_at: string | null }>(tx: DbTransaction, session: DbSession,
  scope: RefScope, messages: T[]): Promise<(T & { refs: MessageRef[] })[]> {
  const refs = await refsOf(tx, session, scope, messages.filter((message) => message.deleted_at === null).map((message) => message.id));
  return messages.map((message) => ({ ...message, refs: refs.get(message.id) ?? [] }));
}

const isInsufficientPrivilege = (error: unknown) =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === '42501';

export function refRoutes(db: Db, { audit, sync, kb, searchLimiter, postLimiter, shareLimiter }: {
  audit: Audit; sync: AuthzSync; kb: KbService; searchLimiter: RateLimiter; postLimiter: RateLimiter; shareLimiter: RateLimiter;
}) {
  const routes = new Hono<{ Variables: { session: DbSession } }>();
  const take = (limiter: RateLimiter, session: DbSession) => {
    if (!limiter.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
  };

  // The picker: only what the author can read. Work and decisions by title; documents through the knowledge-base
  // search (bigram index, kb_read policy). Search text is never recorded.
  routes.get('/refs/search', async (c) => {
    const parsed = refSearchQuery.safeParse(c.req.query());
    if (!parsed.success) throw new ApiError('BAD_REQUEST');
    const session = c.get('session');
    take(searchLimiter, session);
    const { q, type } = parsed.data;
    const pattern = '%' + q.replace(/[\\%_]/g, (char) => '\\' + char) + '%';
    const wants = (kind: RefType) => type === undefined || type === kind;
    const [work, decisions] = await withSession(db, session, async (tx) => Promise.all([
      wants('work') ? sql<{ id: string; title: string; status: string }>`select id, title, status from work_items
        where tenant_id = ${session.tenantId} and br_work_level_readable(data_level) and title ilike ${pattern}
        order by updated_at desc, id limit ${refSearchMax}`
        .execute(tx).then((result) => result.rows) : [],
      wants('decision') ? sql<{ id: string; title: string; status: string }>`select id, title, status from decisions
        where tenant_id = ${session.tenantId} and br_work_level_readable(data_level) and title ilike ${pattern}
        order by updated_at desc, id limit ${refSearchMax}`
        .execute(tx).then((result) => result.rows) : [],
    ]));
    const docs = wants('doc') ? (await kb.search(session, 'person', q, undefined, refSearchMax)).items : [];
    const lists = [
      work.map((row) => ({ type: 'work' as const, id: row.id, title: row.title, status: row.status })),
      decisions.map((row) => ({ type: 'decision' as const, id: row.id, title: row.title, status: row.status })),
      docs.map((hit) => ({ type: 'doc' as const, id: hit.doc.id, title: hit.doc.title, status: null })),
    ];
    // Take turns so one kind never crowds out the others.
    const items = [];
    for (let at = 0; items.length < refSearchMax && lists.some((list) => at < list.length); at++) {
      for (const list of lists) if (at < list.length && items.length < refSearchMax) items.push(list[at]);
    }
    return c.json(refSearchResult.parse({ items }));
  });

  routes.post('/refs/share-check', async (c) => {
    const session = c.get('session');
    take(shareLimiter, session);
    const input = refShareCheck.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    const { conversation, doc_ids } = input.data;
    const items = await withSession(db, session, async (tx) => {
      const rows = (await sql<{ doc_id: string; someone_cannot_read: boolean }>`select doc_id, someone_cannot_read
        from br_kb_share_check(${conversation.scope}, ${conversation.id}, ${doc_ids}::text[])`.execute(tx)).rows;
      // No row at all: not in the conversation (or no readable document, which looks the same to the caller).
      if (rows.length === 0) throw new ApiError('NOT_FOUND');
      return rows;
    });
    return c.json(refShareCheckResult.parse({ items }));
  });

  routes.post('/refs/share', async (c) => {
    const session = c.get('session');
    take(shareLimiter, session);
    const input = refShare.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    const { conversation, doc_id } = input.data;
    const result = await withSession(db, session, async (tx) => {
      await refuseWhileComputerUse(tx, session);
      let row: { shared: number; skipped: number } | undefined;
      try {
        row = (await sql<{ shared: number; skipped: number }>`select shared, skipped
          from br_kb_share_on_mention(${doc_id}, ${conversation.scope}, ${conversation.id})`.execute(tx)).rows.at(0);
      } catch (error) {
        if (isInsufficientPrivilege(error)) throw new ApiError('FORBIDDEN', '只有個人空間的擁有者可以用 @ 分享這份文件。');
        throw error;
      }
      if (!row) throw new ApiError('NOT_FOUND');
      if (row.shared > 0) await sync.markPending(tx, session.tenantId, [{ type: 'kb_doc', id: doc_id }]);
      await audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'kb.doc_shared_by_mention', objectId: doc_id,
        metadata: { conversation_id: conversation.id, shared_count: row.shared, skipped_count: row.skipped },
      });
      return row;
    });
    if (result.shared > 0) await sync.flush(session.tenantId, [{ type: 'kb_doc', id: doc_id }]);
    // The counts stay in the audit.
    return c.json(refShareResult.parse({ someone_cannot_read: result.skipped > 0 }));
  });

  routes.delete('/kb/docs/:id/shares/:userId', async (c) => {
    const session = c.get('session');
    take(postLimiter, session);
    const input = refShareRevoke.safeParse({ doc_id: c.req.param('id'), user_id: c.req.param('userId') });
    if (!input.success) throw new ApiError('NOT_FOUND');
    const { doc_id, user_id } = input.data;
    const result = await withSession(db, session, async (tx) => {
      let row: { removed_count: number; removed_via: ('sync' | 'mention' | 'request')[]; still_in_frontmatter: boolean } | undefined;
      try {
        row = (await sql<NonNullable<typeof row>>`select removed_count, removed_via, still_in_frontmatter
          from br_kb_share_revoke(${doc_id}, ${user_id})`.execute(tx)).rows.at(0);
      } catch (error) {
        if (isInsufficientPrivilege(error)) throw new ApiError('NOT_FOUND');
        throw error;
      }
      if (!row) throw new ApiError('NOT_FOUND');
      if (row.removed_count === 0) return row;
      await sync.markPending(tx, session.tenantId, [{ type: 'kb_doc', id: doc_id }]);
      await audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'kb.share_revoked', objectId: doc_id,
        metadata: { user_id, removed_count: row.removed_count, removed_via: row.removed_via },
      });
      return row;
    });
    if (result.removed_count > 0) await sync.flush(session.tenantId, [{ type: 'kb_doc', id: doc_id }]);
    // The same answer whether or not there was a share to take back.
    return c.json(refShareRevokeResult.parse({ still_in_frontmatter: result.still_in_frontmatter }));
  });

  return routes;
}

