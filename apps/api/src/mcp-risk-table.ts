import { isMcpToolName, mcpServerKey, mcpTargetIsClean, type McpTransport } from '@brain-ripple/contracts/mcp-identity';

/**
 * The risk of each MCP tool we know, by server and tool. Only this file decides that a tool is less than A3: nothing the
 * Bridge or the tool says about itself does, and no API can change it. A change here is a permission change.
 */
export type McpRiskLevel = 'A0' | 'A1' | 'A2' | 'A3' | 'deny';
export type McpRiskServer =
  | { transport: 'http' | 'sse'; target: string } // the whole target_norm, e.g. 'https://mcp.example.com:443/mcp'
  | { transport: 'stdio'; argv: readonly string[] }; // the whole argv, with the package and its version
export interface McpRiskRule {
  server: McpRiskServer;
  tool: string;
  level: McpRiskLevel;
  /** Which argument names what the call acts on. Null: the general argument names (mcpTargetFields). */
  target: { field: string; kind: 'url' | 'id' | 'path' | 'query' } | null;
  /** Why this level, for the people who review a change here. */
  note: string;
}

/** Empty until each row is measured against the real server: a tool not listed here is A3 and cannot be marked. */
export const mcpRiskTable: readonly McpRiskRule[] = [];

const levels: readonly McpRiskLevel[] = ['A0', 'A1', 'A2', 'A3', 'deny'];

const ruleTarget = (server: McpRiskServer) => server.transport === 'stdio' ? JSON.stringify(server.argv) : server.target;

/**
 * Why a table cannot be used, or null. A row must name one whole server in its normal form (no key in it, https only)
 * and one valid tool name, once. A stdio command runs whatever PATH finds, unsigned, so it is never less than A3.
 */
export async function riskTableProblem(table: readonly McpRiskRule[]): Promise<string | null> {
  const seen = new Set<string>();
  for (const [index, rule] of table.entries()) {
    const where = 'row ' + index;
    if (!levels.includes(rule.level)) return where + ': unknown level';
    if (!isMcpToolName(rule.tool)) return where + ': bad tool name';
    if (!rule.note.trim()) return where + ': no note';
    const target = ruleTarget(rule.server);
    if (!await mcpTargetIsClean(rule.server.transport, target)) return where + ': target not in its normal form';
    if (rule.server.transport !== 'stdio' && !target.startsWith('https://')) return where + ': not https';
    if (rule.server.transport === 'stdio' && rule.level !== 'A3' && rule.level !== 'deny') return where + ': stdio below A3';
    if (rule.target && !rule.target.field.trim()) return where + ': empty target field';
    const key = rule.server.transport + '\n' + target + '\n' + rule.tool;
    if (seen.has(key)) return where + ': listed twice';
    seen.add(key);
  }
  return null;
}

/** The rows by server_key and tool. Throws on a table riskTableProblem refuses, so a bad table never starts. */
export async function riskIndex(table: readonly McpRiskRule[] = mcpRiskTable) {
  const problem = await riskTableProblem(table);
  if (problem) throw new Error('mcp risk table: ' + problem);
  const index = new Map<string, McpRiskRule>();
  for (const rule of table) {
    const transport: McpTransport = rule.server.transport;
    index.set(await mcpServerKey(transport, ruleTarget(rule.server)) + '\n' + rule.tool, rule);
  }
  return index;
}
export type McpRiskIndex = Awaited<ReturnType<typeof riskIndex>>;

/**
 * The level of one call of an accepted tool. The table comes first: a row's deny or A3 holds over any mark. Only a row
 * at A0 or A1 lets the person's mark make it A0. A tool not in the table is A3, marked or not.
 */
export function mcpRiskLevel(index: McpRiskIndex, call: { server_key: string; tool: string }, marked: boolean) {
  const rule = index.get(call.server_key + '\n' + call.tool);
  if (!rule) return { level: 'A3' as const, rule: null, byMark: false };
  const markable = rule.level === 'A0' || rule.level === 'A1';
  if (markable && marked) return { level: 'A0' as const, rule, byMark: true };
  return { level: rule.level, rule, byMark: false };
}

/** Only a tool the table puts at A0 or A1 can be marked "read only, no approval". */
export const mcpCanMark = (index: McpRiskIndex, call: { server_key: string; tool: string }) => {
  const level = index.get(call.server_key + '\n' + call.tool)?.level;
  return level === 'A0' || level === 'A1';
};
