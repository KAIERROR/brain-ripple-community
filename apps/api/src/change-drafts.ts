// Change drafts (contracts/change-drafts.ts): a person's own staff agent prepares one change for one person, and that
// person alone makes it happen, by pressing its card. The agent's half only looks up and prepares; the person's half reads
// everything on the card again, checks everything again and applies it with the person's own permissions.
import { createHash, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'kysely';
import {
  changeDraftApplied, changeDraftApply, changeDraftLimits, changeDraftList, changeDraftName, changeDraftView, outsideDomain,
} from '@brain-ripple/contracts/change-drafts';
import type {
  changeDraftChannelResult, ChangeDraftCreate, changeDraftCreateResult, ChangeDraftEnded, ChangeDraftKind,
  changeDraftPeopleResult, ChangeDraftRefusal, ChangeDraftView,
} from '@brain-ripple/contracts/change-drafts';
import { computerUseRunningText } from '@brain-ripple/contracts/desktop';
import { tierCapabilities } from '@brain-ripple/contracts/members';
import type { Tier } from '@brain-ripple/contracts/members';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import type { z } from 'zod';
import { askedOwnStaff } from './attended.ts';
import type { Audit } from './audit-port.ts';
import type { AuthzSync } from './authz-sync.ts';
import { addChannelMember } from './chat.ts';
import { requireDesktopProof } from './computer-use.ts';
import { withSession } from './db.ts';
import type { DbSession, DbTransaction, openDb } from './db.ts';
import { ApiError, readBody } from './http.ts';
import { lockMembership } from './members.ts';
import type { TierChanges } from './members.ts';
import { retryDeadlockOnce } from './message-removal.ts';
import type { TaskRow } from './orchestration.ts';
import { slidingWindowLimiter } from './rate-limit.ts';
import type { RateLimiter } from './rate-limit.ts';
import { raiseTaskLevel } from './task-levels.ts';

type Db = ReturnType<typeof openDb>;
type DraftTier = 'inner' | 'outer' | 'guest';

/** Makes an invitation as the person who pressed, with every check of POST /api/invitations (auth.ts). */
export type InvitationMaker = (tx: DbTransaction, session: DbSession, headers: Headers, invite: {
  email: string; tier: Tier; channelIds: readonly string[]; expiresAt: Date | undefined;
}) => Promise<{ id: string; invite_url: string }>;

interface ClosedRow { id: string; kind: ChangeDraftKind; agent_id: string; subject_id: string | null }

const metadataOf = (row: Omit<ClosedRow, 'id'>) =>
  ({ change_kind: row.kind, agent_id: row.agent_id, ...(row.subject_id && { member_id: row.subject_id }) });

/** Closes the open drafts whose people changed, and records each one closed in this transaction once. */
export async function voidStaleDrafts(tx: DbTransaction, audit: Audit, tenantId: string) {
  await sql`select br_void_stale_change_drafts()`.execute(tx);
  await recordVoided(tx, audit, tenantId);
}

async function recordVoided(tx: DbTransaction, audit: Audit, tenantId: string) {
  const rows = (await sql<ClosedRow>`select id, kind, agent_id, subject_id from br_voided_change_drafts()`.execute(tx)).rows;
  for (const row of rows) {
    await audit.record(tx, { tenantId, actorId: null, action: 'change_draft.void', objectId: row.id, metadata: metadataOf(row) });
  }
}

/** Ends the drafts past their 24 hours, with their records. Answers how many. */
export async function expireDrafts(tx: DbTransaction, audit: Audit, tenantId: string) {
  const rows = (await sql<ClosedRow>`select id, kind, agent_id, subject_id from br_expire_change_drafts() order by id`.execute(tx)).rows;
  for (const row of rows) {
    await audit.record(tx, { tenantId, actorId: null, action: 'change_draft.expired', objectId: row.id, metadata: metadataOf(row) });
  }
  return rows.length;
}

/** Core and inner prepare and press; nobody else. Read each time, so a lowered tier counts at once. */
async function preparerTier(tx: DbTransaction) {
  const tier = (await sql<{ tier: Tier | null }>`select br_tier() as tier`.execute(tx)).rows.at(0)?.tier;
  return tier === 'core' || tier === 'inner' ? tier : null;
}

/** The permission a change needs, asked again at the press. A channel's owner needs to stand where channels are run. */
const permissionFor = (kind: ChangeDraftKind, to: DraftTier | null) =>
  kind === 'tier' ? 'manage_tiers' as const : kind === 'invite' ? `invite_${to ?? 'inner'}` as const : 'create_channel' as const;

// ---- The agent's half -------------------------------------------------------------------------------------------------

interface Refused { outcome: 'refused'; reason: ChangeDraftRefusal }
const departmentsOf = (tenantId: string) => sql<string[]>`array(select d.name from org_unit_members p
  join org_units d on d.tenant_id = p.tenant_id and d.id = p.unit_id
  where p.tenant_id = ${tenantId} and p.member_kind = 'user' and p.member_id = u.id and d.kind = 'department' and not d.archived
  order by d.name, d.id)`;

/** Whether the run of this task is offered the three tools at all; each call asks the same again. */
export const mayPrepareDrafts = async (tx: DbTransaction, session: DbSession, task: TaskRow) =>
  await askedOwnStaff(tx, session, task) && await preparerTier(tx) !== null;

/** What the staff agent's three tools do. Each runs in one transaction that holds the task's row. */
export class ChangeDraftTools {
  private readonly audit: Audit;
  private readonly sync: AuthzSync;
  constructor(audit: Audit, sync: AuthzSync) {
    this.audit = audit;
    this.sync = sync;
  }

  /**
   * Every call, before anything is read: where the task came from and where its asker stands now. Then the mark, so
   * that whatever the run learns here goes to the asker alone.
   */
  private async open(tx: DbTransaction, session: DbSession, task: TaskRow) {
    if (!await askedOwnStaff(tx, session, task)) return null;
    const tier = await preparerTier(tx);
    if (!tier) return null;
    await raiseTaskLevel(tx, session, task, { people: true });
    return tier;
  }

  private async refuse(tx: DbTransaction, session: DbSession, task: TaskRow, reason: ChangeDraftRefusal,
    kind?: ChangeDraftKind): Promise<Refused> {
    await this.audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'change_draft.refused',
      objectId: task.id, metadata: { agent_id: task.agent_id, reason, ...(kind && { change_kind: kind }) } });
    return { outcome: 'refused', reason };
  }

  /** Colleagues by name. Never an email address, and a tier only for core, as on the member page. */
  async people(tx: DbTransaction, session: DbSession, task: TaskRow, query: string): Promise<z.input<typeof changeDraftPeopleResult>> {
    const tier = await this.open(tx, session, task);
    if (!tier) return this.refuse(tx, session, task, 'not_here');
    const core = tier === 'core';
    if (core) await this.sync.require(tx, session, 'manage_tiers');
    const rows = (await sql<{ id: string; name: string; tier?: Tier; departments: string[] }>`
      select u.id, u.name, ${departmentsOf(session.tenantId)} as departments ${core ? sql`, t.tier` : sql``}
      from "member" m join "user" u on u.id = m."userId"
        ${core ? sql`join br_authz_tiers_for_core() t on t.user_id = u.id` : sql``}
      where m."organizationId" = ${session.tenantId} and strpos(lower(u.name), lower(${query})) > 0
      order by u.name, u.id limit ${changeDraftLimits.search_results}`.execute(tx)).rows;
    return { outcome: 'ok', people: rows.map((row) => ({
      id: row.id, name: changeDraftName(row.name), ...(row.tier && { tier: row.tier }), departments: row.departments.map(changeDraftName),
    })) };
  }

  /** Channels the asker owns, by name: the only ones somebody can be prepared for. */
  async channels(tx: DbTransaction, session: DbSession, task: TaskRow, query: string): Promise<z.input<typeof changeDraftChannelResult>> {
    if (!await this.open(tx, session, task)) return this.refuse(tx, session, task, 'not_here');
    const rows = (await sql<{ id: string; name: string; private: boolean }>`select c.id, c.name, c.visibility = 'private' as private
      from channels c where c.tenant_id = ${session.tenantId} and br_channel_role(c.tenant_id, c.id) = 'owner'
        and c.unit_id is null and not c.archived and strpos(lower(c.name), lower(${query})) > 0
      order by c.name, c.id limit ${changeDraftLimits.search_results}`.execute(tx)).rows;
    return { outcome: 'ok', channels: rows.map((row) => ({ ...row, name: changeDraftName(row.name) })) };
  }

  /**
   * One draft. The caller holds the membership lock, taken before the task's row as every tier change does. "No such
   * person", "no such channel" and "not yours to change" are one answer.
   */
  async create(tx: DbTransaction, session: DbSession, task: TaskRow, input: ChangeDraftCreate): Promise<z.input<typeof changeDraftCreateResult>> {
    if (!await this.open(tx, session, task)) return this.refuse(tx, session, task, 'not_here', input.kind);
    // One card per run, a cancelled one too. The task's row is held, so two calls at once are counted one after the other.
    if ((await sql`select 1 from staff_change_drafts where tenant_id = ${session.tenantId} and task_id = ${task.id} limit 1`
      .execute(tx)).rows.length > 0) return this.refuse(tx, session, task, 'one_per_run', input.kind);
    await expireDrafts(tx, this.audit, session.tenantId);
    const to = input.kind === 'tier' ? input.to_tier : input.kind === 'invite' ? input.tier : null;
    if (!await this.sync.check(tx, session, permissionFor(input.kind, to))) {
      return this.refuse(tx, session, task, 'not_found', input.kind);
    }
    const id = 'chd_' + randomUUID().replaceAll('-', '');
    const subject = input.kind === 'invite' ? null : input.member_id;
    const channelIds = input.kind === 'invite' ? [...new Set(input.channel_ids)] : null;
    const answer = (await sql<{ answer: string }>`select br_create_change_draft(${id}, ${task.id}, ${input.kind}, ${subject}, ${to},
      ${input.kind === 'channel' ? input.channel_id : null}, ${input.kind === 'invite' ? input.email : null}, ${channelIds}::text[],
      ${input.kind === 'invite' ? input.valid_days : null}) as answer`.execute(tx)).rows.at(0)?.answer;
    if (answer !== 'ok') {
      const reason = answer === 'limit' || answer === 'duplicate' || answer === 'not_here' ? answer : 'not_found';
      return this.refuse(tx, session, task, reason, input.kind);
    }
    await this.audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'change_draft.created', objectId: id,
      metadata: metadataOf({ kind: input.kind, agent_id: task.agent_id, subject_id: subject }) });
    const row = (await openDrafts(tx, session, id)).at(0);
    if (!row) throw new Error('The new change draft is not readable');
    return { outcome: 'drafted', id, expires_at: row.expires_at.toISOString() };
  }
}

// ---- The person's half ------------------------------------------------------------------------------------------------

interface DraftRow {
  id: string; agent_id: string; kind: ChangeDraftKind; subject_id: string | null; to_tier: DraftTier | null; channel_id: string | null;
  email: string | null; channel_ids: string[] | null; valid_days: number | null; created_at: Date; expires_at: Date;
}

const closedMessage = '這張卡已經結案或過期。';
const invitedMessage = '這個信箱已經是成員，或已經有一個還沒用的邀請。';
const changedMessage = '資料已經變了，沒有套用。請看過新的內容再決定。';

/** The caller's own open drafts, newest first. RLS leaves out everybody else's. */
async function openDrafts(tx: DbTransaction, session: DbSession, id?: string) {
  return (await sql<DraftRow>`select id, agent_id, kind, subject_id, to_tier, channel_id, email, channel_ids, valid_days, created_at, expires_at
    from staff_change_drafts where tenant_id = ${session.tenantId} and requested_by = ${session.userId} and status = 'open'
      and expires_at > now() ${id ? sql`and id = ${id}` : sql``}
    order by created_at desc, id desc`.execute(tx)).rows;
}

/** The caller's own that ended without a press lately, so that a card never just disappears. The answer has its kind and
 *  how and when it ended, nothing about the person, the role or the channel. */
async function endedDrafts(tx: DbTransaction, session: DbSession) {
  const rows = (await sql<ClosedRow & { status: 'expired' | 'void'; created_at: Date; ended_at: Date }>`select id, agent_id, kind, created_at,
      case status when 'void' then 'void' else 'expired' end as status, coalesce(decided_at, expires_at) as ended_at
    from staff_change_drafts where tenant_id = ${session.tenantId} and requested_by = ${session.userId}
      and (status in ('expired', 'void') or (status = 'open' and expires_at <= now()))
      and coalesce(decided_at, expires_at) > now() - make_interval(days => ${changeDraftLimits.ended_days}::int)
    order by created_at desc, id desc limit ${changeDraftLimits.daily}`.execute(tx)).rows;
  return rows.map(({ id, agent_id, kind, status, created_at, ended_at }): ChangeDraftEnded =>
    ({ id, agent_id, kind, status, created_at: created_at.toISOString(), ended_at: ended_at.toISOString() }));
}

async function subjectOf(tx: DbTransaction, session: DbSession, id: string, core: boolean) {
  const row = (await sql<{ name: string; email: string; departments: string[] }>`select u.name, u.email,
      ${departmentsOf(session.tenantId)} as departments
    from "member" m join "user" u on u.id = m."userId"
    where m."organizationId" = ${session.tenantId} and u.id = ${id}`.execute(tx)).rows.at(0);
  if (!row) return null;
  return { id, name: changeDraftName(row.name), departments: row.departments.map(changeDraftName),
    ...(core ? { email: row.email } : { id_end: id.slice(-6) }) };
}

type WithoutVersion<View> = View extends unknown ? Omit<View, 'version'> : never;
type Card = WithoutVersion<ChangeDraftView>;

/** The card as it stands now, every field read here. Null when what it is about is gone. */
async function cardOf(tx: DbTransaction, session: DbSession, row: DraftRow, viewer: 'core' | 'inner'): Promise<Card | null> {
  const base = { id: row.id, agent_id: row.agent_id, status: 'open' as const, created_at: row.created_at.toISOString(),
    expires_at: row.expires_at.toISOString() };
  if (row.kind === 'invite') {
    const { email, to_tier: tier, channel_ids: ids, valid_days: days } = row;
    if (!email || !tier || !ids || !days) return null;
    const channels = (await sql<{ id: string; name: string }>`select id, name from channels where tenant_id = ${session.tenantId}
      and id = any(${ids}::text[]) order by name, id`.execute(tx)).rows;
    const own = (await sql<{ email: string }>`select email from "user" where id = ${session.userId}`.execute(tx)).rows.at(0)?.email;
    if (channels.length !== ids.length || !own) return null;
    return { ...base, kind: 'invite', email, tier, channels: channels.map((channel) => ({ ...channel, name: changeDraftName(channel.name) })),
      valid_days: days, outside_domain: outsideDomain(email, own) };
  }
  const subject = row.subject_id === null ? null : await subjectOf(tx, session, row.subject_id, viewer === 'core');
  if (!subject) return null;
  if (row.kind === 'tier') {
    const to = row.to_tier;
    const from = (await sql<{ tier: Tier }>`select tier from br_authz_tiers_for_core() where user_id = ${subject.id}`.execute(tx)).rows.at(0)?.tier;
    if (!to || !from) return null;
    const left = (await sql`select channel_id from br_tier_lowered_channels(${subject.id}, ${to})`.execute(tx)).rows.length;
    return { ...base, kind: 'tier', subject, from_tier: from, to_tier: to, max_level_before: tierCapabilities[from].max_data_level,
      max_level_after: tierCapabilities[to].max_data_level, channels_left: left };
  }
  // First what is there from before: it holds the channel's row, so its name and level read next stay until the commit.
  const past = (await sql<{ has_messages: boolean; has_files: boolean; folders: string[]; has_shared_docs: boolean }>`select
    has_messages, has_files, folders, has_shared_docs from br_change_draft_channel_past(${row.channel_id})`.execute(tx)).rows.at(0);
  const channel = (await sql<{ id: string; name: string; private: boolean; level: DataLevel }>`select id, name,
    visibility = 'private' as private, data_level as level from channels
    where tenant_id = ${session.tenantId} and id = ${row.channel_id}`.execute(tx)).rows.at(0);
  if (!past || !channel) return null;
  return { ...base, kind: 'channel', subject, channel: { ...channel, name: changeDraftName(channel.name) },
    past_messages: past.has_messages, past_files: past.has_files, folders: past.folders.map(changeDraftName),
    shared_docs: past.has_shared_docs };
}

/** With its version: everything on the card, as one value. */
const withVersion = (card: Card) =>
  changeDraftView.parse({ ...card, version: createHash('sha256').update(JSON.stringify(card)).digest('hex') });

export interface ChangeDraftRouteOptions {
  /** Off: every route answers as if it did not exist. */
  enabled: boolean;
  sync: AuthzSync;
  changes: TierChanges;
  /** Missing where the server signs nobody in itself: an invitation then answers UNAVAILABLE. */
  invite?: InvitationMaker | undefined;
  /** Changes per person; default 20 a minute. */
  limiter?: RateLimiter | undefined;
}

export function changeDraftRoutes(db: Db, audit: Audit, { enabled, sync, changes, invite, limiter }: ChangeDraftRouteOptions) {
  const slots = limiter ?? slidingWindowLimiter(20, 60_000);
  const routes = new Hono<{ Variables: { session: DbSession } }>();
  routes.use('/change-drafts/*', async (c, next) => {
    c.header('cache-control', 'no-store');
    if (!enabled) throw new ApiError('NOT_FOUND');
    await next();
  });
  const takeSlot = (session: DbSession) => {
    if (!slots.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
  };
  const viewer = async (tx: DbTransaction) => {
    const tier = await preparerTier(tx);
    if (!tier) throw new ApiError('NOT_FOUND');
    return tier;
  };

  routes.get('/change-drafts', async (c) => {
    const session = c.get('session');
    const list = await withSession(db, session, async (tx) => {
      const tier = await viewer(tx);
      const cards: ChangeDraftView[] = [];
      for (const row of await openDrafts(tx, session)) {
        const card = await cardOf(tx, session, row, tier);
        if (card) cards.push(withVersion(card));
      }
      return { items: cards, ended: await endedDrafts(tx, session) };
    });
    return c.json(changeDraftList.parse(list));
  });

  routes.get('/change-drafts/:id', async (c) => {
    const session = c.get('session');
    const card = await withSession(db, session, async (tx) => {
      const tier = await viewer(tx);
      const row = (await openDrafts(tx, session, c.req.param('id'))).at(0);
      return row ? cardOf(tx, session, row, tier) : null;
    });
    if (!card) throw new ApiError('NOT_FOUND');
    return c.json(withVersion(card));
  });

  /** Under the lock every tier change takes. 404 for a draft that is not the caller's; `open` false when it has ended. */
  const own = async (tx: DbTransaction, session: DbSession, id: string) => {
    await lockMembership(tx, session.tenantId);
    const tier = await viewer(tx);
    const row = (await sql<ClosedRow & { open: boolean }>`select id, kind, agent_id, subject_id, status = 'open' as open
      from staff_change_drafts where tenant_id = ${session.tenantId} and id = ${id} and requested_by = ${session.userId}`
      .execute(tx)).rows.at(0);
    if (!row) throw new ApiError('NOT_FOUND');
    return { tier, row };
  };
  const close = async (tx: DbTransaction, id: string, status: 'applied' | 'cancelled' | 'void') =>
    (await sql<{ ok: boolean }>`select br_close_change_draft(${id}, ${status}) as ok`.execute(tx)).rows.at(0)?.ok === true;

  /** Makes the change with the caller's own permissions. Answers what to do once it is committed. */
  const act = async (tx: DbTransaction, session: DbSession, headers: Headers, draft: DraftRow): Promise<{ after?: () => Promise<unknown>; inviteUrl?: string }> => {
    if (draft.kind === 'tier' && draft.subject_id && draft.to_tier) {
      const { work } = await changes.changeTier(tx, session, draft.subject_id, draft.to_tier);
      return { after: () => changes.publish(session.tenantId, work) };
    }
    if (draft.kind === 'channel' && draft.subject_id && draft.channel_id) {
      const channelId = draft.channel_id;
      const [status] = await addChannelMember(tx, session, { audit, sync }, channelId, draft.subject_id, { plain: true });
      if (status !== 201) throw new ApiError('CONFLICT', changedMessage);
      return { after: () => sync.flush(session.tenantId, [{ type: 'channel', id: channelId }]) };
    }
    if (draft.kind === 'invite' && draft.email && draft.to_tier && draft.channel_ids && draft.valid_days) {
      if (!invite) throw new ApiError('UNAVAILABLE');
      const made = await invite(tx, session, headers, { email: draft.email, tier: draft.to_tier, channelIds: draft.channel_ids,
        expiresAt: new Date(Date.now() + draft.valid_days * 86_400_000) }).catch((error: unknown) => {
        // Somebody already a member, or an invitation to the same address that is still open. A wait for Computer Use
        // is a 400 too, and keeps its own words.
        if (error instanceof ApiError && error.code === 'BAD_REQUEST' && error.message !== computerUseRunningText) {
          throw new ApiError('CONFLICT', invitedMessage);
        }
        throw error;
      });
      return { inviteUrl: made.invite_url };
    }
    throw new ApiError('CONFLICT', changedMessage);
  };

  routes.post('/change-drafts/:id/apply', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const id = c.req.param('id');
    const input = changeDraftApply.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    const done = await retryDeadlockOnce(() => withSession(db, session, async (tx) => {
      const before = await own(tx, session, id);
      // A draft that ends here because something changed is committed as void before the 409.
      if (before.row.open) await voidStaleDrafts(tx, audit, session.tenantId);
      const draft = (await openDrafts(tx, session, id)).at(0);
      if (!draft) return null;
      if (!await sync.check(tx, session, permissionFor(draft.kind, draft.to_tier))) throw new ApiError('FORBIDDEN');
      const holds = (await sql<{ ok: boolean }>`select br_change_draft_holds(${id}) as ok`.execute(tx)).rows.at(0)?.ok === true;
      const card = holds ? await cardOf(tx, session, draft, before.tier) : null;
      if (!card) {
        await close(tx, id, 'void');
        await recordVoided(tx, audit, session.tenantId);
        return null;
      }
      // The same people and channel, but not what the person saw: nothing changes and the card is drawn again.
      if (withVersion(card).version !== input.data.version) throw new ApiError('CONFLICT', changedMessage);
      await requireDesktopProof(tx, session, { kind: 'change_draft', id, answer: 'apply', issuedAt: draft.created_at },
        input.data.desktop_proof);
      if (!await close(tx, id, 'applied')) throw new ApiError('CONFLICT', closedMessage);
      const result = await act(tx, session, c.req.raw.headers, draft);
      await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'change_draft.applied', objectId: id,
        metadata: metadataOf(draft) });
      return result;
    }));
    if (!done) throw new ApiError('CONFLICT', closedMessage);
    await done.after?.();
    return c.json(changeDraftApplied.parse({ id, status: 'applied', ...(done.inviteUrl && { invite_url: done.inviteUrl }) }));
  });

  routes.post('/change-drafts/:id/cancel', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const id = c.req.param('id');
    await withSession(db, session, async (tx) => {
      const { row } = await own(tx, session, id);
      if (!await close(tx, id, 'cancelled')) throw new ApiError('CONFLICT', closedMessage);
      await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'change_draft.cancelled', objectId: id,
        metadata: metadataOf(row) });
    });
    return c.body(null, 204);
  });

  return routes;
}

