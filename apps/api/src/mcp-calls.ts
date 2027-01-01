import { createHash } from 'node:crypto';
import { maskedText } from '@brain-ripple/audit';
import type { BridgeEvent, McpCall } from '@brain-ripple/contracts/bridge';
import { mcpAction } from '@brain-ripple/contracts/mcp-identity';
import { dataLevelRank, type ActionLevel, type DataLevel } from '@brain-ripple/contracts/policy';
import { sql } from 'kysely';
import type { Audit } from './audit-port.ts';
import { cellsOf, hiddenCount, hiddenLine, maskCell, textsOf, type FitsCard, type MaskText } from './card-text.ts';
import { mcpGrantFor } from './computer-use.ts';
import type { DbSession, DbTransaction } from './db.ts';
import { mcpCardHolds } from './mcp-accepted.ts';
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

/** Everything that can begin a new line on a screen: one list for names, the target and the values. */
const lineBreak = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;

/** A text in quotes on one line. JSON leaves U+0085, U+2028 and U+2029 as they are, so these are written out too. */
const quoted = (text: string) => JSON.stringify(text).replace(/[\u007f-\u009f\u2028\u2029]/g,
  (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
/** An argument's name comes from the tool: any but a plain one is quoted, so it cannot pass for a line or a label of the card. */
const shownName = (name: string) => /^[A-Za-z0-9_.-]{1,100}$/.test(name) ? name : quoted(name);
/** The person named the server, in any language: quoted only when it is long or has a line break or a control character. */
const shownServer = (name: string) =>
  // eslint-disable-next-line no-control-regex -- exactly the control characters.
  name.length <= 100 && !lineBreak.test(name) && !/[\x00-\x1f\x7f-\x9f]/.test(name) ? name : quoted(name);

/** A call's arguments, each name and value masked on its own. */
const maskedArgs = (call: McpCall, mask: MaskText) =>
  (cellsOf(call.args_json) ?? []).map(([field, value]) => ({ field, value, ...maskCell(field, value, mask) }));

/** The tool, then every argument with its whole value. Each line of a value with line breaks begins with a mark of its own. */
function argLines(call: McpCall, args: ReturnType<typeof maskedArgs>) {
  return ['工具：' + call.tool, '參數：' + String(args.length) + ' 個', ...args.map(({ name, text }) => {
    const label = '・' + shownName(name) + (hiddenCount(text) > 0 ? '（有遮掉的字）' : '') + '：';
    return lineBreak.test(text) ? [label, ...text.split(lineBreak).map((line) => '　│ ' + line)].join('\n') : label + text;
  })];
}

/**
 * A call's arguments as text for mcpMatchText, unmasked: the hash of it is kept, never the text. Written by the server
 * from the arguments alone; nothing the Bridge wrote about the call is ever part of it.
 */
export const mcpArgsText = (call: McpCall) => argLines(call, maskedArgs(call, (text) => text)).join('\n');

/**
 * The text of an MCP call's card and chat message, by the server: the server's name the person gave it (and the start
 * of its key), what the call acts on, how many places are not shown, and every argument. Nothing is cut: a card with no
 * room for it is not made (actionRequest). `call` with its arguments as sent; what is shown of them is masked here, and
 * the target is read from the masked ones, by the fields the server found.
 */
export function mcpCardDetail(serverName: string, call: McpCall, target: readonly { field: string }[], mask: MaskText) {
  const args = maskedArgs(call, mask);
  const fields = [...new Set(target.map((each) => each.field))];
  const acts = '目標：' + args.filter(({ field }) => fields.includes(field)).flatMap(({ value, field, text }) =>
    (Array.isArray(value) && text !== maskedText ? value.map((item) => mask(String(item))) : [text]).map((shown) => field + '＝' + shown)).join('、');
  const hidden = args.reduce((sum, { name, text }) => sum + hiddenCount(name) + hiddenCount(text), 0);
  return ['服務：' + shownServer(serverName) + '（' + call.server_key.slice(0, 8) + '）',
    acts.length > 200 || lineBreak.test(acts) ? '目標：參數 ' + fields.join('、') + '（全文在下面）' : acts,
    ...(hidden > 0 ? [hiddenLine(hidden)] : []),
    ...argLines(call, args)].join('\n');
}

/** An address, however it is written: a browser drops the control characters inside it before it reads it, and a tool any space before it. */
// eslint-disable-next-line no-control-regex -- exactly those characters, and the space.
const isAddress = (text: string) => /^(?:(?:https?|wss?|ftp):|[\\/]{2})/i.test(text.replace(/[\x00-\x20\x7f-\x9f]/g, '').trimStart());

/**
 * Why a call may not have a card, whatever its length, or undefined. A NUL cannot be stored, so it is refused as it is.
 * A name or a value whose hidden part could change what the call does (maskForCard) is told as a card with no room.
 */
export function mcpNoCard(call: McpCall, fits: FitsCard) {
  const texts = (cellsOf(call.args_json) ?? []).flatMap(([name, value]) => [name, ...textsOf(value)]);
  if (texts.some((text) => text.includes('\0'))) return 'refused' as const;
  return texts.every((text) => fits(text, isAddress(text))) ? undefined : 'too_long' as const;
}

/**
 * What an approval of this call is for, as text for approvalMatch: these arguments (hashed before anything was masked)
 * for the tool as it is now, under the text the card showed, and for which time its server was turned on: a yes for one
 * account is not one for another. Never longer than 300 characters, so nothing of it is ever cut off.
 */
export const mcpMatchText = (call: McpCall, detail: string) => ['mcp v1', call.schema_hash, call.args_sha256,
  createHash('sha256').update(detail).digest('hex'), call.accepted_id ?? ''].join('\n');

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

/**
 * The caller's open cards whose tool they may also allow for the whole conversation, each with the Mac that can prove
 * that answer. For their own list of cards only, never a push, a message or the audit: it says what a page offers, and
 * the decision checks everything again.
 */
export async function mcpToolBridges(tx: DbTransaction, session: DbSession) {
  const { rows } = await sql<{ id: string; bridge_id: string } & Parameters<typeof mcpAsksEachCall>[0]>`
    select a.id, b.id as bridge_id, t.data_level, t.kb_level, t.drive_touched from approvals a
      join agent_tasks t on t.tenant_id = a.tenant_id and t.id = a.task_id
      join bridges b on b.tenant_id = a.tenant_id and b.id = a.requested_by_bridge
      join mcp_servers s on s.tenant_id = a.tenant_id and s.user_id = a.origin_user_id and s.server_key = a.mcp_server_key
    where a.tenant_id = ${session.tenantId}
      and a.origin_user_id = ${session.userId}
      and a.status = 'pending'
      and a.mcp_accepted_id is not null
      and a.resubmitted_from is null
      and ${mcpCardHolds(true)}
      and br_mcp_remote(s.transport, s.target_norm)
      and exists (select from br_task_conversation(a.task_id))
      and b.owner_id = a.origin_user_id
      and b.revoked_at is null
      and b.desktop_key is not null
      and not b.desktop_key_mismatch`.execute(tx);
  return new Map(rows.filter((row) => !mcpAsksEachCall(row)).map((row) => [row.id, row.bridge_id]));
}

