import { sql } from 'kysely';
import type { Authz, GrantTuple, KbDoc, KbSpace, RoleTuple, SyncedType, Tier, TierTuple } from './authz.ts';
import type { DataTableSnapshot, TenantPermission } from '@brain-ripple/authz';
import type { UseExclusion } from '@brain-ripple/contracts/agents';
import { AuthzUnavailable } from './authz.ts';
import { LateChanges, lateLookMs, UnfinishedNotices } from './authz-late.ts';
import type { UnfinishedOptions } from './authz-late.ts';
import { defaultSyncLimits, endsWithin, limitStatements, Turns, withLimits } from './authz-sync-limits.ts';
import type { SyncLimits } from './authz-sync-limits.ts';
import { ApiError } from './http.ts';
import type { DbSession } from './db.ts';
import { sharedSyncDb, withSystemTenant } from './db.ts';
import type { DbTransaction, openDb } from './db.ts';
import type { NotifyOnCall, OnCallNotice } from './on-call.ts';

type Db = ReturnType<typeof openDb>;
type Log = (message: string) => void;
const pendingPollMs = 25;
/** How long a retry pushes before it reads what waits again. */
const retrySegmentMs = 5000;
export interface PendingWaitOptions {
  /** Longest wait before the request goes on (and its in-transaction check answers 503). Default 2000. */
  pendingWaitMs?: number;
  /** Pending longer than this means its sync is stuck (the flush failed): no waiting. Default 5000. */
  stalePendingMs?: number;
  /** Most requests of this API process waiting at once; the rest go on at once (503 if they check). Default 4. */
  maxWaiters?: number;
}
export interface PassedOverOptions {
  /** Rounds in a row an object may be passed over before `alert` is told, once. Default 10. */
  alertAfterRounds?: number;
  /** Most objects of one tenant whose rounds in a row are counted. Past it a new one is counted only in place of the one
   *  passed over longest ago, and only when that was not in the last two rounds. Default 1000. */
  maxRefusals?: number;
  /** Most tenants whose objects are counted at once. Past it another tenant's are counted once the count of one of them
   *  is empty, or once one of them had no object passed over in its last two rounds. Default 100. */
  maxCountedTenants?: number;
  /** Where the on-call notice goes; it holds only the tenant id and the object type and id, no names. Default
   *  console.error. */
  alert?: Log;
  /** Called with rough totals over the tenants after a round, a read or a check of the timers, when `alert` was told
   *  something since the last call. The timers are also checked during a round, so one round can lead to more than one call.
   *  It is not waited for; when it throws or rejects, the log says that, but not what the error was. */
  notify?: NotifyOnCall;
}
export type AuthzObjectType = SyncedType;
export interface AuthzObject { type: AuthzObjectType; id: string }

interface KbSpaceSnapshot { kind: string; channel_id: string | null; owner_id: string | null; unit_id?: string | null }
interface OrgUnitSnapshot { leads: string[]; members: string[]; agents: string[] }
interface KbDocSnapshot {
  space_id: string; level: string;
  shares: { subject: string; subject_id: string }[];
}

interface AgentSnapshot {
  owner_id: string | null; kind: string; grants: GrantTuple[]; open_to_outer: boolean; guest_ask: boolean;
  position: Tier | null; channel_scope_id: string | null;
  excluded: { subject: 'user' | 'group'; subject_id: string }[];
}

/** The agent's mark, committed before its change, was confirmed by another push before the change locked it. */
export class AgentMarkCleared extends AuthzUnavailable {
  constructor() {
    super('mark_cleared');
  }
}

/** An agent whose change is under way (withAgentHeld). `key` is written like the keys of a RetryRound. */
interface AgentHold { tenantId: string; key: string }

/** What a reconcile round passes over, by `type:id`: an object whose push failed, until the round ends, and an agent for
 *  as long as a change holds it. The two are kept apart, so the end of a change does not undo a failed push. */
class RetryRound {
  readonly tenantId: string;
  /** Whether a change held an agent of the tenant at any time in this round. That agent may still be pending, also when
   *  the round has nothing left to push. */
  leftHeld: boolean;
  private readonly failed = new Set<string>();
  /** The holds of the AuthzSync, as they are now. */
  private readonly holds: ReadonlySet<AgentHold>;

  constructor(tenantId: string, holds: ReadonlySet<AgentHold>) {
    this.tenantId = tenantId;
    this.holds = holds;
    this.leftHeld = [...holds].some((hold) => hold.tenantId === tenantId);
  }

  has(key: string) {
    return this.failed.has(key) || this.isHeld(key);
  }

  /** Keeps an object whose push failed. */
  add(key: string) {
    this.failed.add(key);
  }

  /** How many objects failed. */
  get size() {
    return this.failed.size;
  }

  private isHeld(key: string) {
    for (const hold of this.holds) if (hold.tenantId === this.tenantId && hold.key === key) return true;
    return false;
  }
}

/** Per transaction: the agents whose committed mark is checked when the transaction first marks or pushes them. */
const marksToCheck = new WeakMap<DbTransaction, Set<string>>();

const isDeadlock = (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '40P01';

/** The objects of one tenant that reconcile passed over. Every tenant has a count of its own, so that many objects of one
 *  do not take the place of another's, nor what on-call was told about them. */
class PassedOverCount {
  private readonly log: Log;
  private readonly alert: Log;
  private readonly alertAfterRounds: number;
  private readonly maxRefusals: number;
  /** Rounds in a row an object was passed over by reconcile; gone once it is confirmed. The one passed over longest
   *  ago comes first. */
  private readonly refusals = new Map<string, number>();
  /** Whether `alert` was told that more than `maxRefusals` are passed over; told again once fewer are counted. */
  private refusalsFullTold = false;
  /** The counted objects that were passed over in the round under way, and in the one before it. */
  private thisRound = new Set<string>();
  private lastRound = new Set<string>();

  constructor(log: Log, alert: Log, alertAfterRounds: number, maxRefusals: number) {
    this.log = log;
    this.alert = alert;
    this.alertAfterRounds = alertAfterRounds;
    this.maxRefusals = maxRefusals;
  }

  /** Counts the rounds in a row in which `object` failed while the service took the next one, and says so; at
   *  `alertAfterRounds` it also tells on-call, and once when more than `maxRefusals` are passed over. */
  private passedOver(tenantId: string, object: AuthzObject) {
    const key = tenantId + ' ' + object.type + ':' + object.id;
    const rounds = (this.refusals.get(key) ?? 0) + 1;
    if (this.refusals.size < this.maxRefusals) this.refusalsFullTold = false;
    // Set last, so that the first one is the one passed over longest ago.
    this.refusals.delete(key);
    this.refusals.set(key, rounds);
    if (this.refusals.size > this.maxRefusals) {
      const oldest = this.refusals.keys().next();
      if (!oldest.done) this.refusals.delete(oldest.value);
      if (!this.refusalsFullTold) {
        this.refusalsFullTold = true;
        this.tellOnCall('[authz] alert: more than ' + String(this.maxRefusals) + ' objects are passed over at once; the one '
          + 'passed over longest ago counts its rounds in a row from one again');
      }
    }
    this.log('[authz] ' + object.type + ' ' + object.id + ' failed ' + String(rounds) + ' rounds in a row while the next one '
      + 'went through; it stays pending and the rest go on');
    if (rounds === this.alertAfterRounds) {
      this.tellOnCall('[authz] alert: ' + object.type + ' ' + object.id + ' of ' + tenantId + ' failed ' + String(rounds)
        + ' rounds in a row while the next one went through; it stays pending until the permission service takes it');
    }
  }

  /** Tells on-call; when `alert` throws, the message goes to the log and the retry goes on. */
  private tellOnCall(message: string) {
    try {
      this.alert(message);
    } catch {
      this.log(message + ' (the on-call notice could not be sent)');
    }
  }

  /**
   * Counts an object that was passed over. When `maxRefusals` are counted and all of them were passed over in this round
   * or the last, those keep their places: a new one is not counted, and on-call is told so once.
   */
  pass(tenantId: string, object: AuthzObject) {
    const key = tenantId + ' ' + object.type + ':' + object.id;
    if (!this.refusals.has(key) && this.refusals.size >= this.maxRefusals && this.isOldestRecent()) {
      if (!this.refusalsFullTold) {
        this.refusalsFullTold = true;
        this.tellOnCall('[authz] alert: more than ' + String(this.maxRefusals) + ' objects are passed over at once; those of '
          + tenantId + ' past that number are not counted one by one');
      }
      return;
    }
    this.thisRound.add(key);
    this.passedOver(tenantId, object);
  }

  /** Ends the rounds in a row of an object that was confirmed. */
  confirmed(key: string) {
    this.refusals.delete(key);
  }

  /** A round of the tenant begins; it counts as one however it ends. */
  nextRound() {
    this.lastRound = this.thisRound;
    this.thisRound = new Set();
  }

  get isEmpty() {
    return this.refusals.size === 0;
  }

  /** How many objects are counted. */
  get size() {
    return this.refusals.size;
  }

  /** Whether no object was passed over in this round and the last. */
  get isQuiet() {
    return this.thisRound.size === 0 && this.lastRound.size === 0;
  }

  /** Whether the one passed over longest ago, and so every one counted, was passed over in this round or the last. */
  private isOldestRecent() {
    const oldest = this.refusals.keys().next();
    return !oldest.done && (this.thisRound.has(oldest.value) || this.lastRound.has(oldest.value));
  }
}

export class AuthzSync {
  readonly authz: Authz;
  /** What has waited for the permission service for too long. */
  readonly late: LateChanges;
  private readonly unfinished: UnfinishedNotices;
  /** When the retry was last started. */
  private startedAt = 0;
  /** The tenants whose objects the rebuild of the last start has not marked. */
  private unmarked = new Set<string>();
  private readonly db: Db;
  private readonly log: Log;
  private readonly alert: Log;
  private readonly notify: NotifyOnCall | undefined;
  /** Whether `alert` was told something since `notifyOnCall` last handed the totals over. */
  private hasAlerted = false;
  private readonly alertAfterRounds: number;
  private readonly maxRefusals: number;
  private readonly maxCountedTenants: number;
  private timer: NodeJS.Timeout | undefined;
  private lookTimer: NodeJS.Timeout | undefined;
  // A round, or a read, that falls due while one is under way and another waits is not added.
  private looking = new Turns();
  private running = new Turns();
  private stopped = false;
  /** By tenant: its objects that were passed over. A tenant without any has no entry. */
  private readonly counts = new Map<string, PassedOverCount>();
  /** Ends the rounds in a row of a confirmed object, and with the last one of its tenant the count. The key starts with
   *  the tenant id. */
  private readonly refusals = {
    delete: (key: string) => {
      const tenantId = key.slice(0, key.indexOf(' '));
      const count = this.counts.get(tenantId);
      count?.confirmed(key);
      if (count?.isEmpty) this.counts.delete(tenantId);
    },
  };
  /** Objects that ended a reconcile round as the second failed push in a row; they go last until one is confirmed. */
  private readonly deferred = new Set<string>();
  /** One entry per change under way, so that two changes of one agent hold it until both have ended. */
  private readonly holds = new Set<AgentHold>();
  private readonly rounds = new Set<RetryRound>();
  /** Milliseconds that only go forward; a test may bring its own clock. */
  private readonly now: () => number;
  pendingWaitMs: number;
  stalePendingMs: number;
  maxWaiters: number;
  private waiters = 0;
  private readonly ownSyncDb: Db | undefined;
  private readonly limits: SyncLimits;

  constructor(db: Db, authz: Authz, log: Log = (message) => { console.warn(message); },
    options: { syncDb?: Db; now?: () => number; limits?: Partial<SyncLimits> } & PendingWaitOptions & PassedOverOptions & UnfinishedOptions = {}) {
    this.db = db;
    this.ownSyncDb = options.syncDb;
    this.limits = { ...defaultSyncLimits, ...options.limits };
    this.authz = authz;
    this.log = log;
    const alert = options.alert ?? ((message: string) => { console.error(message); });
    this.alert = (message) => {
      this.hasAlerted = true;
      alert(message);
    };
    this.notify = options.notify;
    this.alertAfterRounds = options.alertAfterRounds ?? 10;
    this.maxRefusals = options.maxRefusals ?? 1000;
    this.maxCountedTenants = options.maxCountedTenants ?? 100;
    const { alertUnfinishedAfterMs = 10 * 60_000, repeatUnfinishedMs = 60 * 60_000 } = options;
    for (const [name, value] of [
      ['alertAfterRounds', this.alertAfterRounds],
      ['maxRefusals', this.maxRefusals],
      ['maxCountedTenants', this.maxCountedTenants],
      ['alertUnfinishedAfterMs', alertUnfinishedAfterMs],
      ['repeatUnfinishedMs', repeatUnfinishedMs],
    ] as const) {
      if (!Number.isInteger(value) || value < 1) throw new Error(name + ' must be a whole number of 1 or more');
    }
    this.pendingWaitMs = options.pendingWaitMs ?? 2000;
    this.stalePendingMs = options.stalePendingMs ?? 5000;
    this.maxWaiters = options.maxWaiters ?? 4;
    this.now = options.now ?? (() => performance.now());
    this.late = new LateChanges(() => this.syncDb, log, this.now);
    this.unfinished = new UnfinishedNotices(log, this.alert, this.now, alertUnfinishedAfterMs, repeatUnfinishedMs);
  }

  /** The pool of the sync. A transaction opened through it that gets no connection in time, or a statement of which takes
   *  too long, fails: what it was to confirm stays pending. */
  get syncDb(): Db {
    return withLimits(this.ownSyncDb ?? sharedSyncDb(), this.limits);
  }

  async awaitTenantSynced(tenantId: string) {
    const read = () => withSystemTenant(this.db, tenantId, async (tx) => (await sql<{ pending: boolean; age_ms: number }>`
      select version <> synced_version as pending, (extract(epoch from clock_timestamp() - updated_at) * 1000)::float8 as age_ms
      from authz_sync where tenant_id = ${tenantId} and object_type = 'tenant' and object_id = ${tenantId}`.execute(tx)).rows.at(0));
    let state = await read();
    if (!state?.pending) return;
    if (state.age_ms >= this.stalePendingMs) {
      this.log('[authz] pending for ' + String(Math.round(state.age_ms)) + ' ms (sync stuck); not waiting');
      return;
    }
    if (this.waiters >= this.maxWaiters) {
      this.log('[authz] ' + String(this.waiters) + ' requests already waiting; not waiting');
      return;
    }
    this.waiters += 1;
    const started = Date.now();
    try {
      while (state?.pending && state.age_ms < this.stalePendingMs && Date.now() - started < this.pendingWaitMs) {
        await new Promise((resolve) => setTimeout(resolve, pendingPollMs));
        state = await read();
      }
    } finally {
      this.waiters -= 1;
    }
    const waited = Date.now() - started;
    this.log(state?.pending ? '[authz] still pending after ' + String(waited) + ' ms; going on (503 if checked)'
      : '[authz] waited ' + String(waited) + ' ms for a pending sync');
  }

  async check(tx: DbTransaction, session: DbSession, permission: TenantPermission) {
    return this.checkSynced(tx, session.tenantId, [{ type: 'tenant', id: session.tenantId }],
      () => this.authz.checkTenant(session.tenantId, session.userId, permission));
  }

  async require(tx: DbTransaction, session: DbSession, permission: TenantPermission) {
    if (!await this.check(tx, session, permission)) throw new ApiError('FORBIDDEN');
  }

  /** Whether a company agent holds a tenant permission (read_* only; abilities are for people). */
  async agentHolds(tx: DbTransaction, tenantId: string, agentId: string, permission: TenantPermission) {
    return this.checkSynced(tx, tenantId, [{ type: 'tenant', id: tenantId }, { type: 'agent', id: agentId }],
      () => this.authz.checkAgentTenant(tenantId, agentId, permission));
  }

  /** A company agent's use level on the next agent of a chain. */
  async agentUses(tx: DbTransaction, tenantId: string, actingAgentId: string, agentId: string) {
    return this.checkSynced(tx, tenantId, [{ type: 'tenant', id: tenantId }, { type: 'agent', id: actingAgentId },
      { type: 'agent', id: agentId }], () => this.authz.agentUseLevel(tenantId, actingAgentId, agentId));
  }

  async positionMatches(tx: DbTransaction, tenantId: string, agentId: string, position: Tier | null) {
    return this.checkSynced(tx, tenantId, [{ type: 'agent', id: agentId }], async () => {
      const stored = await this.authz.agentPosition(tenantId, agentId);
      const expected = position === null ? [] : [position];
      const same = (values: readonly string[]) => values.length === expected.length && values.every((value, index) => value === expected[index]);
      return same(stored.object) && same(stored.subject);
    });
  }

  async canJoinPublic(tx: DbTransaction, session: DbSession, id: string) {
    return this.checkSynced(tx, session.tenantId, [{ type: 'tenant', id: session.tenantId }, { type: 'channel', id }],
      () => this.authz.canJoinPublic(session.tenantId, session.userId, id));
  }

  private async checkSynced<T>(tx: DbTransaction, tenantId: string, objects: AuthzObject[], check: () => Promise<T>) {
    const keys = objects.map(({ type, id }) => sql`(object_type = ${type} and object_id = ${id})`);
    const versions = async () => {
      const { rows } = await sql<{ version: string; synced_version: string }>`select version, synced_version
        from authz_sync where tenant_id = ${tenantId} and (${sql.join(keys, sql` or `)})
        order by object_type, object_id`.execute(tx);
      if (rows.some((row) => row.version !== row.synced_version)) throw new AuthzUnavailable('unsynced');
      return rows.map((row) => row.version).join('|');
    };
    const before = await versions();
    const allowed = await check();
    if (before !== await versions()) throw new AuthzUnavailable('changed');
    return allowed;
  }

  /** In the transaction that changes the object. Locks the sync row until commit. */
  async markPending(tx: DbTransaction, tenantId: string, objects: readonly AuthzObject[]) {
    for (const object of objects) {
      await this.checkExpectedMark(tx, tenantId, object);
      await sql`select br_authz_mark_pending(${tenantId}, ${object.type}, ${object.id})`.execute(tx);
    }
  }

  /** markPending for many objects in one statement. Locks them in a fixed order, whatever order they come in. */
  async markAllPending(tx: DbTransaction, tenantId: string, objects: readonly AuthzObject[]) {
    if (objects.length === 0) return;
    const unique = new Map(objects.map((object) => [object.type + ':' + object.id, object]));
    const sorted = [...unique].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, object]) => object);
    for (const object of sorted) await this.checkExpectedMark(tx, tenantId, object);
    await sql`select br_authz_mark_pending(${tenantId}, o.type, o.id)
      from unnest(${sorted.map((object) => object.type)}::text[], ${sorted.map((object) => object.id)}::text[]) as o(type, id)`
      .execute(tx);
  }

  /**
   * For writes that push to OpenFGA before their own commit (agent create and use-list changes):
   * the pending mark is committed first, so a failed commit after a successful push stays visible as pending.
   */
  async markPendingCommitted(tenantId: string, object: AuthzObject) {
    await withSystemTenant(this.db, tenantId, (tx) => this.markPending(tx, tenantId, [object]));
  }

  /**
   * In a transaction that pushes an agent (pushInTransaction), after the agent row is locked: the mark committed before
   * the transaction is checked when this transaction first marks or pushes the agent, so that a push of this transaction
   * that writes and then fails always leaves the agent pending for the next retry. The sync row is locked only then,
   * after the rows and audit the change writes first, the same order as every other change that marks an agent.
   */
  expectAgentMark(tx: DbTransaction, tenantId: string, agentId: string) {
    const expected = marksToCheck.get(tx) ?? new Set<string>();
    expected.add(tenantId + ':' + agentId);
    marksToCheck.set(tx, expected);
  }

  /** Locks the agent's sync row and checks that the committed mark is still pending. When a retry pushed and confirmed
   *  it in between: AgentMarkCleared, and the caller marks again (committed) and runs the change once more. */
  private async checkExpectedMark(tx: DbTransaction, tenantId: string, object: AuthzObject) {
    const expected = marksToCheck.get(tx);
    if (object.type !== 'agent' || !expected?.delete(tenantId + ':' + object.id)) return;
    const version = (await sql<{ version: string }>`select br_authz_agent_lock(${tenantId}, ${object.id}) as version`.execute(tx)).rows[0]?.version;
    if (!version) throw new Error('authz_sync row missing');
    const pending = (await sql<{ pending: boolean }>`select synced_version < version as pending from authz_sync
      where tenant_id = ${tenantId} and object_type = 'agent' and object_id = ${object.id}`.execute(tx)).rows.at(0)?.pending;
    if (pending !== true) throw new AgentMarkCleared();
  }

  async pushInTransaction(tx: DbTransaction, tenantId: string, object: AuthzObject & { type: 'agent' }) {
    await this.checkExpectedMark(tx, tenantId, object);
    const version = (await sql<{ version: string }>`select br_authz_agent_lock(${tenantId}, ${object.id}) as version`.execute(tx)).rows[0]?.version;
    if (!version) throw new Error('authz_sync row missing');
    await this.push(tx, tenantId, object, 'br_authz_agent_for_admin');
    await sql`select br_authz_agent_confirm(${tenantId}, ${object.id}, ${version}::bigint)`.execute(tx);
  }

  /** After commit. Never throws; returns whether every object is now confirmed. Once `limitMs` has passed no further
   *  object is started: those left stay pending, as after a failure. */
  async flush(tenantId: string, objects: readonly AuthzObject[], limitMs = Infinity) {
    const started = this.now();
    for (const [index, object] of objects.entries()) {
      if (this.now() - started >= limitMs) {
        this.log('[authz] ' + String(objects.length - index) + ' objects left for the next retry');
        return false;
      }
      try {
        await withSystemTenant(this.syncDb, tenantId, async (tx) => {
          const version = await this.lock(tx, tenantId, object);
          await this.push(tx, tenantId, object);
          await this.markSynced(tx, tenantId, object, version);
        });
      } catch {
        // The service is down or rejected the write: the rest stay pending for the next retry.
        this.log('[authz] ' + object.type + ' sync pending; will retry');
        return false;
      }
    }
    return true;
  }

  /**
   * Runs a change that commits an agent's mark before its own transaction, while reconcile leaves the agent alone: what
   * a round reads from now on is passed over, so the round does not confirm the mark the change is about to check. The
   * agent stays pending, so nobody is let in by it. If it still is once every change that holds it has ended, it is
   * tried again at the next read of what waits: in the same round, unless its push failed in that round, or in a later
   * one.
   * Only reconcile of this AuthzSync passes it over. A flush that names the agent, another process, or a round that read
   * the agent as pending before the change began can still confirm the mark; expectAgentMark checks for those.
   */
  async withAgentHeld<T>(tenantId: string, agentId: string, change: () => Promise<T>): Promise<T> {
    const hold: AgentHold = { tenantId, key: 'agent:' + agentId };
    this.holds.add(hold);
    for (const round of this.rounds) if (round.tenantId === tenantId) round.leftHeld = true;
    try {
      return await change();
    } finally {
      this.holds.delete(hold);
    }
  }

  /**
   * Retries every pending object of the tenant, in a fixed order: the tenant first (every permission check needs it),
   * then groups, channels and agents, then everything else, and the many documents last, after their spaces. After
   * `retrySegmentMs` it reads what waits again, so that a tenant, group or channel marked meanwhile does not wait for
   * all of the documents.
   * One object the service will not take must not hold back every object behind it: a failed push is passed over for
   * this round when the next push goes through. Two failed pushes in a row are taken as the service being down and end
   * the round, and so does stop() at the end of a segment. What was passed over stays pending, so nobody is let in by
   * it, and it is tried again in the next round.
   * Two objects in a row that the service never takes would end every round in the same place. So the one that ended a
   * round goes last, behind the documents, in every round after it until it is confirmed: the first of the two is then
   * passed over and the rest go on. The tenant is first and never the second of two, so it never goes last.
   * An agent whose change is under way is left for later (withAgentHeld). The round answers true only when none of its
   * pushes failed and no change held an agent of the tenant while it ran.
   */
  async reconcile(tenantId: string) {
    const round = new RetryRound(tenantId, this.holds);
    this.counts.get(tenantId)?.nextRound();
    this.rounds.add(round);
    try {
      const confirmed = await this.retryPending(tenantId, round);
      return confirmed && !round.leftHeld;
    } finally {
      this.rounds.delete(round);
      void this.notifyOnCall();
    }
  }

  private async retryPending(tenantId: string, passed: RetryRound) {
    let failed: AuthzObject | undefined;
    for (;;) {
      const pending = await withSystemTenant(this.syncDb, tenantId, (tx) => sql<{ object_type: AuthzObjectType; object_id: string }>`
        select object_type, object_id from authz_sync where tenant_id = ${tenantId} and synced_version < version
        order by case object_type when 'tenant' then 0 when 'group' then 1 when 'channel' then 2 when 'agent' then 3
            when 'kb_doc' then 5 else 4 end,
          object_type, object_id`.execute(tx));
      const started = this.now();
      const rows = pending.rows.filter((row) => !passed.has(row.object_type + ':' + row.object_id));
      // What ended an earlier round goes last; the sort keeps the order of the rest.
      rows.sort((a, b) => Number(this.deferred.has(tenantId + ' ' + a.object_type + ':' + a.object_id))
        - Number(this.deferred.has(tenantId + ' ' + b.object_type + ':' + b.object_id)));
      let left = rows.length;
      for (const row of rows) {
        const object: AuthzObject = { type: row.object_type, id: row.object_id };
        const key = tenantId + ' ' + object.type + ':' + object.id;
        left -= 1;
        if (!await this.flush(tenantId, [object])) {
          if (failed) {
            this.deferred.add(key);
            return false;
          }
          failed = object;
          passed.add(object.type + ':' + object.id);
          continue;
        }
        this.deferred.delete(key);
        this.refusals.delete(key);
        if (failed) this.passedOver(tenantId, failed);
        failed = undefined;
        // Only after a push: every segment confirms at least one object.
        if (this.now() - started >= retrySegmentMs) break;
      }
      if (left === 0) return passed.size === 0;
      if (this.stopped) return false;
    }
  }

  /** Counts `object` in the count of its own tenant. While all places are taken, a tenant without one has none. */
  private passedOver(tenantId: string, object: AuthzObject) {
    const count = this.counts.get(tenantId) ?? this.newCount(tenantId);
    count?.pass(tenantId, object);
  }

  /** The count of a tenant that had none, unless `maxCountedTenants` have one. */
  private newCount(tenantId: string) {
    if (this.counts.size >= this.maxCountedTenants) this.endQuietCount();
    if (this.counts.size >= this.maxCountedTenants) return undefined;
    const count = new PassedOverCount(this.log, this.alert, this.alertAfterRounds, this.maxRefusals);
    this.counts.set(tenantId, count);
    return count;
  }

  /** Ends the count of one tenant in whose last two rounds no object was passed over, so that another gets its place. */
  private endQuietCount() {
    for (const [tenantId, count] of this.counts) {
      if (!count.isQuiet) continue;
      this.counts.delete(tenantId);
      return;
    }
  }

  /**
   * Runs `mark` in a transaction of the tenant. Marking sets the time of a row anew; what already waited gets its time back,
   * so that how long it has waited goes on after a start, unless a version of it was confirmed in between.
   */
  private keepingWaitTimes(tenantId: string, mark: (tx: DbTransaction) => Promise<void>) {
    return withSystemTenant(this.syncDb, tenantId, async (tx) => {
      const waited = (await sql<{ object_type: string; object_id: string; synced_version: string; updated_at: string }>`
        select object_type, object_id, synced_version, updated_at::text as updated_at from authz_sync
        where tenant_id = ${tenantId} and synced_version < version`.execute(tx)).rows;
      await mark(tx);
      await sql`update authz_sync s set updated_at = w.updated_at
        from unnest(${waited.map((row) => row.object_type)}::text[], ${waited.map((row) => row.object_id)}::text[],
          ${waited.map((row) => row.synced_version)}::bigint[], ${waited.map((row) => row.updated_at)}::timestamptz[])
          as w(object_type, object_id, synced_version, updated_at)
        where s.tenant_id = ${tenantId} and s.object_type = w.object_type and s.object_id = w.object_id
          and s.synced_version = w.synced_version`.execute(tx);
    });
  }

  /**
   * Startup check: marks every object of the tenant pending and pushes it again from Postgres. Rebuilds an
   * empty in-memory store and repairs any drift in OpenFGA. Team agents stay hidden until it completes.
   */
  async rebuild(tenantId: string) {
    const markAll = () => this.keepingWaitTimes(tenantId, async (tx) => {
      const objects: AuthzObject[] = [{ type: 'tenant', id: tenantId }];
      for (const row of (await sql<{ id: string }>`select id from groups where tenant_id = ${tenantId} order by id collate "C"`.execute(tx)).rows) {
        objects.push({ type: 'group', id: row.id });
      }
      await limitStatements(tx, this.limits.markStatementMs);
      // Channels and team agents are not readable without a user; list them through the sync rows plus the
      // definer helper that reports use-list subjects. In a fixed order, departments first (a department change
      // marks the department before its channels), so two rebuilds, or a rebuild and a large write, lock alike.
      for (const row of (await sql<{ object_type: AuthzObjectType; object_id: string }>`select object_type, object_id
          from authz_sync where tenant_id = ${tenantId}
          and object_type in ('agent', 'channel', 'kb_space', 'kb_doc', 'org_unit', 'data_table')
          order by case object_type when 'org_unit' then 0 else 1 end, object_type, object_id collate "C"`.execute(tx)).rows) {
        objects.push({ type: row.object_type, id: row.object_id });
      }
      await this.markPending(tx, tenantId, objects);
      // Once this is committed every object waits, and `lookAt` tells of those that wait for too long.
    }).then(() => { this.unmarked.delete(tenantId); });
    // Marking everything can still meet a write that locks some of the same rows in another order; Postgres then rolls
    // one of the two back. The rebuild runs once more rather than wait for the next start.
    try {
      await markAll();
    } catch (error) {
      if (!isDeadlock(error)) throw error;
      this.log('[authz] rebuild met a deadlock; marking again');
      await markAll();
    }
    try {
      await this.authz.ensureStore(tenantId);
    } catch {
      this.log('[authz] store unavailable; will retry');
      return false;
    }
    return this.reconcile(tenantId);
  }

  /** Reads what waits of the tenant, and tells on-call while a change of it has waited for too long. */
  async lookAt(tenantId: string) {
    await this.late.look(tenantId);
    const waited = this.late.longestMs(tenantId);
    if (waited === undefined) return;
    this.unfinished.tell(tenantId + ' waits', waited, (minutes) => 'a permission change of ' + tenantId + ' has waited '
      + minutes + ' minutes; it stays pending until the permission service takes it');
    void this.notifyOnCall();
  }

  /**
   * Tells on-call of each tenant whose changes could not be read for too long, or else whose objects the rebuild has not
   * marked long after the start. Only compares times, so that it also tells while neither a round nor a read comes back.
   */
  private tellUnfinished(tenantIds: readonly string[]) {
    const started = this.now() - this.startedAt;
    for (const tenantId of tenantIds) {
      const unread = this.late.unreadMs(tenantId, this.startedAt);
      this.unfinished.tell(tenantId + ' unread', unread, (minutes) => 'the permission changes of ' + tenantId
        + ' could not be read for ' + minutes + ' minutes; whether any of them waits is not known');
      // A rebuild waits for the same database: one notice for both.
      if (this.unfinished.isTooLong(unread)) continue;
      this.unfinished.tell(tenantId + ' unmarked', this.unmarked.has(tenantId) ? started : 0, (minutes) => minutes
        + ' minutes after the start, the rebuild of ' + tenantId + ' has not marked its objects');
    }
    void this.notifyOnCall();
  }

  /** Hands the totals to `notify` when `alert` was told something since the last time. Its callers do not wait for it, so a
   *  promise of `notify` that settles late or never does not hold a round. */
  private async notifyOnCall() {
    if (!this.hasAlerted) return;
    this.hasAlerted = false;
    try {
      await this.notify?.(this.onCallTotals());
    } catch {
      this.log('[authz] the on-call notice could not be handed over');
    }
  }

  /** Rough. An object counts once it failed in a round since the start while the next one went through, until a round
   *  confirms it, also when a request did so before, and a wait is as of the last read, or 0 for what is only counted while a
   *  read fails. The time without a read, or since the start without the marks of the rebuild, is a wait too once it is too
   *  long. Past `maxRefusals` and `maxCountedTenants` not every object is counted. */
  private onCallTotals(): OnCallNotice {
    const waited = this.unfinished.longestByTenant();
    let objects = 0;
    for (const [tenantId, count] of this.counts) {
      objects += count.size;
      waited.set(tenantId, Math.max(waited.get(tenantId) ?? 0, this.late.longestMs(tenantId) ?? 0));
    }
    return { workspaces: waited.size, objects, longestWaitMs: Math.max(0, ...waited.values()) };
  }

  /**
   * Periodic retry of pending objects. What is late is looked for apart from it, because a round can take long.
   * Only tests set `lookMs`. It has to stay far below `alertUnfinishedAfterMs`, or changes that are read count as unread.
   */
  start(tenantIds: readonly string[], intervalMs = 5000, lookMs = lateLookMs) {
    this.stopped = false;
    this.startedAt = this.now();
    this.unmarked = new Set(tenantIds);
    this.unfinished.clear();
    const tick = () => {
      this.running = this.running.then(async () => {
        for (const tenantId of tenantIds) {
          if (this.stopped) return;
          await this.reconcile(tenantId).catch(() => { this.log('[authz] reconcile failed; will retry'); });
        }
      });
    };
    const look = () => {
      this.looking = this.looking.then(async () => {
        for (const tenantId of tenantIds) if (!this.stopped) await this.lookAt(tenantId);
      });
      return this.looking;
    };
    this.running = this.running.then(async () => {
      // Before the rebuild, which marks everything again: what was late before the start still is.
      await look();
      for (const tenantId of tenantIds) {
        await this.rebuild(tenantId).catch(() => {
          this.log('[authz] rebuild failed; it runs again at the next start, until then only pending objects are pushed');
        });
      }
    });
    this.timer = setInterval(() => {
      // Apart from both chains: a round or a read that never comes back does not hold it.
      this.tellUnfinished(tenantIds);
      tick();
    }, intervalMs);
    this.timer.unref();
    this.lookTimer = setInterval(() => { void look(); }, lookMs);
    this.lookTimer.unref();
  }

  /** Ends the retry; waits for the segment under way, not for everything that is pending, and no longer than `stopWaitMs`.
   *  An object is confirmed in the transaction that pushes it, so one that is still under way then is either confirmed as a
   *  whole or stays pending. */
  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    clearInterval(this.lookTimer);
    const { running, looking } = this;
    // The next start does not wait for what is still under way.
    this.running = new Turns();
    this.looking = new Turns();
    const hasEnded = await endsWithin(async () => {
      await running;
      await looking;
    }, this.limits.stopWaitMs);
    if (!hasEnded) this.log('[authz] stopped while a round or a read was under way; what it has not confirmed stays pending');
  }

  private async lock(tx: DbTransaction, tenantId: string, object: AuthzObject) {
    await sql`insert into authz_sync (tenant_id, object_type, object_id) values (${tenantId}, ${object.type}, ${object.id})
      on conflict do nothing`.execute(tx);
    const row = (await sql<{ version: string }>`select version from authz_sync where tenant_id = ${tenantId}
      and object_type = ${object.type} and object_id = ${object.id} for update`.execute(tx)).rows.at(0);
    if (!row) throw new Error('authz_sync row missing');
    return row.version;
  }

  private async markSynced(tx: DbTransaction, tenantId: string, object: AuthzObject, version: string) {
    if (object.type === 'tenant') {
      const pending = (await sql<{ ms: number }>`select (extract(epoch from clock_timestamp() - updated_at) * 1000)::float8 as ms
        from authz_sync where tenant_id = ${tenantId} and object_type = 'tenant' and object_id = ${object.id}
        and synced_version < version`.execute(tx)).rows.at(0);
      if (pending) this.log('[authz] tenant confirmed ' + String(Math.round(pending.ms)) + ' ms after it went pending');
    }
    await sql`update authz_sync set synced_version = greatest(synced_version, ${version}::bigint), updated_at = now()
      where tenant_id = ${tenantId} and object_type = ${object.type} and object_id = ${object.id}`.execute(tx);
  }

  private async push(tx: DbTransaction, tenantId: string, object: AuthzObject,
    agentSnapshot: 'br_authz_agent' | 'br_authz_agent_for_admin' = 'br_authz_agent') {
    // Before the snapshot below: only then is a push that still holds the current mark sure to send the newest state.
    const fence = await this.authz.syncFence(tenantId, object.type, object.id);
    switch (object.type) {
      case 'agent': {
        const snapshot = (await sql<{ snapshot: AgentSnapshot | null }>`select ${sql.raw(agentSnapshot)}(${object.id}) as snapshot`
          .execute(tx)).rows.at(0)?.snapshot ?? null;
        // Only team agents live in OpenFGA; 幕僚 and personal agents are recognised from local ownership.
        if (snapshot?.kind !== 'team') {
          await this.authz.writeAgentGrants(tenantId, object.id, null, [], undefined, fence);
          return;
        }
        const excluded = snapshot.excluded.map((entry): UseExclusion => entry.subject === 'user'
          ? { subject: 'user', user_id: entry.subject_id } : { subject: 'group', group_id: entry.subject_id });
        await this.authz.writeAgentGrants(tenantId, object.id, snapshot.owner_id, snapshot.grants, {
          team: true, position: snapshot.position, channelScopeId: snapshot.channel_scope_id,
          guestAsk: snapshot.guest_ask, excluded,
        }, fence);
        return;
      }
      case 'channel': {
        const members = (await sql<RoleTuple>`select user_id, role from br_authz_channel_members(${object.id})`.execute(tx)).rows;
        await this.authz.syncChannelMembers(tenantId, object.id, members, fence);
        return;
      }
      case 'group': {
        const members = (await sql<{ user_id: string }>`select user_id from group_members
          where tenant_id = ${tenantId} and group_id = ${object.id} order by user_id`.execute(tx)).rows;
        await this.authz.syncGroupMembers(tenantId, object.id, members.map((member) => member.user_id), fence);
        return;
      }
      case 'tenant': {
        const members = (await sql<TierTuple>`select user_id, tier from br_authz_tiers()`.execute(tx)).rows;
        await this.authz.syncTenantTiers(tenantId, members, fence);
        return;
      }
      case 'kb_space': {
        const snapshot = (await sql<{ snapshot: KbSpaceSnapshot | null }>`select br_authz_kb_space(${object.id}) as snapshot`
          .execute(tx)).rows.at(0)?.snapshot ?? null;
        const space: KbSpace = snapshot
          ? { kind: snapshot.kind as KbSpace['kind'], channel_id: snapshot.channel_id, owner_id: snapshot.owner_id,
            unit_id: snapshot.unit_id ?? null }
          : { kind: 'tenant', channel_id: null, owner_id: null };
        await this.authz.syncKbSpace(tenantId, object.id, space, fence);
        return;
      }
      case 'org_unit': {
        const snapshot = (await sql<{ snapshot: OrgUnitSnapshot | null }>`select br_authz_org_unit(${object.id}) as snapshot`
          .execute(tx)).rows.at(0)?.snapshot ?? { leads: [], members: [], agents: [] };
        await this.authz.syncOrgUnit(tenantId, object.id, snapshot, fence);
        return;
      }
      case 'kb_doc': {
        const snapshot = (await sql<{ snapshot: KbDocSnapshot | null }>`select br_authz_kb_doc(${object.id}) as snapshot`
          .execute(tx)).rows.at(0)?.snapshot ?? null;
        // A deleted document clears its tuples; a live one replaces space, level and shares.
        const doc: KbDoc | null = snapshot === null ? null : {
          space_id: snapshot.space_id,
          level: snapshot.level as KbDoc['level'],
          shares: snapshot.shares.map((share): KbDoc['shares'][number] => ({
            subject: share.subject as 'user' | 'group' | 'channel', subject_id: share.subject_id,
          })),
        };
        await this.authz.syncKbDoc(tenantId, object.id, doc, fence);
        return;
      }
      case 'data_table': {
        const snapshot = (await sql<{ snapshot: DataTableSnapshot | null }>`
          select br_authz_data_table(${object.id}) as snapshot`.execute(tx)).rows.at(0)?.snapshot ?? null;
        await this.authz.syncDataTable(tenantId, object.id, snapshot, fence);
        return;
      }
    }
  }
}
