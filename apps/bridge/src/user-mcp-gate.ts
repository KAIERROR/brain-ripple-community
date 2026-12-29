import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { mcpCodeText } from '@brain-ripple/contracts/desktop';
import { mcpAction, mcpArgsHash, type McpTool } from '@brain-ripple/contracts/mcp-identity';
import { cutText } from '@brain-ripple/contracts/text';
import type { ActionCard } from '@brain-ripple/bridge-mock/transport';
import { approvalDetailMax } from './engine.ts';
import type { LaunchGuard } from './launch-guard.ts';
import type { ToolDecision } from './step-states.ts';
import { notBackText, type Takeover } from './takeover.ts';
import { openUserMcps, type UserMcpRun } from './user-mcp-connect.ts';
import { userMcpEntries, type UserMcpKeyStore, type UserMcpKeysReason, type UserMcpSetting } from './user-mcp-keys.ts';
import { findUserMcpTool, userMcpTakenOverText, type NotStarted, type UserMcpReason } from './user-mcp.ts';

export interface NamedMcpSetting extends Omit<UserMcpSetting, 'address'> {
  name: string;
  address: { transport: 'stdio'; argv: readonly string[] } | { transport: 'http'; url: string };
  accepted_id?: string | undefined;
}
export interface UserMcpSetup {
  /**
   * Read when a run starts: the servers that are on now, and the names of those that were until their settings changed, or
   * until the App began to show their tools (`reopen`). `blocked`: on, but not started, because the command has code in it.
   */
  settings: () => Promise<{
    on: readonly NamedMcpSetting[]; changed: readonly string[]; reopen?: readonly string[] | undefined; blocked?: readonly string[] | undefined;
  }>;
  /** Asked again at every call: is it still on, by the same decision as when the run started? */
  isOn: (id: string) => Promise<boolean>;
  /** How the run found a server, for the person's settings page. */
  seen?: ((id: string, status: 'ok' | 'error' | 'tools_changed', tools: readonly McpTool[]) => void) | undefined;
  store: UserMcpKeyStore;
  guard: LaunchGuard;
  /** Where every server on this Mac runs: one folder of the Bridge's own, never a task's. */
  cwd: string;
}

/** A person's turn at this Mac: every server here may see or move the same screen. */
export interface UserMcpTakeover {
  state: Pick<Takeover, 'waiting' | 'round' | 'signal'>;
  /** Waits for its end, with the run's clock stopped. False: the person still has it. */
  over: () => Promise<boolean>;
}

/** The servers of one run. */
export interface UserMcps extends UserMcpRun {
  /** By server_key: the name the user gave. */
  names: ReadonlyMap<string, string>;
  /** By server_key: the person's decision that turned it on. */
  acceptedIds: ReadonlyMap<string, string>;
  /** By server_key: still on, by the same decision. */
  isOn: (server_key: string) => Promise<boolean>;
  /** What the asker is told: a server that is not used in this run, or tools that are not. */
  notices: string[];
  takeover?: UserMcpTakeover | undefined;
}

type WhyNot = UserMcpReason | UserMcpKeysReason | 'same_name' | 'reopen';
const whyNot: Record<Exclude<WhyNot, NotStarted>, string> = {
  same_name: '有兩台用同一個名字，分不出是哪一台',
  not_found: '找不到它的程式', not_allowed: '它不接受這組金鑰，或要先登入', timeout: '等太久沒有回應', list_too_big: '它的工具太多',
  failed: '連不上', keys_unreadable: '讀不到它的金鑰', keys_missing: '沒有它的金鑰', changed: '它的設定改過，要重新打開一次',
  same_server: '同一台伺服器開了兩份', reopen: 'App 更新了，要你看過它的工具再打開一次', code_in_command: mcpCodeText.run,
};

/** What the asker is told of one server. `name` is in its quotation marks. */
function notUsed(name: string, reason: WhyNot) {
  if (reason === 'agent_can_change') return 'MCP' + name + '這次沒有啟動：它用到 Agent 可以改的資料夾。到這台 Mac 的設定看原因。';
  if (reason === 'cannot_check') return 'MCP' + name + '這次沒有啟動。到這台 Mac 的設定看原因。';
  return 'MCP ' + name + '這次沒有用到：' + whyNot[reason];
}

/** Opens the user's servers for a run. One that cannot be used never stops the run or the others. */
export async function openRunMcps(setup: UserMcpSetup, signal: AbortSignal, takeover?: UserMcpTakeover): Promise<UserMcps> {
  let settings: readonly NamedMcpSetting[] = [];
  let changed: readonly string[] = [];
  let reopen: readonly string[] | undefined;
  let blocked: readonly string[] | undefined;
  let unread = false;
  // The problem itself may quote the file: dropped.
  try { ({ on: settings, changed, reopen, blocked } = await setup.settings()); } catch { unread = true; }
  const names = new Map(settings.map(setting => [setting.accepted.server_key, cutText(setting.name, 100)]));
  const plain = ({ name }: NamedMcpSetting) => name.trim().normalize('NFC');
  const alike = settings.filter(one => settings.some(other => other.id !== one.id && plain(other) === plain(one)));
  const { entries, failed } = await userMcpEntries(settings.filter(setting => !alike.includes(setting)).map(({ id, accepted, has_keys, address }) =>
    ({ id, accepted, has_keys, address: address.transport === 'http' ? address : { ...address, cwd: setup.cwd } })), setup.store, setup.guard);
  const run = await openUserMcps(entries, setup.guard, signal);
  const left: { server_key: string; reason: WhyNot }[] = [
    ...alike.map(({ accepted }) => ({ server_key: accepted.server_key, reason: 'same_name' as const })), ...failed, ...run.failed];
  const idOf = (key: string) => settings.find(({ accepted }) => accepted.server_key === key)?.id ?? '';
  const isChanged = (server: UserMcpRun['servers'][number]) => server.changes.added.length + server.changes.changed.length > 0;
  // Not one that was not started: whether it may start, the settings page looks for itself, and that can change at any time.
  for (const { server_key, reason } of [...failed, ...run.failed]) {
    if (reason !== 'agent_can_change' && reason !== 'cannot_check') setup.seen?.(idOf(server_key), 'error', []);
  }
  for (const server of run.servers) setup.seen?.(idOf(server.accepted.server_key), isChanged(server) ? 'tools_changed' : 'ok', server.current);
  const nameOf = (key: string) => '「' + (names.get(key) ?? key.slice(0, 8)) + '」';
  const acceptedIds = new Map(settings.flatMap(({ accepted, accepted_id }) => (accepted_id ? [[accepted.server_key, accepted_id] as const] : [])));
  return { ...run, names, acceptedIds, takeover, isOn: key => setup.isOn(idOf(key)), notices: [
    ...(unread ? ['讀不到你的 MCP 設定，這次沒有用到任何一台'] : []),
    ...changed.map(name => 'MCP 「' + cutText(name, 100) + '」這次沒有用到：' + whyNot.changed),
    ...(reopen ?? []).map(name => 'MCP 「' + cutText(name, 100) + '」這次沒有用到：' + whyNot.reopen),
    ...(blocked ?? []).map(name => 'MCP 「' + cutText(name, 100) + '」這次沒有用到：' + whyNot.code_in_command),
    ...left.map(({ server_key, reason }) => notUsed(nameOf(server_key), reason)),
    ...run.servers.filter(isChanged)
      .map(server => 'MCP ' + nameOf(server.accepted.server_key) + '的工具變了：新的和改過的要你確認後才會用'),
  ] };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const secretName = /(?:token|secret|password|passwd|passphrase|pwd|credentials?|authorization|cookie|(?:api|access|private|secret)[_-]?key)$/i;

/**
 * What the card leaves out: how many values, and how many characters they had. Counted here, never read from the arguments.
 * `host`: a part left out may hold the real host of an address, so no card may be made of it.
 */
interface Hidden { values: number; characters: number; host?: true }
const hide = (hidden: Hidden, value: string) => {
  hidden.values += 1;
  hidden.characters += Array.from(value).length;
  return '[secret]';
};

/** All a sign-in in an address may be made of. A browser ends the host at a backslash, so what stands before one is no sign-in. */
const plainSignIn = /^[\w.~%+=:-]*$/;

/** A web address with the values of its query and its sign-in taken out; any other text as it is. */
function shownText(text: string, hidden: Hidden) {
  return text.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, address => {
    const [, start = '', rest = ''] = /^(https?:\/\/)([\s\S]*)$/i.exec(address) ?? [];
    const path = /[/?#]/.exec(rest)?.index ?? rest.length;
    const host = rest.slice(0, path).replace(/^(.*)@/, (_all, signIn: string) => {
      if (!plainSignIn.test(signIn)) hidden.host = true;
      return hide(hidden, signIn) + '@';
    });
    return start + host + rest.slice(path).replace(/([?&#])([^=&#]*)(=?)([^&#]*)/g,
      (all, sign: string, name: string, equals: string, value: string) =>
        (equals ? sign + name + '=' + hide(hidden, value) : sign === '#' || !name ? all : sign + hide(hidden, name)));
  });
}

/**
 * The arguments for the card: everything that is sent is named; keys and the query of an address are not shown.
 * Under a name that looks like a key, an object or a list keeps its names and only its innermost values are left out.
 */
function shown(value: unknown, hidden: Hidden, name = '', secret = false): unknown {
  const inSecret = secret || secretName.test(name);
  if (inSecret && (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint')) return hide(hidden, String(value));
  if (typeof value === 'string') return shownText(value, hidden);
  if (Array.isArray(value)) return value.map(item => shown(item, hidden, '', inSecret));
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shown(item, hidden, key, inSecret)]));
  return value;
}

/** The card's own line on what it leaves out, in its fixed place before the arguments. */
export const hiddenLine = ({ values, characters }: Hidden) => '有 ' + String(values) + ' 個值沒顯示，共 ' + String(characters) + ' 字';

export const userMcpRefusedText = 'The approver rejected this call.';
export const userMcpUnknownText = 'This is not a tool the user accepted for this task, so it was not called. Tell the user; do not try another way.';
export const userMcpTurnedOffText = 'The user turned this MCP server off or changed it, so the call was not made. Tell the user; do not try another way.';
export const userMcpTooLongText = 'This call is too long to show on an approval card, so it was not made. Send less at once.';
/** The server made no card of it: too long as the card writes it, or a part of it may not be hidden from the person. */
export const userMcpNotShownText = 'This call cannot be shown in full on an approval card, so it was not made. Send less at once, and put no key,'
  + ' private key or account password in it, also not split up.';

/** The one question before a call: which tool it is comes from the run's own table, never from the name's parts. */
export async function decideUserMcp(mcps: UserMcps | undefined, local: boolean | undefined, toolName: string, toolInput: unknown,
  requestAction: (event: Extract<BridgeEvent, { type: 'action_request' }>, takenOver?: () => void, tooLong?: () => void,
    card?: ActionCard) => Promise<boolean>,
  onReject: () => void): Promise<ToolDecision> {
  const found = local === true && mcps ? findUserMcpTool(mcps.servers, toolName) : undefined;
  if (!found || !mcps) return { allow: false, reason: userMcpUnknownText, code: 'not_allowed' };
  const { server_key, tool, schema_hash } = found;
  // As for Computer Use: a call that came, waited or was allowed while a person took over waits for the end, then is refused.
  const { takeover } = mcps;
  const round = takeover?.state.round;
  const taken = () => takeover !== undefined && (takeover.state.waiting || takeover.state.round !== round);
  const refusedAfter = async (): Promise<ToolDecision> =>
    ({ allow: false, reason: await takeover?.over() === false ? notBackText : userMcpTakenOverText, code: 'taken_over' });
  if (taken()) return await refusedAfter();
  const accepted_id = mcps.acceptedIds.get(server_key);
  // The person can turn it off while a run goes on: checked before the card, and again after it may have waited.
  const off = async () => !await mcps.isOn(server_key).catch(() => false);
  if (await off()) return { allow: false, reason: userMcpTurnedOffText, code: 'not_allowed' };
  let detail: string;
  let args_json: string;
  let args_sha256: string;
  try {
    args_sha256 = await mcpArgsHash(toolInput ?? {});
    // The limit counts what is sent, also what the card leaves out: a long key is not a short card.
    if (JSON.stringify(toolInput ?? {}).length > approvalDetailMax) return { allow: false, reason: userMcpTooLongText, code: 'too_long' };
    const hidden: Hidden = { values: 0, characters: 0 };
    const args = shown(toolInput ?? {}, hidden);
    if (hidden.host) return { allow: false, reason: userMcpNotShownText, code: 'too_long' };
    args_json = JSON.stringify(args);
    detail = JSON.stringify({ server: mcps.names.get(server_key) ?? server_key.slice(0, 8), tool, hidden: hiddenLine(hidden), args });
  } catch {
    return { allow: false, reason: userMcpTooLongText, code: 'too_long' }; // nested too deep to hash
  }
  if (detail.length > approvalDetailMax) return { allow: false, reason: userMcpTooLongText, code: 'too_long' };
  const held = { takenOver: false, tooLong: false, rejected: false };
  const ok = await requestAction({ type: 'action_request', level: 'A3', action: mcpAction(found), detail,
    mcp: { server_key, tool, schema_hash, args_sha256, args_json, ...(accepted_id && { accepted_id }) } },
    () => { held.takenOver = true; }, () => { held.tooLong = true; }, { rejected: () => { held.rejected = true; } });
  const turnedOff = ok && await off();
  if (taken()) return await refusedAfter();
  if (ok) return turnedOff ? { allow: false, reason: userMcpTurnedOffText, code: 'not_allowed' } : { allow: true, reason: '' };
  if (held.takenOver) return { allow: false, reason: userMcpTakenOverText, code: 'taken_over' };
  // No person said no: not onReject, which would end the work as refused by them.
  if (held.tooLong) return { allow: false, reason: userMcpNotShownText, code: 'too_long' };
  onReject();
  return { allow: false, reason: userMcpRefusedText, code: held.rejected ? 'rejected' : 'not_allowed' };
}
