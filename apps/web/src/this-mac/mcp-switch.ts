// Turning an own MCP server on and off from this page. On: the App asks the person, the server keeps it, the App signs
// it, the server agrees, and only then the App writes it as on. Off: off on this Mac at once, then the server is told.
import { agentApiPaths, mcpChangeRecord, mcpChangeResult, mcpServerOffResult } from '@brain-ripple/contracts/a2a';
import { meView } from '@brain-ripple/contracts/auth';
import type { DesktopOutput } from '@brain-ripple/contracts/desktop';

import { ApiFailure, request } from '../api.ts';
import { DesktopFailure, type DesktopApi } from './desktop-api.ts';

type Extensions = DesktopOutput<'extensions_list'>;
type Change = DesktopOutput<'mcp_change_ask'>;
export interface SignedInAs { tenant_id: string; user_id: string }
export interface McpServerApi {
  /** Who this page is signed in as now. Another window may have signed in as someone else since. */
  me(): Promise<SignedInAs>;
  change(content: Change): Promise<{ id: string; issued_at: string }>;
  confirm(id: string, proof: string): Promise<void>;
  off(serverKey: string): Promise<void>;
}

export const notReceivedText = '伺服器還沒有收到，現在不能用。';
export const noServerText = '連不上伺服器，沒有更改。';
export const offNotSentText = '伺服器還沒有收到上次的關掉，現在不能打開。';

/** The person accepted it in the App and it did not get all the way: it is not on, and can be sent again. */
export class McpNotOn extends Error {}

const messages = { 429: '操作太頻繁，請稍等幾秒。' } as const;

export const serverMcp: McpServerApi = {
  async me() {
    const { tenant_id, user_id } = meView.parse(await request(agentApiPaths.me));
    return { tenant_id, user_id };
  },
  async change(content) {
    const { id, issued_at } = mcpChangeRecord.parse(await request(agentApiPaths.mcpChanges, content, 'POST', messages, [400]));
    return { id, issued_at };
  },
  async confirm(id, proof) {
    mcpChangeResult.parse(await request(agentApiPaths.mcpChangeConfirm(encodeURIComponent(id)), { desktop_proof: proof }, 'POST', messages, [400, 409]));
  },
  async off(serverKey) {
    mcpServerOffResult.parse(await request(agentApiPaths.mcpServerOff(serverKey), undefined, 'POST'));
  },
};

/** One at a time in this page, in the order asked: an off still on its way must not reach the server after a later on. */
let last: Promise<unknown> = Promise.resolve();
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const mine = last.then(work, work);
  last = mine.catch(() => undefined);
  return mine;
}

const signedInAs = (server: McpServerApi) => server.me().catch((problem: unknown) => {
  throw problem instanceof ApiFailure ? problem : new Error(noServerText);
});

async function tellOffs(desktop: DesktopApi, server: McpServerApi, me: SignedInAs): Promise<Extensions> {
  let found = await desktop.call('extensions_list', {});
  const waiting = found.offs_waiting ?? [];
  for (const { server_key, tenant_id, user_id } of waiting) {
    // Never with another account's sign-in: it would say yes and turn off nothing of this person's.
    if (tenant_id !== me.tenant_id || user_id !== me.user_id) continue;
    await server.off(server_key).catch(() => { throw new Error(offNotSentText); });
    found = await desktop.call('mcp_off_sent', { server_key });
  }
  return found;
}

/** Tells the server of every server turned off here that it has not been told of. */
export const sendOffs = (desktop: DesktopApi, server: McpServerApi) => inTurn(async () => {
  const left = await tellOffs(desktop, server, await signedInAs(server));
  // The App only lists those of the person it is paired as: one still there is not this sign-in's to send.
  if (left.offs_waiting && left.offs_waiting.length > 0) throw new DesktopFailure('other_account');
  return left;
});

/** Turns a server on, or accepts its changed tools. The offs go first: sent later, one could turn this off again. */
export const turnOnMcp = (desktop: DesktopApi, server: McpServerApi, id: string) => inTurn(async () => {
  const me = await signedInAs(server);
  await tellOffs(desktop, server, me);
  const content = await desktop.call('mcp_change_ask', { id, ...me });
  try {
    const change = await server.change(content);
    const { proof } = await desktop.call('mcp_change_sign', { id, change_id: change.id, issued_at: change.issued_at, ...me });
    await server.confirm(change.id, proof);
    return await desktop.call('mcp_change_done', { id });
  } catch (problem) {
    // The server's or the App's own reason when there is one. No answer, or a broken one, is not a yes.
    const said = problem instanceof DesktopFailure || (problem instanceof ApiFailure && problem.status < 500);
    throw new McpNotOn(said ? problem.message : notReceivedText);
  }
});

/** FAKE DATA: the person of the FAKE desktop, and a server that agrees to everything. */
export const mockMe: SignedInAs = { tenant_id: 'tnt_demo', user_id: 'usr_mock_alice' };
export function createMockMcp(now: () => Date = () => new Date()): McpServerApi {
  let counter = 0;
  return {
    me: () => Promise.resolve(mockMe),
    change: () => Promise.resolve({ id: `mcc_mock${String(++counter)}`, issued_at: now().toISOString() }),
    confirm: () => Promise.resolve(),
    off: () => Promise.resolve(),
  };
}

export function currentMcp(): McpServerApi {
  return import.meta.env.VITE_CHAT_MOCK === '1' ? createMockMcp() : serverMcp;
}

