import { Hono } from 'hono';
import { sql } from 'kysely';
import { auditOutcome, auditParts, auditShownRule, shownAuditActions } from '@brain-ripple/audit';
import type { AuditMetadata, AuditReadableKind } from '@brain-ripple/audit';
import { AgentId, hiddenAgentId, UserId } from '@brain-ripple/contracts';
import { auditRecordApiPaths, auditRecordPage, auditRecordQuery } from '@brain-ripple/contracts/audit-records';
import type { AuditRecordQuery, AuditRecordView } from '@brain-ripple/contracts/audit-records';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import type { AgentAccess } from './agents.ts';
import type { AuthzSync } from './authz-sync.ts';
import type { DbSession, DbTransaction, openDb } from './db.ts';
import { openableCardIds } from './dispatch-routes.ts';
import { ApiError } from './http.ts';
import { requireWorkspaceAdmin } from './members.ts';
import { openableChannelPromotionIds } from './promotions.ts';
import { slidingWindowLimiter } from './rate-limit.ts';
import type { RateLimiter } from './rate-limit.ts';
import { readableLevels } from './work-claims.ts';

type Db = ReturnType<typeof openDb>;

export interface AuditScan {
  /** Records read at a time, and how many times at most in one request. */
  rows: number;
  batches: number;
  /** For the whole scan. At its start, and before each read of records and each kind checked, a statement may take what is left of it, or leastMs if that is more. */
  budgetMs: number;
  /** The clock of the budget, in milliseconds. */
  now: () => number;
}
const usualScan: AuditScan = { rows: 500, batches: 10, budgetMs: 2000, now: () => performance.now() };
/** A statement of the scan is allowed at least this, so that a short one does not fail when the budget is nearly used. */
const leastMs = 250;
/** The limit of each statement after the scan: the names, and whether the caller is still the admin. */
const closingMs = 1000;
/** Record times follow the order of the records but for the difference between the clocks of the servers: this much is allowed for. */
const clockSlackMs = 5 * 60_000;

export interface AuditRecordOptions {
  sync: AuthzSync;
  agents: AgentAccess;
  /** Requests of one person in one company, as this server counts them; default 30 a minute. */
  limiter?: RateLimiter;
  scan?: Partial<AuditScan>;
  /** Called between the scan and the last check that the caller is still the admin. */
  onScanned?: () => Promise<void>;
  /** Told the ids of the returned records whose actor_id is left out, never what it is. Default: a warning of the server. */
  log?: (message: string) => void;
}

interface Candidate {
  id: string; recorded_at: Date; action: string; actor_id: string | null; object_id: string | null; metadata: AuditMetadata;
}
/** A record whose action, person, object or time is not asked for comes back without its content. */
type ScannedRow = { id: string; seq: string; past: boolean } & ({ matches: true } & Omit<Candidate, 'id'> | { matches: false });
/** What can be opened, with the channel that holds it, or null when no channel is part of the check. */
type Opened = ReadonlyMap<string, string | null>;
interface ShownRecord { row: Candidate; parts: NonNullable<ReturnType<typeof auditParts>>; blocked: boolean }

const withoutChannel = (ids: Iterable<string>): Opened => new Map([...ids].map((id) => [id, null]));

const limitStatements = (tx: DbTransaction, ms: number) =>
  sql`select set_config('statement_timeout', ${String(Math.ceil(ms))}, true)`.execute(tx);

function readQuery(queries: Record<string, string[]>): AuditRecordQuery {
  const lists = ['action', 'exclude_action'];
  const query = auditRecordQuery.safeParse(Object.fromEntries(Object.entries(queries)
    .map(([key, values]) => [key, lists.includes(key) || values.length !== 1 ? values : values[0]])));
  if (!query.success) throw new ApiError('BAD_REQUEST');
  // One answer for a name that does not exist and for one that is not shown.
  const named = [...query.data.action ?? [], ...query.data.exclude_action ?? []];
  if (named.some((action) => !auditShownRule(action))) throw new ApiError('BAD_REQUEST');
  return query.data;
}

/** What the caller can open now. The levels and the name of each Agent are asked for once in a request. */
class Reader {
  readonly agentNames = new Map<string, string | null>();
  private levels: Promise<DataLevel[]> | undefined;
  private readonly tx: DbTransaction;
  private readonly session: DbSession;
  private readonly sync: AuthzSync;
  private readonly agents: AgentAccess;

  constructor(tx: DbTransaction, session: DbSession, sync: AuthzSync, agents: AgentAccess) {
    this.tx = tx;
    this.session = session;
    this.sync = sync;
    this.agents = agents;
  }

  private myLevels() {
    this.levels ??= readableLevels(this.sync, this.tx, this.session);
    return this.levels;
  }

  async seesAgents(ids: readonly string[]) {
    const unknown = [...new Set(ids)].filter((id) => !this.agentNames.has(id));
    const names = await this.agents.visibleNames(this.tx, this.session, unknown);
    for (const id of unknown) this.agentNames.set(id, names.get(id) ?? null);
    return new Set(ids.filter((id) => typeof this.agentNames.get(id) === 'string'));
  }

  /** Rows of a table whose own page asks row security only. */
  private async rows(table: string, ids: readonly string[]) {
    return withoutChannel((await sql<{ id: string }>`select id from ${sql.table(table)}
      where tenant_id = ${this.session.tenantId} and id = any(${ids}::text[])`.execute(this.tx)).rows.map((row) => row.id));
  }

  /** As rows, for a table whose own page also asks for the data level of the row. */
  private async levelRows(table: string, ids: readonly string[]) {
    return withoutChannel((await sql<{ id: string }>`select id from ${sql.table(table)}
      where tenant_id = ${this.session.tenantId} and id = any(${ids}::text[])
        and data_level = any(${await this.myLevels()}::text[])`.execute(this.tx)).rows.map((row) => row.id));
  }

  /** The channel of each id. Row security shows messages and files of channels the person reads. */
  private async inChannels(table: string, ids: readonly string[]): Promise<Opened> {
    return new Map((await sql<{ id: string; channel_id: string }>`select id, channel_id from ${sql.table(table)}
      where tenant_id = ${this.session.tenantId} and id = any(${ids}::text[])`.execute(this.tx)).rows
      .map((row) => [row.id, row.channel_id]));
  }

  /** For each kind, how it is decided which objects the caller can open. */
  private readonly opened: Record<AuditReadableKind, (ids: readonly string[]) => Promise<Opened>> = {
    goal: (ids) => this.rows('goals', ids),
    space: (ids) => this.rows('spaces', ids),
    wait: (ids) => this.rows('waits', ids),
    source: (ids) => this.rows('sources', ids),
    run_record: (ids) => this.rows('run_records', ids),
    schedule: (ids) => this.rows('schedules', ids),
    work_item: (ids) => this.levelRows('work_items', ids),
    decision: (ids) => this.levelRows('decisions', ids),
    message: (ids) => this.inChannels('messages', ids),
    channel_file: (ids) => this.inChannels('channel_files', ids),
    agent: async (ids) => withoutChannel(await this.seesAgents(ids)),
    table: async (ids) => withoutChannel((await sql<{ id: string }>`select t.id from data_tables t
      where t.tenant_id = ${this.session.tenantId} and t.id = any(${ids}::text[])
        and br_dt_can_read(t.tenant_id, t.id)`.execute(this.tx)).rows.map((row) => row.id)),
    dispatch_card: async (ids) => withoutChannel(await openableCardIds(this.tx, this.session, await this.myLevels(), ids)),
    promotion: async (ids) =>
      withoutChannel(await openableChannelPromotionIds(this.tx, this.session, await this.myLevels(), ids)),
  };

  /** The records that may be returned, in their order. `ready` is called before the check of each kind. */
  async shown(rows: readonly Candidate[], ready: () => Promise<void>): Promise<ShownRecord[]> {
    const candidates = rows.flatMap((row) => {
      const rule = auditShownRule(row.action);
      const parts = auditParts(row.action, row.metadata);
      return rule && parts ? [{ row, rule, parts }] : [];
    });
    const wanted = new Map<AuditReadableKind, Set<string>>();
    for (const { row, rule } of candidates) {
      if (rule.show !== 'readable' || row.object_id === null) continue;
      const ids = wanted.get(rule.object) ?? new Set<string>();
      wanted.set(rule.object, ids.add(row.object_id));
    }
    const opened = new Map<string, Opened>();
    for (const [kind, ids] of wanted) {
      await ready();
      opened.set(kind, await this.opened[kind]([...ids]));
    }
    const visible = candidates.filter(({ row, rule, parts }) => {
      if (rule.show === 'always') return true;
      const channel = row.object_id === null ? undefined : opened.get(rule.object)?.get(row.object_id);
      // Here a record about a message or a file must also name the channel that holds it.
      return channel === null || (channel !== undefined && channel === parts.conversationId);
    });
    return visible.map(({ row, parts }) => ({ row, parts, blocked: auditOutcome(row.action, row.metadata) === 'blocked' }));
  }
}

async function batchOf(tx: DbTransaction, tenantId: string, query: AuditRecordQuery, before: string | null, rows: number) {
  const actions = (query.action ?? shownAuditActions).filter((action) => !query.exclude_action?.includes(action));
  const floor = query.from ? new Date(Date.parse(query.from) - clockSlackMs) : null;
  return (await sql<ScannedRow>`with batch as materialized (
      select id, seq, recorded_at, action, actor_id, object_id, metadata, (action = any(${actions}::text[])
        and (${query.actor_id ?? null}::text is null or actor_id = ${query.actor_id ?? null})
        and (${query.object_id ?? null}::text is null or object_id = ${query.object_id ?? null})
        and (${query.from ?? null}::timestamptz is null or recorded_at >= ${query.from ?? null}::timestamptz)
        and (${query.to ?? null}::timestamptz is null or recorded_at < ${query.to ?? null}::timestamptz)) is true as matches
      from audit_records where tenant_id = ${tenantId} ${before === null ? sql`` : sql`and seq < ${before}::bigint`}
      order by seq desc limit ${rows})
    select id, seq, matches, (${floor}::timestamptz is not null and recorded_at < ${floor}::timestamptz) as past,
      case when matches then recorded_at end as recorded_at, case when matches then action end as action,
      case when matches then actor_id end as actor_id, case when matches then object_id end as object_id,
      case when matches then metadata end as metadata
    from batch order by seq desc`.execute(tx)).rows;
}

/**
 * Every record older than `to` is before this place, if the clocks differ by no more than clockSlackMs. null: there is no record.
 * With no time left it stops at the place found so far: more records than needed may be before that one, but none of these is missed.
 */
async function startBefore(tx: DbTransaction, tenantId: string, to: string, timeLeft: () => number, ready: () => Promise<void>) {
  const limit = Date.parse(to) + clockSlackMs;
  await ready();
  const newest = (await sql<{ seq: string }>`select seq from audit_records where tenant_id = ${tenantId}
    order by seq desc limit 1`.execute(tx)).rows.at(0);
  if (!newest) return null;
  // The last record at or before `low`, if any, is older than the limit. Once `high` has moved, the last at or before `high + 1` is not.
  let low = 0n;
  let high = BigInt(newest.seq);
  while (low < high && timeLeft() > 0) {
    const middle = (low + high + 1n) / 2n;
    await ready();
    const row = (await sql<{ recorded_at: Date }>`select recorded_at from audit_records
      where tenant_id = ${tenantId} and seq <= ${middle.toString()}::bigint order by seq desc limit 1`.execute(tx)).rows.at(0);
    if (!row || row.recorded_at.getTime() < limit) low = middle; else high = middle - 1n;
  }
  return (high + 1n).toString();
}

async function placeOf(tx: DbTransaction, tenantId: string, cursor: string) {
  const row = (await sql<{ seq: string }>`select seq from audit_records
    where tenant_id = ${tenantId} and id = ${cursor}`.execute(tx)).rows.at(0);
  if (!row) throw new ApiError('BAD_REQUEST');
  return row.seq;
}

interface Scanned { found: ShownRecord[]; cursor: string | null; stopped: boolean }

async function scanRecords(
  tx: DbTransaction, tenantId: string, query: AuditRecordQuery, reader: Reader, scan: AuditScan,
): Promise<Scanned> {
  const until = scan.now() + scan.budgetMs;
  const timeLeft = () => until - scan.now();
  const ready = async () => { await limitStatements(tx, Math.max(timeLeft(), leastMs)); };
  await ready();
  let before = query.cursor ? await placeOf(tx, tenantId, query.cursor) : null;
  const none: Scanned = { found: [], cursor: null, stopped: false };
  // As for an id that does not exist, though some records of such an Agent are shown under another id.
  if (query.object_id?.startsWith('agt_') && (await reader.seesAgents([query.object_id])).size === 0) return none;
  if (before === null && query.to) before = await startBefore(tx, tenantId, query.to, timeLeft, ready);
  const found: ShownRecord[] = [];
  let last: string | null = null;
  for (let batch = 0; batch < scan.batches && (batch === 0 || timeLeft() > 0); batch++) {
    await ready();
    const rows = await batchOf(tx, tenantId, query, before, scan.rows);
    const shown = await reader.shown(rows.filter((row) => row.matches), ready);
    found.push(...(query.result === undefined ? shown : shown.filter((record) => record.blocked)));
    if (found.length > query.limit) {
      const page = found.slice(0, query.limit);
      return { found: page, cursor: page.at(-1)?.row.id ?? null, stopped: false };
    }
    const oldest = rows.at(-1);
    if (rows.length < scan.rows || !oldest || oldest.past) return { ...none, found };
    before = oldest.seq;
    last = oldest.id;
  }
  return { found, cursor: last, stopped: true };
}

/** The person that the record names. An actor_id that is not the id of a person is left out, as if there were none. */
const actorOf = (row: Candidate) => UserId.safeParse(row.actor_id).data ?? null;

/** Every wanted id in what is returned: as the actor, the object, the Agent or a detail. Callers name their schema, for the test of input limits. */
function idsIn(records: readonly ShownRecord[], wanted: (value: unknown) => boolean) {
  return [...new Set(records.flatMap(({ row, parts }) =>
    [actorOf(row), row.object_id, parts.agentId, ...parts.details.flatMap(([, value]) => value)])
    .filter((value) => wanted(value)))] as string[];
}

async function peopleOf(tx: DbTransaction, tenantId: string, ids: readonly string[]) {
  if (ids.length === 0) return [];
  const rows = (await sql<{ id: string; name: string; member: boolean }>`select u.id, u.name,
      exists (select from "member" m where m."organizationId" = ${tenantId} and m."userId" = u.id) as member
    from "user" u where u.id = any(${ids}::text[])`.execute(tx)).rows;
  const known = new Map(rows.map((row) => [row.id, row]));
  return ids.map((id) => {
    const person = known.get(id);
    return { id, name: person?.name ?? null, state: person?.member ? 'member' as const : 'left' as const };
  });
}

function toView({ row, parts, blocked }: ShownRecord, seen: ReadonlySet<string>): AuditRecordView {
  const masked = (value: string) => value.startsWith('agt_') && !seen.has(value) ? hiddenAgentId : value;
  const kind = auditShownRule(row.action)?.object ?? null;
  const details: AuditRecordView['details'] = {};
  for (const [key, value] of parts.details) {
    details[key] = typeof value === 'string' ? masked(value) : Array.isArray(value) ? value.map(masked) : value;
  }
  return {
    id: row.id, recorded_at: row.recorded_at.toISOString(), action: row.action, actor_id: actorOf(row),
    object: kind !== null && row.object_id !== null ? { kind, id: masked(row.object_id) } : null,
    agent_id: parts.agentId === null ? null : masked(parts.agentId), conversation_id: parts.conversationId,
    result: blocked ? 'blocked' : 'other', reason: parts.reason, details,
  };
}

export function auditRecordRoutes(db: Db, options: AuditRecordOptions) {
  const { sync, agents, onScanned, log = (message: string) => { console.warn(message); } } = options;
  const limiter = options.limiter ?? slidingWindowLimiter(30, 60_000);
  const scan = { ...usualScan, ...options.scan };
  const routes = new Hono<{ Variables: { session: DbSession } }>();
  // As withSessionReadOnly, but with the isolation level written out: the last check below must see a change of admin made during
  // the read. At a stricter level, which a database can have as its default, it would not.
  const run = <T>(session: DbSession, operation: (tx: DbTransaction) => Promise<T>) =>
    db.transaction().setIsolationLevel('read committed').setAccessMode('read only').execute(async (tx) => {
      await sql`select set_config('app.tenant_id', ${session.tenantId}, true), set_config('app.user_id', ${session.userId}, true)`.execute(tx);
      return operation(tx);
    });

  routes.get(auditRecordApiPaths.list.slice('/api'.length), async (c) => {
    c.header('cache-control', 'no-store');
    const session = c.get('session');
    if (!limiter.take(session.tenantId + ':' + session.userId)) {
      throw new ApiError('RATE_LIMITED', '查詢太頻繁，請稍後再試。');
    }
    const page = await run(session, async (tx) => {
      // Both before the query is read, so that the answer to anybody else does not tell whether it is well formed.
      await requireWorkspaceAdmin(tx);
      await sync.require(tx, session, 'manage_tiers');
      const query = readQuery(c.req.queries());
      const reader = new Reader(tx, session, sync, agents);
      const { found, cursor, stopped } = await scanRecords(tx, session.tenantId, query, reader, scan);
      await limitStatements(tx, closingMs);
      const seen = await reader.seesAgents(idsIn(found, (value) => AgentId.safeParse(value).success));
      const people = await peopleOf(tx, session.tenantId, idsIn(found, (value) => UserId.safeParse(value).success));
      await onScanned?.();
      // The admin may have changed since the first check. What was read is then thrown away.
      await requireWorkspaceAdmin(tx);
      const odd = found.filter(({ row }) => row.actor_id !== null && actorOf(row) === null).map(({ row }) => row.id);
      if (odd.length > 0) log('[audit] the actor of these records is not the id of a person: ' + odd.join(', '));
      return auditRecordPage.parse({
        items: found.map((record) => toView(record, seen)), people,
        agents: [...seen].map((id) => ({ id, name: reader.agentNames.get(id) })), next_cursor: cursor, scan_stopped: stopped,
      });
    }).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === '57014') {
        throw new ApiError('UNAVAILABLE', '查詢花太久，請縮小時間範圍再試。');
      }
      throw error;
    });
    return c.json(page);
  });

  return routes;
}

