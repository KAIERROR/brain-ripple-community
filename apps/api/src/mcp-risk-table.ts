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
  /**
   * False: a person's mark does not lower this tool, even at A0 or A1, and asking to mark it is refused. For a tool
   * whose risk is to other people (it reads their personal data), which one person's mark cannot speak for.
   */
  markable?: false;
}

/**
 * Notion's hosted MCP server, at both of the addresses it documents. The rows follow Notion's public tool list
 * (developers.notion.com, guides/mcp/tools-*) and are not yet measured against the server, so each note says so.
 * A tool missing here, or added by Notion later, is A3 and cannot be marked. The target is left to the general
 * argument names until the arguments are measured: a call where none of them is found is refused.
 */
const notionServers: readonly McpRiskServer[] = [
  { transport: 'http', target: 'https://mcp.notion.com:443/mcp' },
  { transport: 'sse', target: 'https://mcp.notion.com:443/sse' },
];
const notionReads = [
  'notion-search', 'notion-connector-search', 'notion-fetch', 'notion-list-pages', 'notion-list-page-backlinks',
  'notion-query-meeting-notes', 'notion-get-self', 'notion-get-teams', 'notion-get-groups', 'notion-get-users',
  'notion-get-tool-access', 'notion-get-async-task', 'notion-query-data-sources', 'notion-get-version-changes',
  'notion-view-version', 'notion-get-comments', 'notion-get-suggested-edit',
];
const notionWrites = [
  'notion-create-pages', 'notion-update-page', 'notion-move-pages', 'notion-duplicate-page', 'notion-delete-pages',
  'notion-create-database', 'notion-update-data-source', 'notion-create-view', 'notion-update-view',
  'notion-delete-databases', 'notion-restore-version', 'notion-restore-pages', 'notion-create-comment',
  'notion-update-comment', 'notion-delete-comment', 'notion-set-discussion-resolved', 'notion-set-comment-reaction',
  'notion-create-suggested-edit', 'notion-resolve-suggested-edit', 'notion-create-file-upload',
];
const notionRow = (server: McpRiskServer, tool: string, level: 'A1' | 'A3'): McpRiskRule => ({
  server, tool, level, target: null, ...(notionUnmarkable.has(tool) ? { markable: false as const } : {}),
  note: (notionUnmarkable.has(tool) ? (notionUnmarkable.get(tool) ?? '') + ', which is personal data: stays A1 when measured and'
    + ' cannot be marked'
    : notionNameLists.has(tool) ? 'Reads only, and lists names; asks with a card until its person marks it. If measuring'
      + ' shows members\' names or emails in what it returns, it cannot be marked'
    : level === 'A1' ? 'Reads only; asks with a card until its person marks it, and goes to A0 by a row of its own once measured'
      : 'Writes to the Notion workspace, which others can see') + ', per Notion\'s public tool list; not measured yet.',
});

/**
 * The reads that stay A1 when the reads are measured, and ask each time: each can reach the workspace's people. The
 * search takes a query for people too, and what it was asked is only what the Bridge says, so it is not trusted here.
 */
const notionUnmarkable = new Map([
  ['notion-search', 'Searches the workspace and can look up its people'],
  ['notion-connector-search', 'Searches the sources connected to the workspace and, to be safe, is treated as able to look up people there'],
  ['notion-get-users', 'Reads the workspace\'s members'],
]);
/** Reads that list only names of teams or groups: markable until a measurement shows they return their members. */
const notionNameLists = new Set(['notion-get-teams', 'notion-get-groups']);

export const mcpRiskTable: readonly McpRiskRule[] = notionServers.flatMap(server => [
  ...notionReads.map(tool => notionRow(server, tool, 'A1')),
  ...notionWrites.map(tool => notionRow(server, tool, 'A3')),
]);

const levels: readonly McpRiskLevel[] = ['A0', 'A1', 'A2', 'A3', 'deny'];

const ruleTarget = (server: McpRiskServer) => server.transport === 'stdio' ? JSON.stringify(server.argv) : server.target;

/**
 * Why a table cannot be used, or null. A row must name one whole server in its normal form (no key in it, https only)
 * and one valid tool name, once. A stdio command runs whatever PATH finds, unsigned, so it is never less than A3.
 */
export async function riskTableProblem(table: readonly McpRiskRule[]): Promise<string | null> {
  const seen = new Set<string>();
  for (const [index, rule] of table.entries()) {
    const where = 'row ' + String(index);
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

/** A row a person's mark may lower to A0: at A0 or A1, and not one the table says cannot be marked. */
const rowMarkable = (rule: McpRiskRule) => (rule.level === 'A0' || rule.level === 'A1') && rule.markable !== false;

/**
 * The level of one call of an accepted tool. The table comes first: a row's deny or A3 holds over any mark. Only a row
 * at A0 or A1 lets the person's mark make it A0. A tool not in the table is A3, marked or not.
 */
export function mcpRiskLevel(index: McpRiskIndex, call: { server_key: string; tool: string }, marked: boolean) {
  const rule = index.get(call.server_key + '\n' + call.tool);
  if (!rule) return { level: 'A3' as const, rule: null, byMark: false };
  if (rowMarkable(rule) && marked) return { level: 'A0' as const, rule, byMark: true };
  return { level: rule.level, rule, byMark: false };
}

type TargetKind = NonNullable<McpRiskRule['target']>['kind'];

/**
 * The argument names that say what a call of a tool not in the table (or a row with no target of its own) acts on, and
 * of what kind. The list is not a defence: such a tool asks every time. It only lets the card name what the call is for.
 */
export const mcpTargetFields: Readonly<Record<string, TargetKind>> = {
  url: 'url', urls: 'url', uri: 'url', href: 'url', endpoint: 'url', webhook: 'url', callback_url: 'url',
  page_id: 'id', database_id: 'id', id: 'id', path: 'path', file: 'path', repo: 'id', channel: 'id',
  destination: 'id', to: 'id', cc: 'id', bcc: 'id', email: 'id', recipient: 'id', recipients: 'id',
};

const isTargetOfKind = (value: string, kind: TargetKind) => {
  if (!value.trim()) return false;
  if (kind !== 'url') return true;
  try {
    return /^https?:$/.test(new URL(value).protocol);
  } catch {
    return false;
  }
};

/** A string, or a list of strings that is not empty, each of the kind; anything else is no target. */
const targetsOf = (value: unknown, kind: TargetKind) => {
  const values = typeof value === 'string' ? [value] : Array.isArray(value) && value.length > 0 ? value : null;
  if (!values?.every((item): item is string => typeof item === 'string' && isTargetOfKind(item, kind))) return null;
  return values;
};

/**
 * What one call acts on, from its masked arguments, or null when that cannot be told: the arguments are not an object,
 * the row's own field is missing or not of its kind, or (with no field of the row's own) none of mcpTargetFields is
 * there or one of them is not of its kind. A call with no target is refused, also of a tool marked read only.
 */
export function mcpCallTarget(rule: McpRiskRule | null, argsJson: string) {
  let args: unknown;
  try {
    args = JSON.parse(argsJson);
  } catch {
    return null;
  }
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return null;
  const given = args as Record<string, unknown>;
  const own = rule?.target;
  if (own) {
    const values = Object.hasOwn(given, own.field) ? targetsOf(given[own.field], own.kind) : null;
    return values?.map(value => ({ field: own.field, value })) ?? null;
  }
  const found: { field: string; value: string }[] = [];
  for (const [field, kind] of Object.entries(mcpTargetFields)) {
    if (!Object.hasOwn(given, field)) continue;
    const values = targetsOf(given[field], kind);
    if (!values) return null;
    found.push(...values.map(value => ({ field, value })));
  }
  return found.length > 0 ? found : null;
}

/** Only a tool the table puts at A0 or A1, and does not say cannot be marked, can be marked "read only, no approval". */
export const mcpCanMark = (index: McpRiskIndex, call: { server_key: string; tool: string }) => {
  const rule = index.get(call.server_key + '\n' + call.tool);
  return rule !== undefined && rowMarkable(rule);
};

