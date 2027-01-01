import { Hono } from 'hono';
import { sql } from 'kysely';
import { agentApiPaths, computerUseGrantList, desktopProofNeeded } from '@brain-ripple/contracts/a2a';
import type { McpCall } from '@brain-ripple/contracts/bridge';
import { computerUseElsewhereText, desktopOnlyApproveText, goesWithoutAsking } from '@brain-ripple/contracts/desktop';
import type { ComputerUseRequest, DesktopProofFields } from '@brain-ripple/contracts/desktop';
import type { Audit } from './audit-port.ts';
import { hiddenAgentMention } from './agents.ts';
import { computerUseMayRun } from './computer-use-guard.ts';
import { withSession } from './db.ts';
import type { DbSession, DbTransaction, openDb } from './db.ts';
import { desktopProofValid } from './desktop-proof.ts';
import { ApiError } from './http.ts';

export type GrantEndReason = 'taken_back' | 'expired' | 'new_conversation' | 'new_pairing' | 'bridge_revoked' | 'switch_off'
  | 'key_mismatch' | 'emergency_stop';
export interface EndedGrant { grant_id: string; reason: GrantEndReason | 'replaced' }

/**
 * Checks the proof of an approve (a decision card's option, a core-tier confirmation) that is not a computer_use card:
 * needed only while the caller's Computer Use may run, signed by any of their own paired Macs. 400 when it does not check.
 */
export async function requireDesktopProof(tx: DbTransaction, session: DbSession,
  about: Pick<DesktopProofFields, 'kind' | 'id' | 'answer'> & { issuedAt: Date }, proof: string | undefined) {
  if (!await computerUseMayRun(tx, session)) return;
  const macs = (await sql<{ id: string; desktop_key: string }>`select id, desktop_key from bridges where tenant_id = ${session.tenantId}
    and owner_id = ${session.userId} and revoked_at is null and desktop_key is not null and not desktop_key_mismatch`.execute(tx)).rows;
  const { issuedAt, ...fields } = about;
  if (!macs.some((mac) => desktopProofValid(mac.desktop_key, { ...fields, scope: 'once', bridge_id: mac.id,
    tenant_id: session.tenantId, user_id: session.userId, issued_at: issuedAt.toISOString() }, proof))) {
    throw new ApiError('BAD_REQUEST', desktopOnlyApproveText);
  }
}

/** What each kind of card that only its own Mac approves may be approved for. */
const cardScopes = new Map<DesktopProofFields['kind'], readonly DesktopProofFields['scope'][]>([
  ['computer_use_step', ['once', 'conversation_app']], ['approval', ['conversation_tool']],
]);

/**
 * Checks the approve of a computer_use card (kind computer_use_step), or of an MCP card allowed for the conversation
 * (approval): only the Mac that asked, still paired, and for a step with its switch on (an MCP tool needs no Computer
 * Use). The caller names the kind from the card, never from the scope the page sent; any other pair is refused. Locks
 * that Bridge's row, so call it before the task is locked; unpairing or the switch going off waits, or is seen here.
 */
export async function requireCardProof(tx: DbTransaction, session: DbSession,
  card: { id: string; requested_by_bridge: string | null; created_at: Date }, kind: DesktopProofFields['kind'],
  scope: DesktopProofFields['scope'], proof: string | undefined) {
  if (!cardScopes.get(kind)?.includes(scope)) throw new ApiError('BAD_REQUEST', computerUseElsewhereText);
  const mac = (await sql<{ id: string; desktop_key: string }>`select id, desktop_key from bridges where tenant_id = ${session.tenantId}
    and id = ${card.requested_by_bridge} and owner_id = ${session.userId} and revoked_at is null and desktop_key is not null
    and not desktop_key_mismatch and (computer_use_enabled or ${kind === 'approval'}) for update`.execute(tx)).rows.at(0);
  if (!mac || !desktopProofValid(mac.desktop_key, { kind, id: card.id,
    answer: 'approve', scope, bridge_id: mac.id, tenant_id: session.tenantId, user_id: session.userId,
    issued_at: card.created_at.toISOString() }, proof)) {
    throw new ApiError('BAD_REQUEST', computerUseElsewhereText);
  }
}

interface StepTask { id: string; claimed_by_bridge: string | null; claimed_local?: boolean }

/** Whether this run may send Computer Use steps: a local task on a Bridge with a matching desktop key and its switch on. */
export async function stepsAccepted(tx: DbTransaction, session: DbSession, task: StepTask) {
  if (!task.claimed_local || !task.claimed_by_bridge) return false;
  return (await sql<{ ok: boolean }>`select desktop_key is not null and not desktop_key_mismatch and computer_use_enabled
      and revoked_at is null as ok from bridges
    where tenant_id = ${session.tenantId} and id = ${task.claimed_by_bridge} and owner_id = ${session.userId}`
    .execute(tx)).rows.at(0)?.ok === true;
}

/**
 * Lets a step through without a card and audits it (K-5), or false: it needs one. `bundleId` is the app's id as the
 * Bridge sent it: the masked one could read the same for two apps.
 */
export async function letStepThrough(tx: DbTransaction, session: DbSession, audit: Audit, task: StepTask,
  step: { request: ComputerUseRequest; bundleId: string; allowedBy?: 'app_setting' | undefined }) {
  // only the steps on the list go without a card, whatever the Mac's setting or an earlier card allowed.
  if (!goesWithoutAsking(step.request)) return false;
  const about = { act: step.request.act, bundle_id: step.request.app.bundle_id };
  const grantId = step.allowedBy ? null : (await sql<{ id: string | null }>`
    select br_use_computer_use_grant(${task.id}, ${step.bundleId}) as id`.execute(tx)).rows[0]?.id ?? null;
  if (!step.allowedBy && grantId === null) return false;
  await audit.record(tx, {
    tenantId: session.tenantId, actorId: session.userId, action: 'computer_use.step_allowed', objectId: task.id,
    metadata: grantId === null ? { ...about, via: 'app_setting' } : { ...about, via: 'grant', grant_id: grantId },
  });
  return true;
}

export async function mcpGrantFor(tx: DbTransaction, taskId: string, tool: Omit<McpCall, 'args_sha256' | 'args_json'>) {
  return (await sql<{ id: string | null }>`
    select br_use_mcp_grant(${taskId}, ${tool.server_key}, ${tool.tool}, ${tool.schema_hash}, ${tool.accepted_id ?? null}) as id`
    .execute(tx)).rows[0]?.id ?? null;
}

interface MadeGrant { grant_id: string; ended_id: string | null; ended_reason: EndedGrant['reason'] | null }

/** The database's refusal (205) of a conversation grant for an Agent that is not the signer's own staff or personal one. */
export const notOwnAgentGrant = 'conversation grant: own staff or personal agent only';

/** That one refusal becomes FORBIDDEN with the default message (no Agent id, kind or owner); any other error, even
 *  another 42501, goes up unchanged. The whole decision rolls back, so the card stays pending. */
function refuseNotOwnAgent(error: unknown): never {
  if (error instanceof Error && 'code' in error && error.code === '42501' && error.message.includes(notOwnAgentGrant)) {
    throw new ApiError('FORBIDDEN');
  }
  throw error;
}

/** Makes the grant of a card just approved with scope conversation_app. The caller audits the result (grantMade). */
export async function makeGrant(tx: DbTransaction, approvalId: string) {
  try {
    return (await sql<MadeGrant>`select * from br_make_computer_use_grant(${approvalId})`.execute(tx)).rows.at(0);
  } catch (error) {
    return refuseNotOwnAgent(error);
  }
}

/** Makes the grant of a card just approved with scope conversation_tool; refused whole when the database makes none. */
export async function makeMcpGrant(tx: DbTransaction, approvalId: string) {
  let made: MadeGrant | undefined;
  try {
    made = (await sql<MadeGrant>`select * from br_make_mcp_grant(${approvalId})`.execute(tx)).rows.at(0);
  } catch (error) {
    return refuseNotOwnAgent(error);
  }
  if (!made) throw new ApiError('BAD_REQUEST');
  return made;
}

/** Audits a grant just made, and the one it replaced: what it is for by its identity only, never a target, what was sent
 *  or the accepted id. */
export async function grantMade(tx: DbTransaction, session: DbSession, audit: Audit, approvalId: string,
  about: { bundle_id: string } | { server_key: string; tool: string }, made: MadeGrant | undefined) {
  if (!made) return;
  if (made.ended_id && made.ended_reason) await grantsEnded(tx, session, audit, [{ grant_id: made.ended_id, reason: made.ended_reason }]);
  await audit.record(tx, 'bundle_id' in about ? {
    tenantId: session.tenantId, actorId: session.userId, action: 'computer_use.grant_made', objectId: made.grant_id,
    metadata: { approval_id: approvalId, bundle_id: about.bundle_id },
  } : {
    tenantId: session.tenantId, actorId: session.userId, action: 'mcp.grant_made', objectId: made.grant_id,
    metadata: { server_key: about.server_key, tool: about.tool, grant_id: made.grant_id },
  });
}

/** Ends the caller's open grants (see br_end_computer_use_grants). The row changes only; the caller audits (grantsEnded). */
export async function endGrants(tx: DbTransaction, reason: GrantEndReason,
  which: { grantId?: string; dmAgentId?: string; everyone?: boolean } = {}) {
  return (await sql<EndedGrant>`select * from br_end_computer_use_grants(${reason}, ${which.grantId ?? null}::text,
    ${which.dmAgentId ?? null}::text, ${which.everyone ?? false})`.execute(tx)).rows;
}

/** Every grant ended here is the caller's own (br_end_computer_use_grants), expired ones too, so the caller is the actor:
 *  computer_use.grant_ended is not a system action (migration 103 refuses it with no actor). */
export async function grantsEnded(tx: DbTransaction, session: DbSession, audit: Audit, ended: readonly EndedGrant[]) {
  for (const { grant_id: objectId, reason } of ended) {
    await audit.record(tx, {
      tenantId: session.tenantId, actorId: session.userId, action: 'computer_use.grant_ended', objectId,
      metadata: { end_reason: reason },
    });
  }
}

/** GET and DELETE /api/computer-use/grants: the caller's own, live ones. GET /api/computer-use/proof-needed: whether the
 *  caller's approves need a desktop proof now (requireDesktopProof's own test). */
export function computerUseRoutes(db: ReturnType<typeof openDb>, audit: Audit) {
  const routes = new Hono<{ Variables: { session: DbSession } }>();
  const strip = (path: string) => path.replace(/^\/api/, '');

  routes.get(strip(agentApiPaths.computerUseGrants), async (c) => {
    const session = c.get('session');
    const rows = await withSession(db, session, async (tx) => (await sql<{ id: string; agent_id: string; agent_name: string | null;
      bundle_id: string | null; app_name: string | null; server_key: string | null; tool: string | null;
      conversation_start_id: string; created_at: Date; expires_at: Date }>`
      select g.*, a.name as agent_name from computer_use_grants g
        left join agents a on a.tenant_id = g.tenant_id and a.id = g.agent_id
      where g.tenant_id = ${session.tenantId} and g.user_id = ${session.userId} and g.ended_at is null
        and g.expires_at > clock_timestamp() order by g.created_at desc, g.id`.execute(tx)).rows);
    const shown = (row: (typeof rows)[number]) => ({
      id: row.id, agent_id: row.agent_id, agent_name: row.agent_name ?? hiddenAgentMention,
      conversation_start_id: row.conversation_start_id,
      created_at: row.created_at.toISOString(), expires_at: row.expires_at.toISOString(),
    });
    // A grant is an App or an MCP tool, whole (migration 135), so server_key alone tells them apart.
    return c.json(computerUseGrantList.parse({
      items: rows.filter((row) => row.server_key === null)
        .map((row) => ({ ...shown(row), app: { bundle_id: row.bundle_id, name: row.app_name } })),
      mcp_items: rows.filter((row) => row.server_key !== null)
        .map((row) => ({ ...shown(row), mcp: { server_key: row.server_key, tool: row.tool } })),
    }));
  });

  routes.get(strip(agentApiPaths.computerUseProofNeeded), async (c) => {
    const session = c.get('session');
    const needed = await withSession(db, session, (tx) => computerUseMayRun(tx, session));
    return c.json(desktopProofNeeded.parse({ needed }));
  });

  routes.delete(strip(agentApiPaths.computerUseGrant(':id')), async (c) => {
    const session = c.get('session');
    await withSession(db, session, async (tx) => {
      const ended = await endGrants(tx, 'taken_back', { grantId: c.req.param('id') ?? '' });
      if (ended.length === 0) throw new ApiError('NOT_FOUND');
      await grantsEnded(tx, session, audit, ended);
    });
    return c.body(null, 204);
  });

  return routes;
}

