import { createHash } from 'node:crypto';
import type { BridgeEvent, McpCall } from '@brain-ripple/contracts/bridge';
import { mcpAction } from '@brain-ripple/contracts/mcp-identity';
import { dataLevelRank, type ActionLevel, type DataLevel } from '@brain-ripple/contracts/policy';
import type { Audit } from './audit-port.ts';
import { mcpGrantFor } from './computer-use.ts';
import type { DbSession, DbTransaction } from './db.ts';
import { isMcpAction } from './takeover-waiting.ts';

type ActionRequest = Extract<BridgeEvent, { type: 'action_request' }>;

/** An action that says, in any way, that it is an MCP call: by its name or by the identity it brings. */
export const saysMcp = (request: ActionRequest) => request.mcp !== undefined || isMcpAction(request.action);

/**
 * Why this MCP call may not even ask, or null. Ask with the request as the Bridge sent it (unmasked). A local task
 * only, which is a message the person typed to their own Agent, on their own Bridge (local-scope.ts). The name must
 * be the identity's own, so a card, an approval and a takeover's hold all speak of the same tool. And the Bridge
 * always says A3: no word of the tool or the Bridge makes it less, only the server's risk table and marks
 * (mcpCallLevel, mcpLevelFor).
 */
export function mcpRefusal(request: ActionRequest, task: { claimed_local?: boolean }) {
  if (!request.mcp || request.action !== mcpAction(request.mcp) || request.computer_use || request.allowed_by) {
    return { outcome: 'denied' as const, reason: 'mcp_unknown_tool' as const };
  }
  if (request.level !== 'A3' || task.claimed_local !== true) return { outcome: 'denied' as const };
  return null;
}

/**
 * A task that read confidential data (its own level, a document's or Drive's): any MCP call of it asks, and for this
 * one call only. Its arguments, even a search word, can carry what it read to another service. The flags only grow.
 */
export const mcpAsksEachCall = (task: { data_level: DataLevel; kb_level?: DataLevel | null; drive_touched?: boolean }) =>
  task.drive_touched === true || dataLevelRank[task.data_level] >= dataLevelRank.confidential
  || (task.kb_level != null && dataLevelRank[task.kb_level] >= dataLevelRank.confidential);

/**
 * The level an MCP call asks at, from what the server found for it (mcpCallLevel), never from the Bridge: the risk
 * table's, A0 by the person's mark, or A3 for a tool not in the table. A3 whatever was found when the task read
 * confidential data, and then `once`: no grant of this conversation lets it through either.
 */
export function mcpLevelFor(found: { level: ActionLevel; byMark: boolean },
  task: Parameters<typeof mcpAsksEachCall>[0]) {
  if (mcpAsksEachCall(task)) return { level: 'A3' as const, byMark: false, once: true };
  return { level: found.level, byMark: found.byMark, once: false };
}

/** Audits an MCP call let through without a card because its person marked the tool "read only, no approval". */
export async function auditAllowedByMark(tx: DbTransaction, session: DbSession, audit: Audit, taskId: string, call: McpCall) {
  await audit.record(tx, {
    tenantId: session.tenantId, actorId: session.userId, action: 'mcp.call_allowed_by_mark', objectId: taskId,
    metadata: { server_key: call.server_key, tool: call.tool, via: 'mark' },
  });
}

/**
 * What an approval of this call is for, as text for approvalMatch: these arguments (hashed before anything was masked)
 * for the tool as it is now, under the text the card showed. Always as long, so nothing of it is ever cut off.
 */
export const mcpMatchText = (call: McpCall, detail: string) => ['mcp v1', call.schema_hash, call.args_sha256,
  createHash('sha256').update(detail).digest('hex')].join('\n');

/** Lets the call through without a card when its person allowed this tool for this conversation, and audits it. */
export async function letCallThrough(tx: DbTransaction, session: DbSession, audit: Audit, taskId: string, call: McpCall) {
  const grantId = await mcpGrantFor(tx, taskId, call);
  if (grantId === null) return false;
  await audit.record(tx, {
    tenantId: session.tenantId, actorId: session.userId, action: 'mcp.call_allowed', objectId: taskId,
    metadata: { server_key: call.server_key, tool: call.tool, grant_id: grantId },
  });
  return true;
}
