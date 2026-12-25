import { createHash, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'kysely';
import {
  memberRequestApply, memberRequestChannelPreview, memberRequestComment, memberRequestCommentCreate, memberRequestCreate,
  memberRequestDetail, memberRequestList, memberRequestListQuery, memberRequestOwn, memberRequestReview, memberRequestSnooze,
} from '@brain-ripple/contracts/member-requests';
import type { MemberRequestApply } from '@brain-ripple/contracts/member-requests';
import { tierAtLeast } from '@brain-ripple/contracts/members';
import type { Tier } from '@brain-ripple/contracts/members';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import { accessRequestSweepRows } from './access-requests.ts';
import { errorCode } from './attachment-retention.ts';
import type { SweepScheduler } from './attachment-retention.ts';
import type { Audit } from './audit-port.ts';
import type { AuthzSync } from './authz-sync.ts';
import { expireDrafts } from './change-drafts.ts';
import { addChannelMember, requirePlainAdd } from './chat.ts';
import { sharedSyncDb, withSession, withSystemTenant } from './db.ts';
import type { DbSession, DbTransaction, openDb } from './db.ts';
import { ApiError, readBody } from './http.ts';
import { lockMembership } from './members.ts';
import type { TierChanges } from './members.ts';
import { retryDeadlockOnce } from './message-removal.ts';
import { slidingWindowLimiter } from './rate-limit.ts';
import type { RateLimiter } from './rate-limit.ts';

type Db = ReturnType<typeof openDb>;
type Log = (message: string) => void;
interface Wanted { id?: string | undefined; before?: string | undefined; state?: 'open' | 'closed' | undefined }

/** Days a request stays open, and days a closed one stays readable. */
export interface MemberRequestKeep { openDays: number; closedDays: number }
const longest: MemberRequestKeep = { openDays: 90, closedDays: 30 };

/** The two keep times may be made shorter, never longer. */
export function memberRequestKeep(env: NodeJS.ProcessEnv): MemberRequestKeep {
  const days = (name: string, max: number) => {
    const value = (env[name] ?? '').trim();
    if (value === '') return max;
    const number = /^\d{1,2}$/.test(value) ? Number(value) : NaN;
    if (!(number >= 1 && number <= max)) throw new Error(name + ' must be a whole number of days from 1 to ' + String(max));
    return number;
  };
  return {
    openDays: days('MEMBER_REQUEST_OPEN_DAYS', longest.openDays),
    closedDays: days('MEMBER_REQUEST_CLOSED_DAYS', longest.closedDays),
  };
}

export interface MemberRequestOptions {
  sync: AuthzSync;
  changes: TierChanges;
  keep?: MemberRequestKeep | undefined;
  /** Changes per person; default 20 a minute. */
  limiter?: RateLimiter;
}

interface ReviewRow {
  id: string; subject_id: string; requested_by: string; from_tier: Tier; to_tier: Tier; current_tier: Tier | null;
  status: 'open' | 'applied' | 'declined' | 'withdrawn' | 'expired' | 'void'; outcome: 'tier' | 'channel' | null;
  created_at: Date; decided_at: Date | null; decided_by: string | null; snoozed_until: Date | null; overdue: boolean;
  subject_name: string; subject_email: string; requester_name: string; requester_email: string;
}
interface OwnRow {
  id: string; subject_id: string; to_tier: Tier; state: string; created_at: Date; decided_at: Date | null; subject_name: string;
}
interface CommentRow {
  id: string; author_id: string; author_name: string; body: string; created_at: Date; removed_at: Date | null; removed_by: string | null;
}

// Fixed sentences: staff conversations reach an AI model, so no name, tier or comment goes in.
const askedNotice = '有一筆人員申請要處理。請到首頁查看。';
const endedNotice = '你提出的人員申請有結果了。請到首頁查看。';
const closedMessage = '這筆申請已經結案。';
const changedMessage = '資料已經變了，請重新載入再決定。';
const pageSize = 50;

const iso = (value: Date | null) => value === null ? null : value.toISOString();

const review = (row: ReviewRow) => memberRequestReview.parse({
  view: 'reviewer', id: row.id,
  subject: { id: row.subject_id, name: row.subject_name, email: row.subject_email },
  requester: { id: row.requested_by, name: row.requester_name, email: row.requester_email },
  from_tier: row.from_tier, current_tier: row.current_tier, to_tier: row.to_tier, status: row.status, outcome: row.outcome,
  created_at: iso(row.created_at), decided_at: iso(row.decided_at), decided_by: row.decided_by,
  snoozed_until: iso(row.snoozed_until), comments_visible_to_requester: true,
});
const own = (row: OwnRow) => memberRequestOwn.parse({
  view: 'requester', id: row.id, subject: { id: row.subject_id, name: row.subject_name }, to_tier: row.to_tier,
  state: row.state, created_at: iso(row.created_at), decided_at: iso(row.decided_at),
});
const comment = (row: CommentRow) => memberRequestComment.parse({
  id: row.id, author: { id: row.author_id, name: row.author_name }, body: row.body, created_at: iso(row.created_at),
  removed: row.removed_at !== null, removed_by_reviewer: row.removed_by !== null && row.removed_by !== row.author_id,
});

async function parse<T>(request: Request, schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }) {
  const result = schema.safeParse(await readBody(request));
  if (!result.success) throw new ApiError('BAD_REQUEST');
  return result.data;
}

/** 'reviewer' for core, 'requester' for inner and outer; a guest gets the answer of a request that does not exist. */
async function viewer(tx: DbTransaction) {
  const tier = (await sql<{ tier: Tier | null }>`select br_tier() as tier`.execute(tx)).rows.at(0)?.tier;
  if (!tier || tier === 'guest') throw new ApiError('NOT_FOUND');
  return tier === 'core' ? 'reviewer' as const : 'requester' as const;
}

async function readReviews(tx: DbTransaction, session: DbSession, openDays: number,
  { id, before, state }: Wanted) {
  return (await sql<ReviewRow>`select r.id, r.subject_id, r.requested_by, r.from_tier, r.to_tier, t.tier as current_tier,
      r.status, r.outcome, r.created_at, r.decided_at, r.decided_by, z.until as snoozed_until,
      r.status = 'open' and r.created_at <= now() - make_interval(days => ${openDays}) as overdue,
      s.name as subject_name, s.email as subject_email, q.name as requester_name, q.email as requester_email
    from member_change_requests r
    join "user" s on s.id = r.subject_id
    join "user" q on q.id = r.requested_by
    left join br_authz_tiers_for_core() t on t.user_id = r.subject_id
    left join member_change_snoozes z on z.tenant_id = r.tenant_id and z.request_id = r.id and z.user_id = ${session.userId}
      and z.until > now()
    where r.tenant_id = ${session.tenantId}
      ${id ? sql`and r.id = ${id}` : sql``}
      ${state === 'open' ? sql`and r.status = 'open' and z.until is null` : state ? sql`and r.status <> 'open'` : sql``}
      ${before ? sql`and (r.created_at, r.id) < (select b.created_at, b.id from member_change_requests b
        where b.tenant_id = ${session.tenantId} and b.id = ${before})` : sql``}
    order by r.created_at desc, r.id desc limit ${pageSize + 1}`.execute(tx)).rows;
}

async function readOwn(tx: DbTransaction, { id, before, state }: Wanted) {
  return (await sql<OwnRow>`select r.id, r.subject_id, r.to_tier, r.state, r.created_at, r.decided_at, s.name as subject_name
    from br_my_member_change_requests(${id ?? null}, ${before ?? null}, ${state ? state === 'open' : null}::boolean, ${pageSize + 1}) r
    join "user" s on s.id = r.subject_id order by r.created_at desc, r.id desc`.execute(tx)).rows;
}

async function readComments(tx: DbTransaction, session: DbSession, requestId: string, commentId?: string) {
  return (await sql<CommentRow>`select c.id, c.author_id, u.name as author_name, c.body, c.created_at, c.removed_at, c.removed_by
    from member_change_comments c join "user" u on u.id = c.author_id
    where c.tenant_id = ${session.tenantId} and c.request_id = ${requestId} ${commentId ? sql`and c.id = ${commentId}` : sql``}
    order by c.created_at, c.id`.execute(tx)).rows;
}

async function previewChannel(tx: DbTransaction, session: DbSession, channelId: string, subjectId: string, tier: Tier) {
  await requirePlainAdd(tx, session, channelId, subjectId);
  // First the facts: they hold the channel row, so the level and visibility read next stay until the commit.
  const facts = (await sql<{ has_messages: boolean; has_files: boolean; folders: string[]; has_shared_docs: boolean }>`select
    has_messages, has_files, folders, has_shared_docs from br_member_change_channel_facts(${channelId})`.execute(tx)).rows.at(0);
  const channel = (await sql<{ id: string; name: string; visibility: 'public' | 'private'; data_level: DataLevel }>`select id, name,
    visibility, data_level from channels where tenant_id = ${session.tenantId} and id = ${channelId}`.execute(tx)).rows.at(0);
  if (!facts || !channel) throw new ApiError('NOT_FOUND');
  const shown = { channel, ...facts };
  const version = createHash('sha256').update(JSON.stringify([channel.id, channel.name, channel.visibility, channel.data_level,
    facts.has_messages, facts.has_files, facts.folders, facts.has_shared_docs, subjectId, tier])).digest('hex');
  return memberRequestChannelPreview.parse({ ...shown, preview_version: version });
}

export function memberRequestRoutes(db: Db, audit: Audit, { sync, changes, keep = longest, limiter }: MemberRequestOptions) {
  const slots = limiter ?? slidingWindowLimiter(20, 60_000);
  const routes = new Hono<{ Variables: { session: DbSession } }>();
  const takeSlot = (session: DbSession) => {
    if (!slots.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
  };
  const requireReviewer = async (tx: DbTransaction, session: DbSession) => {
    if (await viewer(tx) !== 'reviewer') throw new ApiError('FORBIDDEN');
    await sync.require(tx, session, 'manage_tiers');
  };
  const record = (tx: DbTransaction, session: DbSession, action: 'created' | 'applied' | 'declined' | 'withdrawn',
    row: { id: string; subject_id: string; to_tier: Tier; requested_by: string }, outcome?: 'tier' | 'channel') =>
    audit.record(tx, {
      tenantId: session.tenantId, actorId: session.userId, action: 'member_request.' + action, objectId: row.id,
      metadata: { member_id: row.subject_id, requester_id: row.requested_by, to_tier: row.to_tier, ...(outcome ? { outcome } : {}) },
    });
  const oneReview = async (tx: DbTransaction, session: DbSession, id: string) => {
    const row = (await readReviews(tx, session, keep.openDays, { id })).at(0);
    if (!row) throw new ApiError('NOT_FOUND');
    return row;
  };
  const oneOwn = async (tx: DbTransaction, id: string) => {
    const row = (await readOwn(tx, { id })).at(0);
    if (!row) throw new ApiError('NOT_FOUND');
    return row;
  };
  /**
   * The request a core member is about to close, under the lock every tier change takes. Answers null, without throwing,
   * when it is closed or overdue: one whose facts changed is closed here, and that must be committed before the 409.
   */
  const openForReview = async (tx: DbTransaction, session: DbSession, id: string) => {
    await lockMembership(tx, session.tenantId);
    if (await viewer(tx) !== 'reviewer') throw new ApiError('FORBIDDEN');
    // A request another core member just applied is closed (409) before the permission service is asked: that
    // tier change may still be on its way there, and asking now would answer 503 instead.
    if ((await oneReview(tx, session, id)).status !== 'open') return null;
    await requireReviewer(tx, session);
    await changes.voidStaleRequests(tx, session.tenantId);
    const row = await oneReview(tx, session, id);
    return row.status === 'open' && !row.overdue ? row : null;
  };
  const decide = async (tx: DbTransaction, id: string, status: 'applied' | 'declined', outcome: 'tier' | 'channel' | null) => {
    const done = (await sql<{ ok: boolean }>`select br_decide_member_change(${id}, ${status}, ${outcome}) as ok`.execute(tx)).rows.at(0)?.ok;
    if (done !== true) throw new ApiError('CONFLICT', closedMessage);
  };
  const tellRequester = async (tx: DbTransaction, session: DbSession, row: ReviewRow) => {
    if (row.requested_by !== session.userId) await changes.notify(tx, session, [row.requested_by], endedNotice);
  };

  routes.use('/member-requests/*', async (c, next) => {
    c.header('cache-control', 'no-store');
    await next();
  });

  routes.post('/member-requests', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const input = await parse(c.req.raw, memberRequestCreate);
    const row = await retryDeadlockOnce(() => withSession(db, session, async (tx) => {
      const id = 'mcr_' + randomUUID().replaceAll('-', '');
      const answer = (await sql<{ answer: string }>`select br_request_member_change(${id}, ${input.subject_id}, ${input.to_tier}) as answer`
        .execute(tx)).rows.at(0)?.answer;
      if (answer === 'forbidden') throw new ApiError('FORBIDDEN');
      if (answer === 'missing') throw new ApiError('NOT_FOUND');
      if (answer === 'duplicate') throw new ApiError('CONFLICT', '你已經替這個人提過申請，還在處理中。');
      if (answer === 'limit') throw new ApiError('CONFLICT', '你的申請已達上限（最多 10 筆處理中、24 小時內 10 筆）。');
      if (answer !== 'ok') throw new ApiError('CONFLICT');
      await record(tx, session, 'created', { id, subject_id: input.subject_id, to_tier: input.to_tier, requested_by: session.userId });
      await changes.notifyCores(tx, session, askedNotice);
      return oneOwn(tx, id);
    }));
    return c.json(own(row), 201);
  });

  routes.get('/member-requests', async (c) => {
    const session = c.get('session');
    const query = memberRequestListQuery.safeParse(c.req.query());
    if (!query.success) throw new ApiError('BAD_REQUEST');
    const items = await withSession(db, session, async (tx) => {
      if (await viewer(tx) === 'requester') return (await readOwn(tx, query.data)).map(own);
      await sync.require(tx, session, 'manage_tiers');
      return (await readReviews(tx, session, keep.openDays, query.data)).map(review);
    });
    const page = items.slice(0, pageSize);
    return c.json(memberRequestList.parse({ items: page, next_before: items.length > pageSize ? page.at(-1)?.id : null }));
  });

  routes.get('/member-requests/:id', async (c) => {
    const session = c.get('session');
    const id = c.req.param('id');
    const detail = await withSession(db, session, async (tx) => {
      const reviewer = await viewer(tx) === 'reviewer';
      if (reviewer) await sync.require(tx, session, 'manage_tiers');
      const request = reviewer ? review(await oneReview(tx, session, id)) : own(await oneOwn(tx, id));
      return { request, comments: (await readComments(tx, session, id)).map(comment) };
    });
    return c.json(memberRequestDetail.parse(detail));
  });

  routes.post('/member-requests/:id/comments', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const id = c.req.param('id');
    const { body } = await parse(c.req.raw, memberRequestCommentCreate);
    const row = await withSession(db, session, async (tx) => {
      if (await viewer(tx) === 'reviewer') await sync.require(tx, session, 'manage_tiers');
      const commentId = 'mcc_' + randomUUID().replaceAll('-', '');
      const answer = (await sql<{ answer: string }>`select br_comment_member_change(${commentId}, ${id}, ${body}) as answer`
        .execute(tx)).rows.at(0)?.answer;
      if (answer === 'missing') throw new ApiError('NOT_FOUND');
      if (answer === 'limit') throw new ApiError('CONFLICT', '這筆申請的留言已達上限（100 則）。');
      if (answer !== 'ok') throw new ApiError('CONFLICT', closedMessage);
      return (await readComments(tx, session, id, commentId)).at(0);
    });
    if (!row) throw new Error('The new comment is not readable');
    return c.json(comment(row), 201);
  });

  routes.delete('/member-requests/:id/comments/:commentId', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const [id, commentId] = [c.req.param('id'), c.req.param('commentId')];
    await retryDeadlockOnce(() => withSession(db, session, async (tx) => {
      // Locks in this order: membership, then the request or comment, then the audit chain.
      await lockMembership(tx, session.tenantId);
      if (await viewer(tx) === 'reviewer') await sync.require(tx, session, 'manage_tiers');
      const author = (await sql<{ author: string | null }>`select br_remove_member_change_comment(${id}, ${commentId}) as author`
        .execute(tx)).rows.at(0)?.author;
      if (!author) throw new ApiError('NOT_FOUND');
      await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'member_request.comment_removed',
        objectId: id, metadata: { comment_id: commentId, author_id: author } });
    }));
    return c.body(null, 204);
  });

  routes.get('/member-requests/:id/channels/:channelId/preview', async (c) => {
    const session = c.get('session');
    const [id, channelId] = [c.req.param('id'), c.req.param('channelId')];
    return c.json(await withSession(db, session, async (tx) => {
      await requireReviewer(tx, session);
      const row = await oneReview(tx, session, id);
      if (row.status !== 'open' || row.overdue) throw new ApiError('CONFLICT', closedMessage);
      if (row.current_tier !== row.from_tier) throw new ApiError('CONFLICT', changedMessage);
      return previewChannel(tx, session, channelId, row.subject_id, row.from_tier);
    }));
  });

  const applyTier = async (tx: DbTransaction, session: DbSession, row: ReviewRow, input: MemberRequestApply & { choice: 'tier' }) => {
    if (input.to_tier !== row.to_tier) throw new ApiError('CONFLICT', changedMessage);
    // Only upwards. PUT /members/:id/tier also goes down, so the shared function cannot refuse it.
    if (tierAtLeast(row.from_tier, row.to_tier)) throw new ApiError('CONFLICT', '對方現在的身分已經一樣或更高，沒有可以套用的變更。');
    await decide(tx, row.id, 'applied', 'tier');
    const { work } = await changes.changeTier(tx, session, row.subject_id, row.to_tier);
    return () => changes.publish(session.tenantId, work);
  };
  const applyChannel = async (tx: DbTransaction, session: DbSession, row: ReviewRow, input: MemberRequestApply & { choice: 'channel' }) => {
    const now = await previewChannel(tx, session, input.channel_id, row.subject_id, row.from_tier);
    if (now.preview_version !== input.preview_version) throw new ApiError('CONFLICT', changedMessage);
    await decide(tx, row.id, 'applied', 'channel');
    const [status] = await addChannelMember(tx, session, { audit, sync }, input.channel_id, row.subject_id, { plain: true });
    if (status !== 201) throw new ApiError('CONFLICT', changedMessage);
    return () => sync.flush(session.tenantId, [{ type: 'channel', id: input.channel_id }]);
  };

  routes.post('/member-requests/:id/apply', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const id = c.req.param('id');
    const input = await parse(c.req.raw, memberRequestApply);
    const done = await retryDeadlockOnce(() => withSession(db, session, async (tx) => {
      const row = await openForReview(tx, session, id);
      if (!row) return null;
      if (input.expected_tier !== row.from_tier) throw new ApiError('CONFLICT', changedMessage);
      const after = input.choice === 'tier' ? await applyTier(tx, session, row, input) : await applyChannel(tx, session, row, input);
      await record(tx, session, 'applied', row, input.choice);
      await tellRequester(tx, session, row);
      return { view: review(await oneReview(tx, session, id)), after };
    }));
    if (!done) throw new ApiError('CONFLICT', closedMessage);
    await done.after();
    return c.json(done.view);
  });

  routes.post('/member-requests/:id/decline', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const id = c.req.param('id');
    const done = await retryDeadlockOnce(() => withSession(db, session, async (tx) => {
      const row = await openForReview(tx, session, id);
      if (!row) return null;
      await decide(tx, id, 'declined', null);
      await record(tx, session, 'declined', row);
      await tellRequester(tx, session, row);
      return review(await oneReview(tx, session, id));
    }));
    if (!done) throw new ApiError('CONFLICT', closedMessage);
    return c.json(done);
  });

  routes.post('/member-requests/:id/withdraw', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const id = c.req.param('id');
    const row = await retryDeadlockOnce(() => withSession(db, session, async (tx) => {
      await lockMembership(tx, session.tenantId);
      // Also 404 for core: they decline.
      if (await viewer(tx) === 'reviewer') throw new ApiError('NOT_FOUND');
      const before = await oneOwn(tx, id);
      const answer = (await sql<{ answer: string }>`select br_withdraw_member_change(${id}) as answer`.execute(tx)).rows.at(0)?.answer;
      if (answer !== 'ok') throw new ApiError('CONFLICT', closedMessage);
      await record(tx, session, 'withdrawn', { ...before, requested_by: session.userId });
      return oneOwn(tx, id);
    }));
    return c.json(own(row));
  });

  routes.post('/member-requests/:id/later', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const id = c.req.param('id');
    const until = await withSession(db, session, async (tx) => {
      await requireReviewer(tx, session);
      await oneReview(tx, session, id);
      return (await sql<{ until: Date | null }>`select br_snooze_member_change(${id}) as until`.execute(tx)).rows.at(0)?.until;
    });
    if (!until) throw new ApiError('CONFLICT', closedMessage);
    return c.json(memberRequestSnooze.parse({ snoozed_until: until.toISOString() }));
  });

  return routes;
}

export const memberRequestSweepQueue = 'member-request-retention';
export const memberRequestSweepCron = '47 3 * * *';

/** Once a day: ends requests open too long (their comments go at once) and deletes the ones closed long enough ago. */
export class MemberRequestRetention {
  private readonly db: Db;
  private readonly audit: Audit;
  private readonly keep: MemberRequestKeep;
  private readonly log: Log;
  private readonly ownSyncDb: Db | undefined;

  constructor(db: Db, audit: Audit, { keep = longest, log = (message) => { console.warn(message); }, syncDb }: {
    keep?: MemberRequestKeep; log?: Log; syncDb?: Db;
  } = {}) {
    this.db = db;
    this.audit = audit;
    this.keep = keep;
    this.log = log;
    this.ownSyncDb = syncDb;
  }

  async start(scheduler: SweepScheduler) {
    // A run with a failed workspace ends as failed, so pg-boss shows it.
    await scheduler.work(memberRequestSweepQueue, async () => {
      const { failed } = await this.sweep();
      if (failed > 0) throw new Error('member request sweep failed in ' + String(failed) + ' workspace(s)');
    });
    await scheduler.schedule(memberRequestSweepQueue, memberRequestSweepCron, {}, 'sweep');
  }

  async sweep(): Promise<{ tenants: number; expired: number; failed: number }> {
    const { openDays, closedDays } = this.keep;
    // Requests to see a channel or document keep the same times and are swept in the same pass.
    const tenants = (await sql<{ tenant_id: string }>`select br_member_change_tenants(${openDays}, ${closedDays}) as tenant_id
      union select br_access_request_tenants(${openDays}, ${closedDays})
      union select br_change_draft_tenants(${closedDays})`.execute(this.ownSyncDb ?? sharedSyncDb())).rows;
    const result = { tenants: tenants.length, expired: 0, failed: 0 };
    for (const { tenant_id: tenantId } of tenants) {
      try {
        result.expired += await withSystemTenant(this.db, tenantId, async (tx) => {
          await lockMembership(tx, tenantId);
          const rows = (await sql<{ id: string; subject_id: string; requested_by: string; to_tier: Tier }>`select id, subject_id,
            requested_by, to_tier from br_sweep_member_changes(${openDays}, ${closedDays})`.execute(tx)).rows;
          for (const row of rows) {
            await this.audit.record(tx, { tenantId, actorId: null, action: 'member_request.expired', objectId: row.id,
              metadata: { member_id: row.subject_id, requester_id: row.requested_by, to_tier: row.to_tier } });
          }
          const asked = (await accessRequestSweepRows(tx, openDays, closedDays)).rows;
          for (const row of asked) {
            await this.audit.record(tx, { tenantId, actorId: null, action: 'access_request.expired', objectId: row.id,
              metadata: { kind: row.kind, requester_id: row.requested_by } });
          }
          // Changes staff agents prepared end after 24 hours and go with the closed requests.
          const drafts = await expireDrafts(tx, this.audit, tenantId);
          await sql`select br_drop_closed_change_drafts(${closedDays})`.execute(tx);
          return rows.length + asked.length + drafts;
        });
      } catch (error) {
        result.failed += 1;
        this.log('[members] member request sweep failed in ' + tenantId + ' (' + errorCode(error) + '); tried again at the next run');
      }
    }
    return result;
  }
}

