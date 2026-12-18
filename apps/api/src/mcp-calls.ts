import { createHash } from 'node:crypto';
import type { BridgeEvent, McpCall } from '@brain-ripple/contracts/bridge';
import { mcpAction } from '@brain-ripple/contracts/mcp-identity';
import { dataLevelRank, type ActionLevel, type DataLevel } from '@brain-ripple/contracts/policy';
import { cutText } from '@brain-ripple/contracts/text';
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
 * table's, A0 by the person's mark, or A3 for a tool not in the table. A tool the table puts at A1 is a read not
 * measured yet: it asks with a card (A3) until its person marks it. A3 whatever was found when the task read
 * confidential data, and then `once`: no grant of this conversation lets it through either.
 */
export function mcpLevelFor(found: { level: ActionLevel; byMark: boolean },
  task: Parameters<typeof mcpAsksEachCall>[0]) {
  if (mcpAsksEachCall(task)) return { level: 'A3' as const, byMark: false, once: true };
  if (found.level === 'A1' && !found.byMark) return { level: 'A3' as const, byMark: false, once: false };
  return { level: found.level, byMark: found.byMark, once: false };
}

/** Audits an MCP call let through without a card because its person marked the tool "read only, no approval". */
export async function auditAllowedByMark(tx: DbTransaction, session: DbSession, audit: Audit, taskId: string, call: McpCall) {
  await audit.record(tx, {
    tenantId: session.tenantId, actorId: session.userId, action: 'mcp.call_allowed_by_mark', objectId: taskId,
    metadata: { server_key: call.server_key, tool: call.tool, via: 'mark' },
  });
}

const argsListed = 20;
const argShown = 200;

/**
 * A call's arguments as its card lists them: the tool, then each top-level name and its value, cut, at most 20.
 * Written by the server from the arguments alone; nothing the Bridge wrote about the call is ever part of it.
 */
export function mcpArgsText(call: McpCall) {
  let args: unknown = null;
  try {
    args = JSON.parse(call.args_json);
  } catch {
    // shown as no arguments; such a call has no target and is refused before any card (mcpCallLevel)
  }
  const entries = typeof args === 'object' && args !== null && !Array.isArray(args) ? Object.entries(args) : [];
  const lines = entries.slice(0, argsListed).map(([name, value]) =>
    cutText(name, 100) + '：' + cutText(typeof value === 'string' ? value : JSON.stringify(value), argShown));
  if (entries.length > argsListed) lines.push('另有 ' + String(entries.length - argsListed) + ' 個參數沒有列出');
  return ['工具：' + call.tool, '參數：', ...lines].join('\n');
}

/**
 * The text of an MCP call's card and chat message, by the server: the server's name the person gave it (and the start
 * of its key), what the call acts on, and its arguments. `call` and `target` as masked; a target masking hid is said so.
 */
export function mcpCardDetail(serverName: string, call: McpCall, target: readonly { field: string; value: string }[] | null) {
  return ['服務：' + cutText(serverName, 100) + '（' + call.server_key.slice(0, 8) + '）',
    '目標：' + (target ? target.map((each) => each.field + '＝' + cutText(each.value, argShown)).join('、') : '（已遮蔽）'),
    mcpArgsText(call)].join('\n');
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
