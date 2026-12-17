import { createHash } from 'node:crypto';
import type { BridgeEvent, McpCall } from '@brain-ripple/contracts/bridge';
import { mcpAction } from '@brain-ripple/contracts/mcp-identity';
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
 * be the identity's own, so a card, an approval and a takeover's hold all speak of the same tool. And it is A3: no word
 * of the tool or the Bridge makes it less.
 */
export function mcpRefusal(request: ActionRequest, task: { claimed_local?: boolean }) {
  if (!request.mcp || request.action !== mcpAction(request.mcp) || request.computer_use || request.allowed_by) {
    return { outcome: 'denied' as const, reason: 'mcp_unknown_tool' as const };
  }
  if (request.level !== 'A3' || task.claimed_local !== true) return { outcome: 'denied' as const };
  return null;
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
