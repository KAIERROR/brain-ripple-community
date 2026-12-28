import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'kysely';
import { agentApiPaths, mcpChangeConfirm, mcpChangeRecord, mcpChangeRequest, mcpChangeResult, mcpServerOffResult } from '@brain-ripple/contracts/a2a';
import type { McpChangeRequest } from '@brain-ripple/contracts/a2a';
import { McpServerKey } from '@brain-ripple/contracts/desktop';
import { mcpChangeFingerprint, mcpReservedTarget, mcpServerKey, mcpTargetIsClean, type McpTransport } from '@brain-ripple/contracts/mcp-identity';
import type { Audit } from './audit-port.ts';
import { endGrants, grantsEnded } from './computer-use.ts';
import { withSession } from './db.ts';
import type { DbSession, DbTransaction, openDb } from './db.ts';
import { desktopProofValid } from './desktop-proof.ts';
import { ApiError, readBody } from './http.ts';
import { riskTable } from './mcp-accepted.ts';
import { mcpCanMark } from './mcp-risk-table.ts';
import type { RateLimiter } from './rate-limit.ts';

type Accept = Extract<McpChangeRequest, { op: 'accept' }>;
type Mark = Extract<McpChangeRequest, { op: 'mark_readonly' }>;
/** What is kept on the change row: the request as checked, with the server_key the API worked out. */
type Stored = (Accept & { server_key: string; target_norm: string }) | Mark;

/** 400 (409 when confirming) unless the target is in its normal form, with no key shape and no code in it, and is not the Computer Use driver. */
async function acceptable(change: Accept, fail: 'BAD_REQUEST' | 'CONFLICT' = 'BAD_REQUEST') {
  const transport: McpTransport = change.server.transport;
  if (!await mcpTargetIsClean(transport, change.server.target)) throw new ApiError(fail);
  if (mcpReservedTarget(transport, change.server.target)) throw new ApiError(fail, '這是「讓 AI 操作電腦」自己用的服務，不能另外接受。');
  return { ...change, server_key: await mcpServerKey(transport, change.server.target), target_norm: change.server.target };
}

/**
 * A mark needs the tool accepted and on, on a server that is on, with this very format hash, on a target that is not
 * the driver's, and the risk table at A0 or A1 for it on a row it does not say cannot be marked. Checked when the change is asked for and again when it is
 * confirmed: anything may have moved in between. `fail` is 400 then 409.
 */
async function markable(tx: DbTransaction, session: DbSession, mark: Mark, fail: 'BAD_REQUEST' | 'CONFLICT') {
  const row = (await sql<{ transport: McpTransport; target_norm: string }>`select s.transport, s.target_norm
      from mcp_tools_accepted t
      join mcp_servers s on s.tenant_id = t.tenant_id and s.user_id = t.user_id and s.server_key = t.server_key
      where t.tenant_id = ${session.tenantId} and t.user_id = ${session.userId} and t.server_key = ${mark.server_key}
        and t.tool = ${mark.tool} and t.schema_hash = ${mark.schema_hash} and t.enabled and s.enabled`
    .execute(tx)).rows.at(0);
  if (!row || mcpReservedTarget(row.transport, row.target_norm) || !mcpCanMark(await riskTable(), mark)) {
    throw new ApiError(fail, '這個工具不能標成唯讀免核准。');
  }
}

const summaryOf = (change: Stored, serverName: string) => change.op === 'accept'
  ? `接受「${serverName}」的 ${String(change.tools.length)} 個工具`
  : `把「${serverName}」的 ${change.tool} 標成唯讀，免核准`;

/** Takes back the live mark of each tool, ends its MCP grants, and audits both. */
async function takeBack(tx: DbTransaction, session: DbSession, audit: Audit, serverKey: string, tools: readonly string[],
  reason: 'schema_changed' | 'tool_off') {
  if (tools.length === 0) return;
  const marks = (await sql<{ id: string; tool: string }>`update mcp_tool_marks set revoked_at = now()
      where tenant_id = ${session.tenantId} and user_id = ${session.userId} and server_key = ${serverKey}
        and tool = any(${tools}::text[]) and revoked_at is null returning id, tool`.execute(tx)).rows;
  for (const mark of marks) {
    await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'mcp.mark_revoked', objectId: mark.id,
      metadata: { server_key: serverKey, tool: mark.tool, mark_id: mark.id, reason } });
  }
  const grants = (await sql<{ id: string }>`select id from computer_use_grants where tenant_id = ${session.tenantId}
      and user_id = ${session.userId} and server_key = ${serverKey} and tool = any(${tools}::text[]) and ended_at is null
      order by id`.execute(tx)).rows;
  for (const grant of grants) await grantsEnded(tx, session, audit, await endGrants(tx, 'taken_back', { grantId: grant.id }));
}

/**
 * Accepts exactly this list: a new tool is written, one with another format hash gets the new one (its mark and grants
 * taken back), one turned off comes back on, and one left out is turned off (mark and grants taken back too). Each
 * of these gets a new accepted_at, so no card made before can be used on it. A server turned off comes back on with a
 * new accepted_at as well; its name may change.
 */
async function applyAccept(tx: DbTransaction, session: DbSession, audit: Audit, change: Extract<Stored, { op: 'accept' }>, changeId: string) {
  const { tenantId, userId } = session;
  const server = (await sql<{ enabled: boolean }>`select enabled from mcp_servers where tenant_id = ${tenantId}
      and user_id = ${userId} and server_key = ${change.server_key} for update`.execute(tx)).rows.at(0);
  if (!server) {
    await sql`insert into mcp_servers (tenant_id, user_id, server_key, name, transport, target_norm)
      values (${tenantId}, ${userId}, ${change.server_key}, ${change.server.name}, ${change.server.transport}, ${change.target_norm})`
      .execute(tx);
  } else {
    await sql`update mcp_servers set name = ${change.server.name}, enabled = true,
        accepted_at = case when enabled then accepted_at else now() end
      where tenant_id = ${tenantId} and user_id = ${userId} and server_key = ${change.server_key}`.execute(tx);
  }
  const before = new Map((await sql<{ tool: string; schema_hash: string; enabled: boolean }>`select tool, schema_hash, enabled
      from mcp_tools_accepted where tenant_id = ${tenantId} and user_id = ${userId} and server_key = ${change.server_key}
      for update`.execute(tx)).rows.map((row) => [row.tool, row]));
  const changed: string[] = [];
  for (const { tool, schema_hash } of change.tools) {
    const old = before.get(tool);
    if (!old) {
      await sql`insert into mcp_tools_accepted (tenant_id, user_id, server_key, tool, schema_hash)
        values (${tenantId}, ${userId}, ${change.server_key}, ${tool}, ${schema_hash})`.execute(tx);
    } else if (old.schema_hash !== schema_hash || !old.enabled || !server?.enabled) {
      if (old.schema_hash !== schema_hash) changed.push(tool);
      await sql`update mcp_tools_accepted set schema_hash = ${schema_hash}, enabled = true, accepted_at = now()
        where tenant_id = ${tenantId} and user_id = ${userId} and server_key = ${change.server_key} and tool = ${tool}`.execute(tx);
    }
  }
  const listed = new Set(change.tools.map((one) => one.tool));
  const off = [...before.values()].filter((row) => row.enabled && !listed.has(row.tool)).map((row) => row.tool);
  if (off.length > 0) {
    await sql`update mcp_tools_accepted set enabled = false where tenant_id = ${tenantId} and user_id = ${userId}
      and server_key = ${change.server_key} and tool = any(${off}::text[])`.execute(tx);
  }
  await takeBack(tx, session, audit, change.server_key, changed, 'schema_changed');
  await takeBack(tx, session, audit, change.server_key, off, 'tool_off');
  await audit.record(tx, { tenantId, actorId: userId, action: 'mcp.server_accepted', objectId: changeId,
    metadata: { server_key: change.server_key, tool_count: change.tools.length, turned_off: off.length } });
}

async function applyMark(tx: DbTransaction, session: DbSession, audit: Audit, mark: Mark) {
  await markable(tx, session, mark, 'CONFLICT');
  const id = 'mtm_' + randomUUID().replaceAll('-', '');
  const made = (await sql<{ id: string }>`insert into mcp_tool_marks (id, tenant_id, user_id, server_key, tool, schema_hash)
      values (${id}, ${session.tenantId}, ${session.userId}, ${mark.server_key}, ${mark.tool}, ${mark.schema_hash})
      on conflict do nothing returning id`.execute(tx)).rows.at(0);
  if (!made) throw new ApiError('CONFLICT', '這個工具已經標成唯讀免核准。');
  await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'mcp.tool_marked', objectId: id,
    metadata: { server_key: mark.server_key, tool: mark.tool, mark_id: id } });
}

/**
 * Turns one server of this person off, with every tool, mark and grant of it, and drops what they asked for on it and
 * did not confirm yet, so an accept that is on its way cannot turn it on again. The changes are locked before the
 * server, as a confirm does. Nothing there, or off already, is the same answer and no second audit line.
 */
async function turnOff(tx: DbTransaction, session: DbSession, audit: Audit, serverKey: string) {
  const { tenantId, userId } = session;
  await sql`select id from mcp_changes where tenant_id = ${tenantId} and user_id = ${userId} and used_at is null
    and content is not null and content->>'server_key' = ${serverKey} order by id for update`.execute(tx);
  await sql`update mcp_changes set content = null where tenant_id = ${tenantId} and user_id = ${userId} and used_at is null
    and content is not null and content->>'server_key' = ${serverKey}`.execute(tx);
  const server = (await sql<{ enabled: boolean }>`select enabled from mcp_servers where tenant_id = ${tenantId}
      and user_id = ${userId} and server_key = ${serverKey} for update`.execute(tx)).rows.at(0);
  if (!server) return;
  const tools = (await sql<{ tool: string }>`update mcp_tools_accepted set enabled = false where tenant_id = ${tenantId}
      and user_id = ${userId} and server_key = ${serverKey} and enabled returning tool`.execute(tx)).rows.map((row) => row.tool);
  if (!server.enabled && tools.length === 0) return;
  await sql`update mcp_servers set enabled = false where tenant_id = ${tenantId} and user_id = ${userId}
    and server_key = ${serverKey}`.execute(tx);
  await takeBack(tx, session, audit, serverKey, tools, 'tool_off');
  await audit.record(tx, { tenantId, actorId: userId, action: 'mcp.server_off', metadata: { server_key: serverKey, turned_off: tools.length } });
}

/**
 * POST /api/mcp/changes and /api/mcp/changes/:id/confirm, and /api/mcp/servers/:key/off. Accepting a server's tools or marking one read
 * only is asked for first: the API checks it, keeps it as it is, and gives back an id and a time. The desktop App signs
 * those with the fingerprint of what the person read in it (kind mcp_change, answer the op, scope once), and the confirm
 * applies what was kept, once, within 5 minutes, after checking everything again. The fingerprint is worked out here from
 * what was kept, never taken from the request. Turning a server off needs no proof and no limit: it only takes away.
 * Only the person's session: a Bridge token never gets here.
 */
export interface McpRouteOptions { limiter: RateLimiter }

export function mcpRoutes(db: ReturnType<typeof openDb>, audit: Audit, { limiter }: McpRouteOptions) {
  const routes = new Hono<{ Variables: { session: DbSession } }>();
  const strip = (path: string) => path.replace(/^\/api/, '');

  routes.post(strip(agentApiPaths.mcpChanges), async (c) => {
    const input = mcpChangeRequest.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    const session = c.get('session');
    // Each ask keeps a row, so asking is limited per person like the other Agent writes.
    if (!limiter.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
    const record = await withSession(db, session, async (tx) => {
      // What the person asked for before and let expire is not kept: its content goes when they ask again.
      await sql`update mcp_changes set content = null where tenant_id = ${session.tenantId} and user_id = ${session.userId}
        and content is not null and used_at is null and expires_at <= clock_timestamp()`.execute(tx);
      let stored: Stored;
      let serverName: string;
      if (input.data.op === 'accept') {
        stored = await acceptable(input.data);
        serverName = input.data.server.name;
      } else {
        await markable(tx, session, input.data, 'BAD_REQUEST');
        stored = input.data;
        serverName = (await sql<{ name: string }>`select name from mcp_servers where tenant_id = ${session.tenantId}
          and user_id = ${session.userId} and server_key = ${input.data.server_key}`.execute(tx)).rows[0]?.name ?? '';
      }
      const id = 'mcc_' + randomUUID().replaceAll('-', '');
      const row = (await sql<{ created_at: Date; expires_at: Date }>`insert into mcp_changes (id, tenant_id, user_id, op, content)
          values (${id}, ${session.tenantId}, ${session.userId}, ${stored.op}, ${JSON.stringify(stored)}::jsonb)
          returning created_at, expires_at`.execute(tx)).rows[0];
      return mcpChangeRecord.parse({ id, op: stored.op, server_key: stored.server_key, summary: summaryOf(stored, serverName),
        issued_at: row.created_at.toISOString(), expires_at: row.expires_at.toISOString() });
    });
    return c.json(record, 201);
  });

  routes.post(strip(agentApiPaths.mcpChangeConfirm(':id')), async (c) => {
    const input = mcpChangeConfirm.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    const id = c.req.param('id') ?? '';
    const session = c.get('session');
    const result = await withSession(db, session, async (tx) => {
      const change = (await sql<{ op: 'accept' | 'mark_readonly'; content: Stored | null; created_at: Date; live: boolean }>`
        select op, content, created_at, expires_at > clock_timestamp() as live from mcp_changes
        where tenant_id = ${session.tenantId} and user_id = ${session.userId} and id = ${id} for update`.execute(tx)).rows.at(0);
      if (!change) throw new ApiError('NOT_FOUND');
      if (!change.content || !change.live) throw new ApiError('CONFLICT', '這項變更已經用過或過期，請重新操作。');
      const macs = (await sql<{ id: string; desktop_key: string }>`select id, desktop_key from bridges
        where tenant_id = ${session.tenantId} and owner_id = ${session.userId} and revoked_at is null
          and desktop_key is not null and not desktop_key_mismatch`.execute(tx)).rows;
      const stored = change.content;
      const fields = { kind: 'mcp_change' as const, id, answer: change.op, scope: 'once' as const, tenant_id: session.tenantId,
        user_id: session.userId, issued_at: change.created_at.toISOString(), fingerprint: await mcpChangeFingerprint(stored) };
      if (!macs.some((mac) => desktopProofValid(mac.desktop_key, { ...fields, bridge_id: mac.id }, input.data.desktop_proof))) {
        throw new ApiError('BAD_REQUEST', '請在你配對過的 Mac 上確認。');
      }
      // Checked again as asked (the target and the driver's list, or the mark's conditions), then applied as kept.
      if (stored.op === 'accept') {
        const again = await acceptable({ op: 'accept', server: stored.server, tools: stored.tools }, 'CONFLICT');
        if (again.server_key !== stored.server_key) throw new ApiError('CONFLICT');
        await applyAccept(tx, session, audit, stored, id);
      } else {
        await applyMark(tx, session, audit, stored);
      }
      await sql`update mcp_changes set used_at = now(), content = null
        where tenant_id = ${session.tenantId} and id = ${id}`.execute(tx);
      return mcpChangeResult.parse({ id, op: stored.op, server_key: stored.server_key });
    });
    return c.json(result);
  });

  routes.post(strip(agentApiPaths.mcpServerOff(':key')), async (c) => {
    const key = McpServerKey.safeParse(c.req.param('key'));
    if (!key.success) throw new ApiError('BAD_REQUEST');
    const session = c.get('session');
    await withSession(db, session, (tx) => turnOff(tx, session, audit, key.data));
    return c.json(mcpServerOffResult.parse({ server_key: key.data, enabled: false }));
  });

  return routes;
}

