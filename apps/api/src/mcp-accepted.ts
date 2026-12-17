import type { McpCall } from '@brain-ripple/contracts/bridge';
import { mcpReservedTarget, type McpTransport } from '@brain-ripple/contracts/mcp-identity';
import { sql } from 'kysely';
import type { DbSession, DbTransaction } from './db.ts';
import { mcpCallTarget, mcpRiskLevel, riskIndex, type McpRiskIndex } from './mcp-risk-table.ts';

/**
 * The person's own accepted tool this call names, or null when it is unknown: the server is not theirs in this company,
 * or is turned off, the tool is not accepted or turned off, its format hash is not the one accepted, or the server is
 * kept for the Computer Use driver. Only the server's rows decide; nothing the Bridge says about the tool does.
 * `name`: the one the person gave the server. `marked`: a mark "read only, no approval" of this very tool, format hash and all, not taken back.
 */
export async function acceptedMcpTool(tx: DbTransaction, session: DbSession, call: McpCall) {
  const row = (await sql<{ transport: McpTransport; target_norm: string; name: string; marked: boolean }>`
    select s.transport, s.target_norm, s.name, exists (select from mcp_tool_marks m
        where m.tenant_id = t.tenant_id and m.user_id = t.user_id and m.server_key = t.server_key and m.tool = t.tool
          and m.schema_hash = t.schema_hash and m.revoked_at is null) as marked
      from mcp_tools_accepted t
      join mcp_servers s on s.tenant_id = t.tenant_id and s.user_id = t.user_id and s.server_key = t.server_key
      where t.tenant_id = ${session.tenantId} and t.user_id = ${session.userId} and t.server_key = ${call.server_key}
        and t.tool = ${call.tool} and t.schema_hash = ${call.schema_hash} and t.enabled and s.enabled`
    .execute(tx)).rows.at(0);
  if (!row || mcpReservedTarget(row.transport, row.target_norm)) return null;
  return { marked: row.marked, name: row.name };
}

let index: Promise<McpRiskIndex> | undefined;
const riskTable = () => (index ??= riskIndex());

/**
 * The checks of an MCP call after mcpRefusal: an unknown tool is refused without a card, one the risk table denies is
 * refused whatever the person marked, and so is a call whose masked arguments do not say what it acts on (`refused`).
 * Otherwise the level the call is at and its target. `table`: the shipped one unless a test gives another.
 */
export async function mcpCallLevel(tx: DbTransaction, session: DbSession, call: McpCall, table = riskTable()) {
  const accepted = await acceptedMcpTool(tx, session, call);
  if (!accepted) return { refused: { outcome: 'denied' as const, reason: 'mcp_unknown_tool' as const } };
  const risk = mcpRiskLevel(await table, call, accepted.marked);
  if (risk.level === 'deny') return { refused: { outcome: 'denied' as const, reason: 'mcp_fixed_deny' as const } };
  const target = mcpCallTarget(risk.rule, call.args_json);
  if (!target) return { refused: { outcome: 'denied' as const, reason: 'mcp_no_target' as const } };
  return { level: risk.level, byMark: risk.byMark, rule: risk.rule, target, name: accepted.name };
}
