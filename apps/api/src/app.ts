import { randomBytes, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import type { Context, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { attachmentUploadMaxBytes } from '@brain-ripple/contracts/attachments';
import { kbSaveRequestMaxBytes } from '@brain-ripple/contracts/kb';
import { sql } from 'kysely';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import {
  decisionTransitions, graphListQuery, graphStatusPatch, workGraph, workItemTransitions,
} from '@brain-ripple/contracts/work-graph';
import { gateA2aChannelMessage } from './a2a-speech.ts';
import { agentLimitRoutes } from './agent-limits.ts';
import { AgentAccess, agentRoutes } from './agents.ts';
import { uploadLimitCode } from './attachment-limits.ts';
import type { Audit } from './audit-port.ts';
import { auditRecordRoutes } from './audit-routes.ts';
import { AuthzUnavailable, unavailableAuthz } from './authz.ts';
import type { Authz } from './authz.ts';
import { AuthzSync } from './authz-sync.ts';
import { databaseDenialAudit } from './access-denial-audit.ts';
import type { PendingWaitOptions } from './authz-sync.ts';
import { chatRoutes, defaultRateLimits } from './chat.ts';
import { accessRequestRoutes } from './access-requests.ts';
import { memberRequestRoutes } from './member-requests.ts';
import type { MemberRequestKeep } from './member-requests.ts';
import { messageRemovalRoutes } from './message-removal.ts';
import { taskRemovalRoutes } from './task-removal.ts';
import type { ChatOptions } from './chat.ts';
import { withSession } from './db.ts';
import type { openDb } from './db.ts';
import { ExtractorRegistry, kbExtractor, urlExtractor } from './extractors.ts';
import { KbAnswer } from './kb-answer.ts';
import { ApiError, closeAfterTooLarge, errorBody, errorBodyOf, errors, readBody } from './http.ts';
import { tierNames } from './tier-names.ts';
import { graphViewRoutes } from './graph-view.ts';
import { auditHeld } from './kb-held.ts';
import { KbService } from './kb.ts';
import type { DriveClient, DriveService } from './drive.ts';
import { KbImportPreviews } from './kb-import-preview.ts';
import { kbImportRoutes } from './kb-import-routes.ts';
import { kbBridgeRoutes, kbQaBridgeRoutes, kbRoutes } from './kb-routes.ts';
import { departedRoutes } from './departed.ts';
import type { ResolveUser } from './departed.ts';
import { noticeRoutes } from './notice.ts';
import type { NoticeOptions } from './notice.ts';
import { notificationRoutes } from './notifications.ts';
import { memberRoutes } from './members.ts';
import { orgUnitRoutes } from './org-unit-routes.ts';
import { DispatchBridge } from './dispatch-bridge.ts';
import { dispatchRoutes } from './dispatch-routes.ts';
import { DispatchTasks } from './dispatch-tasks.ts';
import { openApi } from './openapi.ts';
import { searchRoutes } from './search.ts';
import { refRoutes } from './refs.ts';
import type { NotifyOnCall } from './on-call.ts';
import { Orchestrator } from './orchestration.ts';
import { bridgeTokenHash } from './orchestration-routes.ts';
import type { OrchestrationOptions } from './orchestration.ts';
import { bridgeRoutes, orchestrationRoutes } from './orchestration-routes.ts';
import type { OrchestrationRouteOptions } from './orchestration-routes.ts';
import { AgentDm, dmRoutes } from './dm.ts';
import { AgentMemory, memoryBridgeRoutes, memoryRoutes } from './memory-routes.ts';
import { hiddenAgentId, hiddenUserId } from '@brain-ripple/contracts/a2a';
import { attachmentRetentionDefaultDays } from '@brain-ripple/contracts/attachments';
import { computerUseRoutes } from './computer-use.ts';
import { mcpRoutes } from './mcp-routes.ts';
import { ChangeDraftTools, changeDraftRoutes } from './change-drafts.ts';
import type { InvitationMaker } from './change-drafts.ts';
import { DecisionCards, decisionRoutes } from './decisions.ts';
import { promotionRoutes } from './promotions.ts';
import { SkillRefused, skillRoutes } from './skills.ts';
import { BridgeTokenGate } from './source-limit.ts';
import { FolderRefused, sidebarRoutes } from './sidebar.ts';
import { TableRefused, tableRoutes } from './tables.ts';
import { tableTools } from './tables-agent.ts';
import { routeStaffRequest, staffTargets } from './staff.ts';
import { storageUsageRoutes } from './storage-usage.ts';
import { mayReadLevel, readableLevels, workClaimRoutes } from './work-claims.ts';

import { TierChanges } from './members.ts';
import { changesWork, mustChangeWork } from './work-claims.ts';
import { ScheduleService, scheduleRoutes, webhookRoutes } from './schedules.ts';

export interface Session { tenantId: string; userId: string }
type ResolveSession = (request: Request) => Promise<Session | null>;

const tables = {
  goals: 'goals',
  spaces: 'spaces',
  'work-items': 'work_items',
  waits: 'waits',
  decisions: 'decisions',
  sources: 'sources',
  'run-records': 'run_records',
} as const;

const publicGraphRow = <T extends { data_level?: string; decided_at?: unknown }>(record: T) => {
  const row = { ...record };
  delete row.data_level;
  delete row.decided_at;
  return row;
};

const resources = Object.keys(tables) as (keyof typeof tables)[];
const structural = new Set<keyof typeof tables>(['goals', 'spaces', 'decisions']);

export interface AppOptions extends ChatOptions {
  tierChanges?: TierChanges;
  /** Tests only: another speech check for agent_message. Unset (the server): gateA2aChannelMessage. */
  agentSpeechGate?: OrchestrationRouteOptions['agentSpeechGate'];
  authz?: Authz; authzSync?: AuthzSync; agentAccess?: AgentAccess;
  authzSyncDb?: ReturnType<typeof openDb>;
  /** openSignInDb(): the sign-ins' own connections. The server always passes them; a test without them signs in on `db`. */
  signInDb?: ReturnType<typeof openDb>;
  authzPendingWait?: PendingWaitOptions;
  /** Where the permission retry that createAuthenticated makes hands its totals after it alerted in the log (on-call.ts). */
  notifyOnCall?: NotifyOnCall;
  orchestrator?: Orchestrator; orchestration?: OrchestrationOptions; bridgeTokenPepper?: string; claimWaitMs?: number;
  serverSecrets?: readonly string[];
  /** Key of the hashes the email addresses in a source's lists are kept as. Without it import previews answer 503. */
  sourceEmailHmacKey?: string;
  attachmentRetentionDays?: number | null;
  /** How long member requests stay open and stay readable after they end; default 90 and 30 days. */
  memberRequestKeep?: MemberRequestKeep;
  /** Staff agents may prepare changes for their person to press (change-drafts.ts). Default off. */
  staffChangeDrafts?: boolean;
  /** Makes an invitation for one of those changes; createAuthenticated passes its own. */
  makeInvite?: InvitationMaker;
  kb?: KbService;
  drive?: DriveService;
  /** People may link a Google Drive and their Agents may read it. Default off; ending a stored link always works. */
  driveEnabled?: boolean;
  /** Drive client for createAuthenticated (dev/CI: the fixture client); default googleapis when Google is set up. */
  driveClient?: DriveClient;
  notice?: NoticeOptions;
  schedules?: ScheduleService;
  resolveUser?: ResolveUser;
}

export function createApp(
  db: ReturnType<typeof openDb>, resolveSession: ResolveSession, audit: Audit, options: AppOptions = {},
) {
  const sync = options.authzSync ?? options.agentAccess?.sync
    ?? new AuthzSync(db, options.authz ?? unavailableAuthz, undefined, { syncDb: options.authzSyncDb, ...options.authzPendingWait });
  const access = options.agentAccess ?? new AgentAccess(sync);
  const kb = options.kb ?? new KbService(db, sync);
  kb.onHeld ??= (tx, tenantId, actorId) => auditHeld(tx, audit, tenantId, actorId);
  const extractors = new ExtractorRegistry(urlExtractor());
  extractors.register(kbExtractor(sync.authz));
  const orchestrator = options.orchestrator ?? new Orchestrator(db, audit, access,
    { serverSecrets: options.serverSecrets, ...options.orchestration, extractors, knowledge: new KbAnswer(sync.authz) });
  const dm = new AgentDm(orchestrator, audit);
  const memory = new AgentMemory(orchestrator, audit);
  const cards = new DecisionCards(orchestrator, audit);
  const dispatchTasks = new DispatchTasks(db, audit, { sync, access, orchestrator });
  const routeOptions = {
    orchestrator, dm, cards, memory, dispatch: new DispatchBridge(audit, { sync, access, orchestrator }), dispatchTasks, audit,
    limiter: options.rateLimits?.post ?? defaultRateLimits().post,
    tokenPepper: options.bridgeTokenPepper ?? randomBytes(32).toString('hex'), claimWaitMs: options.claimWaitMs,
    attachmentRetentionDays: options.attachmentRetentionDays ?? null, staffChangeDrafts: options.staffChangeDrafts ?? false,
    driveEnabled: options.driveEnabled ?? false,
    bridgeGate: new BridgeTokenGate(options.rateLimits?.badToken ?? defaultRateLimits().badToken),
  };
  const app = new Hono<{ Variables: { session: Session } }>();
  app.use('*', closeAfterTooLarge);
  app.get('/health', (c) => c.json({ status: 'ok' }));
  // For the operator, on the server itself: a proxy hands on /api/ and /health only. Late permission changes do not make the
  // server unhealthy: a restart would not help, and documents stay closed meanwhile.
  app.get('/health/permissions', (c) => c.json({ permissions: sync.late.health() }));
  app.get('/openapi.json', (c) => c.json(openApi()));
  app.onError((error, c) => {
    if (error instanceof SkillRefused) {
      return c.json({ error: { code: error.refusal, message: error.message, retryable: false } }, 400);
    }
    if (error instanceof FolderRefused) {
      return c.json({ error: { code: error.refusal, message: error.message, retryable: false } }, error.status);
    }
    // table refusals, a fixed message each (never a name or a cell); stale_row also returns the current row.
    if (error instanceof TableRefused) {
      return c.json({ error: { code: error.refusal, message: error.message, retryable: false },
        ...(error.row && { row: error.row }) }, error.status);
    }
    const dbCode = 'code' in error ? error.code : undefined;
    const code = error instanceof ApiError ? error.code
      : error instanceof AuthzUnavailable ? 'UNAVAILABLE'
      : dbCode === '23503' || dbCode === '23514' || dbCode === '23505' ? 'CONFLICT'
      : uploadLimitCode(dbCode) ?? (dbCode === '40P01' || dbCode === '40001' ? 'UNAVAILABLE' : 'INTERNAL');
    console.error('[onError]', error instanceof ApiError ? 'ApiError | code=' + error.code
      : error.constructor.name + ' | code=' + (typeof dbCode === 'string' ? dbCode : ''));
    return c.json(errorBodyOf(code, error), errors[code][0]);
  });
  app.notFound((c) => c.json(errorBody('NOT_FOUND'), 404));

  const graph = new Hono<{ Variables: { session: Session } }>();
  graph.use('*', async (c, next) => {
    const session = await resolveSession(c.req.raw);
    if (!session) throw new ApiError('UNAUTHORIZED');
    c.set('session', session);
    await sync.awaitTenantSynced(session.tenantId);
    await next();
  });
  const tooLarge = (c: Context) => c.json({ error: { code: 'PAYLOAD_TOO_LARGE', message: '請求內容過大。', retryable: false } }, 413);
  const jsonLimit = bodyLimit({ maxSize: 128 * 1024, onError: tooLarge });
  const uploadLimit = bodyLimit({ maxSize: attachmentUploadMaxBytes, onError: tooLarge });
  const upload = /^\/api\/(?:agents\/[^/]+\/attachments|dms\/[^/]+\/files|channels\/[^/]+\/files)$/;
  const kbSaveLimit = bodyLimit({ maxSize: kbSaveRequestMaxBytes, onError: tooLarge });
  const kbSave = /^\/api\/kb\/docs\/[^/]+\/body$/;
  const limit: MiddlewareHandler = (c, next) => (c.req.method === 'POST' && upload.test(c.req.path) ? uploadLimit
    : c.req.method === 'PUT' && kbSave.test(c.req.path) ? kbSaveLimit : jsonLimit)(c, next);
  graph.use('*', limit);
  const placeholders = new Set<unknown>([hiddenAgentId, hiddenUserId]);
  const holdsPlaceholder = (value: unknown, depth = 0): boolean => placeholders.has(value) || (depth < 8 && typeof value === 'object'
    && value !== null && Object.values(value).some((item) => holdsPlaceholder(item, depth + 1)));
  graph.use('*', async (c, next) => {
    if (c.req.path.split('/').some((part) => placeholders.has(part))) throw new ApiError('NOT_FOUND');
    if ([...new URL(c.req.url).searchParams.values()].some((value) => value.split(',').some((part) => placeholders.has(part)))) {
      throw new ApiError('NOT_FOUND');
    }
    if (c.req.header('content-type')?.startsWith('application/json')) {
      const body = await c.req.raw.clone().text();
      if (body.includes(hiddenAgentId) || body.includes(hiddenUserId)) {
        let parsed: unknown;
        try { parsed = JSON.parse(body); } catch { parsed = undefined; }
        if (holdsPlaceholder(parsed)) throw new ApiError('NOT_FOUND');
      }
    }
    await next();
  });

  graphViewRoutes(graph, db, sync);

  for (const resource of resources) {
    const path = '/' + resource;
    const entity = workGraph[resource];
    const table = tables[resource];
    const statusSchema = 'status' in entity ? entity.status : undefined;
    const ownerColumn = 'owner' in entity ? entity.owner : undefined;
    // Read by their level (read_<level>), not by RLS alone, which also lets their maker and owner read them.
    const leveled = resource === 'work-items' || resource === 'decisions';

    graph.get(path, async (c) => {
      const query = graphListQuery.safeParse(c.req.query());
      if (!query.success) throw new ApiError('BAD_REQUEST');
      const { status, owner_id: ownerId, limit, after, claimable } = query.data;
      if (status !== undefined && !statusSchema?.safeParse(status).success) throw new ApiError('BAD_REQUEST');
      if (ownerId && !ownerColumn) throw new ApiError('BAD_REQUEST');
      if (claimable && resource !== 'work-items') throw new ApiError('BAD_REQUEST');
      const { tenantId } = c.get('session');
      const items = await withSession(db, c.get('session'), async (tx) => {
        let select = tx.selectFrom(table).selectAll().where('tenant_id', '=', tenantId);
        if (leveled) {
          const levels = await readableLevels(sync, tx, c.get('session'));
          if (levels.length === 0) return [];
          select = select.where('data_level', 'in', levels);
        }
        if (resource === 'work-items') {
          if (claimable) {
            // Only inner and core claim work (the claim route refuses the others), so nobody else is offered any.
            if (!await changesWork(tx)) return [];
            select = select.where('status', '=', 'open').where(sql<boolean>`claimed_by_user_id is null`);
          }
        }
        if (status !== undefined) select = select.where('status', '=', status);
        if (ownerId && ownerColumn) select = select.where(ownerColumn, '=', ownerId);
        if (after) select = select.where('id', '>', after);
        return select.orderBy('id').limit(limit + 1).execute();
      });
      const page = items.slice(0, limit);
      return c.json({ items: page.map(publicGraphRow), next_after: items.length > limit ? page.at(-1)?.id ?? null : null });
    });

    graph.get(path + '/:id', async (c) => {
      const { tenantId } = c.get('session');
      const id = c.req.param('id');
      if (!id) throw new ApiError('NOT_FOUND');
      const item = await withSession(db, c.get('session'), async (tx) => {
        const row = await tx.selectFrom(table).selectAll().where('tenant_id', '=', tenantId).where('id', '=', id).executeTakeFirst();
        if (row && leveled && !await mayReadLevel(sync, tx, c.get('session'), row.data_level as DataLevel)) return undefined;
        return row;
      });
      if (!item) throw new ApiError('NOT_FOUND');
      return c.json(publicGraphRow(item));
    });

    graph.post(path, async (c) => {
      const input = entity.input.safeParse(await readBody(c.req.raw));
      if (!input.success) throw new ApiError('BAD_REQUEST');
      const { tenantId, userId } = c.get('session');
      const id = entity.prefix + '_' + randomUUID();
      const item = await withSession(db, c.get('session'), async (tx) => {
        if (structural.has(resource) && !(await sql<{ ok: boolean }>`select coalesce(br_read_rank() >= 2, false) as ok`
          .execute(tx)).rows[0].ok) throw new ApiError('FORBIDDEN');
        const parent = 'work_item_id' in input.data ? input.data.work_item_id : undefined;
        if (typeof parent === 'string' && !(await sql<{ ok: boolean }>`select br_reads_work_item(${tenantId}, ${parent}, false)
          as ok`.execute(tx)).rows[0].ok) throw new ApiError('NOT_FOUND');
        const level = 'data_level' in input.data ? input.data.data_level as DataLevel | undefined : undefined;
        if (level !== undefined) {
          if (!(await sql<{ ok: boolean }>`select coalesce(br_read_rank() >= 3, false) as ok`.execute(tx)).rows[0].ok) {
            throw new ApiError('FORBIDDEN', '要自己選資料等級，需要內圈以上。');
          }
          if (!await mayReadLevel(sync, tx, c.get('session'), level)) throw new ApiError('FORBIDDEN', '不能選你自己讀不到的資料等級。');
        }
        const space = 'space_id' in input.data ? input.data.space_id : undefined;
        if (typeof space === 'string' && !(await sql<{ ok: boolean }>`select coalesce(br_reads_space(${tenantId}, ${space}),
          false) as ok`.execute(tx)).rows[0].ok) throw new ApiError('NOT_FOUND');
        if (resource === 'waits' && typeof parent === 'string' && !(await sql<{ ok: boolean }>`select
          coalesce(br_reads_item_space(${tenantId}, ${parent}), false) as ok`.execute(tx)).rows[0].ok) {
          throw new ApiError('NOT_FOUND');
        }
        const defaults = 'initial' in entity ? { status: entity.initial } : {};
        const item = await tx.insertInto(table).values({
          ...defaults, ...input.data, id, tenant_id: tenantId, created_by: userId,
        }).returningAll().executeTakeFirstOrThrow();
        await tx.insertInto('events').values({
          id: 'evt_' + randomUUID(), tenant_id: tenantId, object_type: entity.kind, object_id: id,
          actor_id: userId, type: 'created', payload: { before: null, after: publicGraphRow(item) },
        }).execute();
        await audit.record(tx, { tenantId, actorId: userId, action: entity.kind + '.created', objectId: id });
        return item;
      });
      return c.json(publicGraphRow(item), 201);
    });

    if (!statusSchema) continue;
    graph.patch(path + '/:id/status', async (c) => {
      const input = graphStatusPatch.safeParse(await readBody(c.req.raw));
      if (!input.success || !statusSchema.safeParse(input.data.status).success) throw new ApiError('BAD_REQUEST');
      const { status, superseded_by: replacement } = input.data;
      if ((resource === 'decisions' && status === 'superseded') !== Boolean(replacement)) {
        throw new ApiError('BAD_REQUEST');
      }
      const id = c.req.param('id');
      if (!id) throw new ApiError('NOT_FOUND');
      const { tenantId, userId } = c.get('session');
      const item = await withSession(db, c.get('session'), async (tx) => {
        const readable = await tx.selectFrom(table).select('id').where('tenant_id', '=', tenantId)
          .where('id', '=', id).executeTakeFirst();
        if (!readable) throw new ApiError('NOT_FOUND');
        if (leveled) {
          const row = resource === 'work-items'
            ? await tx.selectFrom('work_items').select('data_level').where('tenant_id', '=', tenantId).where('id', '=', id)
              .executeTakeFirst()
            : await tx.selectFrom('decisions').select('data_level').where('tenant_id', '=', tenantId).where('id', '=', id)
              .executeTakeFirst();
          if (!row || !await mayReadLevel(sync, tx, c.get('session'), row.data_level as DataLevel)) throw new ApiError('NOT_FOUND');
        }
        await mustChangeWork(tx, tenantId);
        if (resource === 'goals' || resource === 'decisions') {
          const owner = resource === 'goals' ? 'owner_id' : 'decided_by';
          const mine = await sql<{ ok: boolean }>`select coalesce(br_read_rank() >= 4 or created_by = ${userId}
            or ${sql.ref(owner)} = ${userId}, false) as ok from ${sql.table(table)}
            where tenant_id = ${tenantId} and id = ${id}`.execute(tx);
          if (!mine.rows[0]?.ok) {
            const { core } = await tierNames(tx, tenantId);
            throw new ApiError('FORBIDDEN', `只有建立人、擁有者或${core}能改目標和決定的狀態。`);
          }
        }
        const before = await tx.selectFrom(table).selectAll().where('tenant_id', '=', tenantId)
          .where('id', '=', id).forUpdate().executeTakeFirst();
        if (!before) throw new ApiError('NOT_FOUND');
        if (resource === 'work-items') {
          if (!await mayReadLevel(sync, tx, c.get('session'), before.data_level as DataLevel)) throw new ApiError('NOT_FOUND');
          const targets = workItemTransitions[before.status as keyof typeof workItemTransitions] as readonly string[];
          if (!targets.includes(status)) throw new ApiError('CONFLICT');
        } else if (resource === 'decisions') {
          const targets = decisionTransitions[before.status as keyof typeof decisionTransitions] as readonly string[];
          if (!targets.includes(status)) throw new ApiError('CONFLICT');
          if (replacement) {
            // Walk the replacement's supersede chain; reaching this decision would close a cycle.
            const chain = await sql<{ id: string }>`with recursive chain(id, superseded_by, depth) as (
                select id, superseded_by, 1 from decisions where tenant_id = ${tenantId} and id = ${replacement}
                union all
                select d.id, d.superseded_by, chain.depth + 1 from decisions d
                  join chain on d.id = chain.superseded_by and d.tenant_id = ${tenantId}
                where chain.depth < 1000)
              select id from chain`.execute(tx);
            if (chain.rows.length === 0) throw new ApiError('CONFLICT');
            // The newer decision has to be one this person reads, as a missing one would be.
            const newer = await tx.selectFrom('decisions').select('data_level').where('tenant_id', '=', tenantId)
              .where('id', '=', replacement).executeTakeFirst();
            if (!newer || !await mayReadLevel(sync, tx, c.get('session'), newer.data_level as DataLevel)) throw new ApiError('CONFLICT');
            if (chain.rows.some((row) => row.id === id)) throw new ApiError('CONFLICT');
          }
        } else if (before.status === status) {
          throw new ApiError('CONFLICT');
        }
        const after = await tx.updateTable(table).set({
          status, updated_at: new Date(), ...(resource === 'decisions' ? { superseded_by: replacement ?? null } : {}),
          ...(resource === 'decisions' && status === 'decided' ? { decided_at: new Date() } : {}),
        }).where('tenant_id', '=', tenantId).where('id', '=', id).returningAll().executeTakeFirstOrThrow();
        const changes = {
          before: { status: before.status, superseded_by: before.superseded_by },
          after: { status, superseded_by: replacement },
        };
        await tx.insertInto('events').values({
          id: 'evt_' + randomUUID(), tenant_id: tenantId, object_type: entity.kind, object_id: id,
          actor_id: userId, type: 'status_changed', payload: changes,
        }).execute();
        await audit.record(tx, {
          tenantId, actorId: userId, action: entity.kind + '.status_changed', objectId: id,
          metadata: { from: before.status, to: status },
        });
        return after;
      });
      return c.json(publicGraphRow(item));
    });
  }

  const tierChanges = options.tierChanges ?? new TierChanges(db, audit, sync, orchestrator, options.drive);
  kb.onUnresolvedShares ??= (tenantId, items) => tierChanges.notifyUnresolvedShares(tenantId, items);
  graph.route('/', memberRoutes(db, audit, sync, tierChanges));
  graph.route('/', storageUsageRoutes(db, sync));
  graph.route('/', memberRequestRoutes(db, audit, { sync, changes: tierChanges, keep: options.memberRequestKeep }));
  graph.route('/', accessRequestRoutes(db, audit, { sync, changes: tierChanges }));
  const staffChangeDrafts = options.staffChangeDrafts ?? false;
  graph.route('/', changeDraftRoutes(db, audit, { enabled: staffChangeDrafts, sync, changes: tierChanges, invite: options.makeInvite }));
  const readLimiter = options.rateLimits?.read ?? defaultRateLimits().read;
  // One limiter for the three kinds of upload, so they share its count.
  const uploadLimiter = options.rateLimits?.upload ?? defaultRateLimits().upload;
  const documentLimiter = options.rateLimits?.document ?? defaultRateLimits().document;
  const withDenialAudit = databaseDenialAudit(db, audit);
  graph.route('/', orgUnitRoutes(db, audit, sync));
  graph.route('/', chatRoutes(db, audit, {
    agents: access, sync, orchestrator, pepper: routeOptions.tokenPepper, staff: routeStaffRequest, staffTargets,
    readLimiter, uploadLimiter, withDenialAudit,
  }, options));
  graph.route('/', searchRoutes(db, { agents: access, limiter: options.rateLimits?.search ?? defaultRateLimits().search }));
  graph.route('/', auditRecordRoutes(db, { sync, agents: access }));
  graph.route('/', messageRemovalRoutes(db, audit, { sync, orchestrator }));
  graph.route('/', taskRemovalRoutes(db, audit, { sync, orchestrator }));
  graph.route('/', agentRoutes(db, audit, {
    access, limiter: options.rateLimits?.agent ?? defaultRateLimits().agent, changes: tierChanges,
  }));
  graph.route('/', skillRoutes(db, audit, { limiter: options.rateLimits?.agent ?? defaultRateLimits().agent }));
  graph.route('/', sidebarRoutes(db, { access, limiter: options.rateLimits?.agent ?? defaultRateLimits().agent,
    readLimiter: options.rateLimits?.read ?? defaultRateLimits().read }));
  graph.route('/', orchestrationRoutes(routeOptions));
  graph.route('/', dmRoutes({ dm, orchestrator, limiter: routeOptions.limiter,
    readLimiter, uploadLimiter, withDenialAudit,
    retentionDays: options.attachmentRetentionDays ?? attachmentRetentionDefaultDays }));
  graph.route('/', memoryRoutes({ memory, orchestrator, limiter: routeOptions.limiter }));
  graph.route('/', computerUseRoutes(db, audit));
  graph.route('/', mcpRoutes(db, audit, { limiter: options.rateLimits?.agent ?? defaultRateLimits().agent }));
  graph.route('/', decisionRoutes({ cards, orchestrator, limiter: routeOptions.limiter, sync }));
  graph.route('/', dispatchRoutes(db, audit, { sync, access, orchestrator, limiter: routeOptions.limiter, tasks: dispatchTasks }));
  graph.route('/', promotionRoutes(db, audit, { limiter: routeOptions.limiter, agents: access, sync }));
  graph.route('/', workClaimRoutes(db, audit, { sync, access, orchestrator, limiter: routeOptions.limiter, publicRow: publicGraphRow }));
  graph.route('/', kbRoutes({ db, audit, kb, sync, readLimiter, withDenialAudit, documentLimiter, orchestrator,
    suggestLimiter: options.rateLimits?.levelSuggest ?? defaultRateLimits().levelSuggest }));
  graph.route('/', kbImportRoutes({ previews: new KbImportPreviews(db, kb, sync, audit, options.sourceEmailHmacKey), audit, orchestrator,
    limiter: options.rateLimits?.importPreview ?? defaultRateLimits().importPreview }));
  graph.route('/', tableRoutes({ db, audit, sync, limiter: routeOptions.limiter, readLimiter }));
  graph.route('/', refRoutes(db, { audit, sync, kb, searchLimiter: options.rateLimits?.search ?? defaultRateLimits().search,
    postLimiter: routeOptions.limiter, shareLimiter: options.rateLimits?.share ?? defaultRateLimits().share }));
  graph.route('/', noticeRoutes(db, options.notice));
  // Agent to Agent pauses and the caller's own usage.
  graph.route('/', agentLimitRoutes(db, audit));
  graph.route('/', notificationRoutes(db));
  const schedules = (options.schedules ?? new ScheduleService(db, audit)).bind(orchestrator);
  graph.route('/', scheduleRoutes(schedules));
  app.route('/api/departed', departedRoutes({ db, audit, resolveUser: options.resolveUser ?? (() => Promise.resolve(null)) }));
  app.route('/api/hooks', webhookRoutes(schedules, options.rateLimits?.webhook ?? defaultRateLimits().webhook));
  app.route('/api/bridge', bridgeRoutes({ ...routeOptions, agentSpeechGate: options.agentSpeechGate
    ?? ((tx, session, task, body, kind, askAgentIds) =>
      gateA2aChannelMessage(tx, session, task, body, cards, kind, askAgentIds)) }));
  const kbBridge = kbBridgeRoutes({ db, kb, tokenLookup: async (token) => {
    const row = (await sql<{ id: string; tenant_id: string; owner_id: string }>`select * from br_bridge_by_token(
      ${bridgeTokenHash(routeOptions.tokenPepper, token)})`.execute(db)).rows.at(0);
    return row ? { tenantId: row.tenant_id, userId: row.owner_id, bridgeId: row.id } : null;
  } });
  app.route('/api/bridge/kb', kbBridge);
  const kbQa = kbQaBridgeRoutes({ kb, orchestrator, audit, tables: tableTools({ db, audit, sync, limiter: routeOptions.limiter, readLimiter }), ...(options.drive && { drive: options.drive }),
    ...(staffChangeDrafts && { changeDrafts: new ChangeDraftTools(audit, sync) }), tokenLookup: async (token) => {
    const row = (await sql<{ id: string; tenant_id: string; owner_id: string }>`select * from br_bridge_by_token(
      ${bridgeTokenHash(routeOptions.tokenPepper, token)})`.execute(db)).rows.at(0);
    return row ? { tenantId: row.tenant_id, userId: row.owner_id, bridgeId: row.id } : null;
  }, driveEnabled: routeOptions.driveEnabled });
  app.route('/api/bridge', kbQa);
  app.route('/api/bridge', memoryBridgeRoutes({ memory, orchestrator, tokenLookup: async (token) => {
    const row = (await sql<{ id: string; tenant_id: string; owner_id: string }>`select * from br_bridge_by_token(
      ${bridgeTokenHash(routeOptions.tokenPepper, token)})`.execute(db)).rows.at(0);
    return row ? { tenantId: row.tenant_id, userId: row.owner_id, bridgeId: row.id } : null;
  } }));
  app.route('/api', graph);
  return app;
}
