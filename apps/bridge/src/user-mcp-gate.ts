import { maskSecrets } from '@brain-ripple/audit/secret-mask';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { mcpCodeText } from '@brain-ripple/contracts/desktop';
import { mcpAction, mcpArgsHash, type McpTool } from '@brain-ripple/contracts/mcp-identity';
import { cutText } from '@brain-ripple/contracts/text';
import type { ActionCard } from '@brain-ripple/bridge-mock/transport';
import { approvalDetailMax } from './engine.ts';
import type { ServerName } from './folder-notes.ts';
import type { LaunchGuard } from './launch-guard.ts';
import type { ToolDecision } from './step-states.ts';
import { notBackText, type Takeover } from './takeover.ts';
import { openUserMcps, type UserMcpRun } from './user-mcp-connect.ts';
import { userMcpEntries, type UserMcpKeyStore, type UserMcpKeysReason, type UserMcpSetting } from './user-mcp-keys.ts';
import { findUserMcpTool, userMcpTakenOverText, type NotStarted, type UserMcpReason } from './user-mcp.ts';

export interface NamedMcpSetting extends Omit<UserMcpSetting, 'address'> {
  name: string;
  address: { transport: 'stdio'; argv: readonly string[]; from?: ServerName | undefined } | { transport: 'http'; url: string };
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
  if (reason === 'agent_could_change') return 'MCP' + name + '這次沒有啟動：和 Agent 以前可以改的東西有關。到這台 Mac 的設定看原因和處理方法。';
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
    if (reason !== 'agent_can_change' && reason !== 'agent_could_change' && reason !== 'cannot_check') setup.seen?.(idOf(server_key), 'error', []);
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

/**
 * Where an address with a single quote in it ends. In its host part, a quote belongs to it only when an "@" follows before the next
 * space, double quote, `<`, `>`, `/`, `?` or `#`. Even then it ends the address when one of `,;:)]}+` comes next, or another
 * address before the next quote or one of those characters. After the host part, the first quote ends an address that has a quote
 * right before it. In any other address quotes belong to it when an ASCII letter or digit, `_` or `%` comes next, and no
 * other address before the next `&`, `?` or `#`.
 */
const webAddress = /(?<=')https?:\/\/(?=[^\s"'<>])(?:[^\s"'<>/?#]|'(?=[^\s"<>/?#]*@)(?![,;:)\]}+]|[^\s"'<>/?#]*https?:\/\/))*(?:[/?#][^\s"'<>]*)?|\bhttps?:\/\/(?=[^\s"'<>])(?:[^\s"'<>/?#]|'(?=[^\s"<>/?#]*@)(?![,;:)\]}+]|[^\s"'<>/?#]*https?:\/\/))*(?:[/?#](?:[^\s"'<>]|'+(?=[\w%])(?![^\s"'<>&?#]*https?:\/\/))*)?/gi;
const webAddressStart = /\bhttps?:\/\//i;
const urlOnlySecretName = /^(?:sig|signature|x-amz-signature|x-goog-signature|key|code|auth|session|sid|jwt|otp|ticket|assertion|session_id|sessionid|phpsessid|jsessionid|auth_key|subscription-key|oauth_signature|code_verifier|passcode|client_assertion|device_code|oauth_verifier|samlresponse)$/i;
const encodedByte = /%[\da-f]{2}/i;
/**
 * Words that name a sign-in value when a URL field name ends in them, numbered or not. They start the name, follow a separator, or start
 * with a capital letter after a small one. A numbered password, secret, token or key may follow any letter. Tool fields do not use this.
 */
const urlSecretWord = /(?:^|[^a-z\d])(?:(?:user|smtp|db)?pass|pw|pin|t?otp|[mt2]fa|jwt|sig|signature|hmac|bearer|[cx]srf|sid|sess(?:ion)?[^a-z\d]?id|saml[^a-z\d]?response|(?:verification|verify|authorization|auth|otp|[mt2]fa|sms|login|security|recovery|backup|access|invite|pairing|pin|pass)[^a-z\d]?code|(?:app|application|consumer|auth|session|signing|encryption|master|account|client|service|shared|license|pass|user|storage|hash|nonce)[^a-z\d]?key|(?:password|passwd|pwd|pass)[^a-z\d]?confirm(?:ation)?|secret[^a-z\d]?id|(?:password|token)[^a-z\d]?(?:hash|value)|hash[^a-z\d]?iv|check[^a-z\d]?(?:mac[^a-z\d]?)?value|trade[^a-z\d]?(?:sha|info)|pat|otc)[^a-z\d]?\d*$|(?:password|passwd|pwd|secret|token|key)[^a-z\d]?\d+$/i;
const maxNestedAddresses = 3;
const maxUrlDecodes = 3;

interface TextRange { from: number; to: number }

function decodeUrlPart(raw: string) {
  try { return decodeURIComponent(raw); } catch { return undefined; }
}

function isUrlSecretName(name: string) {
  return name.split(/\[|\]|\?/).some(part => {
    const field = part.trim();
    const words = field.replace(/([a-z\d])([A-Z])/g, '$1_$2');
    return secretName.test(field) || urlOnlySecretName.test(field) || urlSecretWord.test(words);
  });
}

function urlLayersMatch(text: string, matches: (layer: string) => boolean, uncertain: boolean) {
  for (let decodedCount = 0; ; decodedCount += 1) {
    if (matches(text)) return true;
    if (!encodedByte.test(text)) return false;
    if (decodedCount === maxUrlDecodes) return uncertain;
    const decoded = decodeUrlPart(text);
    if (decoded === undefined) return uncertain;
    text = decoded;
  }
}

function urlSignIns(text: string) {
  return Array.from(text.matchAll(/\/\/([^/?#\s]*@)[^/?#\s]*/g), match => (match[1] ?? '').slice(0, -1));
}

function hasCredentialShape(value: string) {
  return maskSecrets(value).value !== value;
}

/** A name, a ":" and an "@" after it, as in a proxy setting without "//". An address such as "mailto:user@one.test" is none. */
const plainAddressSignIn = /(?<=^|[\s"'=,;|])(?:(?:mailto|acct|sips?|xmpp):|(?!(?:mailto|acct|sips?|xmpp):[^\s:@]*@))[^\s?#&=:]+:(?!\/\/)(?:[^\s?#&@]|[?#&](?![^\s?#&=@]*=))+@/i;

function urlFieldDelimiter(layer: string, from: number) {
  const boundary = /[\p{L}\p{N}=:]/uy;
  const selector = /\[[^[\]=:/?&#;]*\]/y;
  let end = from;
  while (end < layer.length) {
    boundary.lastIndex = end;
    if (boundary.test(layer)) break;
    selector.lastIndex = end;
    end = selector.test(layer) ? selector.lastIndex : end + 1;
  }
  return end;
}

function hasUrlFieldValue(text: string) {
  let value = text.replace(/^[\s+]*/, '');
  const quote = value.charAt(0);
  if (quote === '"' || quote === "'") {
    if (value.charAt(1) !== quote) return true;
    value = value.slice(2).replace(/^[\s+]*/, '');
  }
  if (!value || /^\}[}\]\s+]*$/.test(value)) return false;
  if (/^&[\p{L}\p{N}_.%[\]-]+[\s+]*=/u.test(value)) return false;
  return !/^,[\s+]*"(?:[^"\\]|\\.)+"[\s+]*:/.test(value);
}

function hasSensitiveUrlLayer(layer: string) {
  if (urlSignIns(layer.replaceAll('\\', '/')).some(Boolean) || hasCredentialShape(layer) || plainAddressSignIn.test(layer)) return true;
  for (const { index } of layer.matchAll(/[=:]/g)) {
    let end = index;
    while (end > 0 && /[\s"'\])}\\]/.test(layer.charAt(end - 1))) end -= 1;
    let start = end;
    while (start > 0 && /[a-z0-9_.-]/i.test(layer.charAt(start - 1))) start -= 1;
    const name = layer.slice(start, end);
    if (!isUrlSecretName(name) && !name.split('.').some(isUrlSecretName)) continue;
    const value = layer.slice(index + 1).replace(/^[\s"'\\([{]*/, '');
    if (value && !/^[&;,\])}]/.test(value)) return true;
  }
  for (const field of layer.matchAll(/(?<=^|[=?&#;/\s"'<>])([^=?&#;/\s"'<>]+)=/g)) {
    if (!isUrlSecretName(field[1] ?? '')) continue;
    const value = layer.slice(field.index + field[0].length).split(/[?&#;]/, 1)[0];
    if (value?.trim()) return true;
  }
  for (const field of layer.matchAll(/[\p{L}\p{N}_.-]+/gu)) {
    const name = field[0].replace(/[_.-]+$/, '');
    const suffix = /[a-z0-9_.-]+$/i.exec(name)?.[0] ?? '';
    if (!isUrlSecretName(name) && !name.split('.').some(isUrlSecretName) && !isUrlSecretName(suffix)) continue;
    const offset = urlFieldDelimiter(layer, field.index + field[0].length);
    const delimiter = layer.charAt(offset);
    if ((delimiter === '=' || delimiter === ':') && hasUrlFieldValue(layer.slice(offset + 1))) return true;
  }
  return false;
}

function hasSensitiveUrlRemainder(text: string) {
  return urlLayersMatch(text, hasSensitiveUrlLayer, true);
}

function applyMasks(text: string, ranges: readonly TextRange[], replace: (value: string) => string) {
  let shown = '';
  let from = 0;
  for (const range of ranges) {
    shown += text.slice(from, range.from) + replace(text.slice(range.from, range.to));
    from = range.to;
  }
  return shown + text.slice(from);
}

/** Map decoded URL ranges back to the original spelling, including UTF-8 escapes. */
function rawRanges(raw: string, decoded: string, ranges: readonly TextRange[]) {
  const offsets = [0];
  let offset = 0;
  let index = 0;
  for (const char of decoded) {
    offset += raw[offset] === '%' ? Math.max(3, encodeURIComponent(char).length) : char.length;
    index += char.length;
    offsets[index] = offset;
  }
  return ranges.map(({ from, to }) => ({ from: offsets[from] ?? 0, to: offsets[to] ?? raw.length }));
}

function urlValueMasks(raw: string, label: string, hidden: Hidden, depth: number, conceal: boolean): TextRange[] {
  const whole = [{ from: 0, to: raw.length }];
  if (urlLayersMatch(raw, layer => urlSignIns(layer).some(signIn => !plainSignIn.test(signIn)), false)) hidden.host = true;
  const decoded = decodeUrlPart(raw);
  // Literal nested URLs keep their own delimiters and encoding. Encoded URLs are read after decoding the value.
  const view = webAddressStart.test(raw) ? raw : decoded ?? raw;
  const addresses = [...view.matchAll(webAddress)];
  if (addresses.length > 0 && depth >= maxNestedAddresses) return whole;
  const nested = addressMasks(addresses, hidden, depth + 1);
  if (conceal || decoded === undefined) return whole;
  const remaining = applyMasks(view, nested, () => '[secret]');
  const decodedRemaining = view === raw && decoded !== raw ? decodeUrlPart(remaining) : remaining;
  if (decodedRemaining === undefined || (addresses.length === 0 && encodedByte.test(decodedRemaining))) return whole;
  const formPart = view === raw ? remaining : addresses.length === 0 ? raw : '';
  const formText = formPart.includes('+') ? decodeUrlPart(formPart.replaceAll('+', ' ')) : decodedRemaining;
  if (formText === undefined) return whole;
  const recognized = hasCredentialShape(decodedRemaining) || (formText !== decodedRemaining && hasCredentialShape(formText));
  if (recognized) return whole;
  const masks = view === raw || nested.length === 0 ? nested : rawRanges(raw, view, nested);
  if (hasSensitiveUrlRemainder(label + applyMasks(raw, masks, () => ''))) return whole;
  return masks;
}

/** Is this host part cut off inside a sign-in: after its last "@", a ":" with something other than a port behind it. */
function isOpenSignIn(host: string) {
  return /:(?!\d{1,5}$)/.test(host.slice(host.lastIndexOf('@') + 1).replace(/^\[[\da-f:.]*\]/i, ''));
}

/**
 * Where a sign-in ends that a value of a nested address stops inside, or that is cut inside the value: how far into the text after
 * the value, 0 when it ends in the value or no "@" is found. Undefined when there is none. A host with only a port is complete,
 * unless an "@" follows before the next separator, or in a query without a name.
 */
function openSignInEnd(value: string, after: string) {
  let end: number | undefined;
  urlLayersMatch(value, layer => {
    const text = layer.replaceAll('\\', '/');
    if (/(?<=^|[\s"'=,;|?])(?:(?:mailto|acct|sips?|xmpp):)?[^\s?#&=:]+:(?!\/\/)[^\s@]*$/i.test(text)) end = /^(?:[&#][^=\s]*?|'[^\s'"/?#]*?)(?:@|%40)/i.exec(after)?.[0].length;
    if (end !== undefined) return true;
    for (const { 0: found, 1: host = '', index } of text.matchAll(/\/{2,}([^/?#]*)/g)) {
      const left = text.slice(index + found.length);
      if (isOpenSignIn(host)) end = left.includes('@') ? 0 : /^.*?(?:@|%40)/is.exec(after)?.[0].length ?? 0;
      else if (/^\/?[?#&][^=\s]*@/.test(left)) end = 0;
      else if (/^\/?(?:[?#&][^=\s]*)?$/.test(left)) {
        const rest = left === '/' ? /^[&#][^=\s]*?(?:@|%40)/i : /^(?:[&#][^=\s]*?|[^&#][^/?#]*?)(?:@|%40)/i;
        end = rest.exec(after)?.[0].length;
      }
      if (end !== undefined) return true;
    }
    return false;
  }, false);
  return end;
}

/**
 * What may follow a quote that ends an address. `&` may not: it can start another parameter or another command.
 * The second list is only for an address in the text itself, the third only when a quote stands right before that address too.
 */
const quoteEnd = /^'(?:$|[\s,;|)\]}])/;
const markupQuoteEnd = /^'(?:["<>]|\/>)/;
const wrappingQuoteEnd = /^'(?:[，。、；：！？）」』】》〉]|[.:!?`](?:\s|$))/;
/** A quote that is no apostrophe: a letter or digit is missing on one side. */
const noApostrophe = /(?<![\p{L}\p{N}])'|'(?![\p{L}\p{N}])/u;
/** A text that is one address from start to end. With another address or `'&` in it, a quote could still end the first one. */
const wholeAddress = /^https?:\/\/(?!\S*https?:\/\/|\S*'&)[^\s"'<>/?#]+[/?#][^\s"<>]*$/i;
/**
 * Does a quote stand in this address after its host, or right behind it without a clear end? Later actions must stay outside the address.
 * An apostrophe in the text itself is clear when the address has no parameter, `#` or `@` that could be masked.
 */
function hasUnclearQuote({ 0: address, index, input }: RegExpExecArray, depth: number) {
  const afterHost = address.slice(address.indexOf('://') + 3).replace(/^[^/?#]*/, '');
  if (afterHost.includes("'") && (depth > 0 || /[?&#@]/.test(address) || noApostrophe.test(afterHost))) return true;
  const behind = input.slice(index + address.length);
  const wrapped = input.charAt(index - 1) === "'";
  if (!behind.startsWith("'") || quoteEnd.test(behind)) return false;
  if (depth > 0) return true;
  return !markupQuoteEnd.test(behind) && !(wrapped && wrappingQuoteEnd.test(behind));
}

/**
 * The parts to mask in the addresses of a text. An unclear quote belongs to the address when the text is one address as a whole.
 * A quote in a masked part would not be seen, so no card may be made then.
 */
function addressMasks(found: readonly RegExpExecArray[], hidden: Hidden, depth: number): TextRange[] {
  const ranges: TextRange[] = [];
  const text = found[0]?.input ?? '';
  const unclear = found.some(match => hasUnclearQuote(match, depth));
  const whole = unclear && wholeAddress.test(text);
  if (unclear && !whole) hidden.host = true;
  const addresses = whole ? [{ 0: text, index: 0, input: text }] : found;
  for (const match of addresses) {
    const address = match[0];
    const start = address.indexOf('://') + 3;
    const rest = address.slice(start);
    const path = /[/?#]/.exec(rest)?.index ?? rest.length;
    const authority = rest.slice(0, path);
    const signInEnd = authority.lastIndexOf('@');
    const pathFrom = match.index + start + path;
    let signInTo = isOpenSignIn(authority) ? pathFrom + (/^.*?(?:@|%40)/is.exec(match.input.slice(pathFrom))?.[0].length ?? 0) : 0;
    if (signInEnd >= 0) {
      const signIn = authority.slice(0, signInEnd);
      if (!plainSignIn.test(signIn)) hidden.host = true;
      if (depth > 0 && urlLayersMatch(signIn, layer => !plainSignIn.test(layer)
        || (layer.includes('%') && decodeUrlPart(layer) === undefined), true)) hidden.host = true;
      ranges.push({ from: match.index + start, to: match.index + start + signInEnd });
    }
    if (depth > 0) {
      const host = decodeUrlPart(authority.slice(signInEnd + 1));
      if (host === undefined || maskSecrets(host).value !== host) hidden.host = true;
    }
    for (const section of rest.slice(path).matchAll(/[?&#]([^&#]*)/g)) {
      const raw = section[1] ?? '';
      if (!raw) continue;
      const from = match.index + start + path + section.index + 1;
      const to = from + raw.length;
      const equals = webAddressStart.test(raw.split('=', 1)[0] ?? '') ? -1 : raw.indexOf('=');
      const valueStart = equals + 1;
      const value = raw.slice(valueStart);
      const label = equals < 0 ? raw : raw.slice(0, equals);
      const name = decodeUrlPart(label.replaceAll('+', ' '));
      const opaqueName = equals >= 0 && (name === undefined || encodedByte.test(name)
        || maskSecrets(name).value !== name || hasSensitiveUrlRemainder(label));
      const signInRest = from < signInTo;
      const namelessSignIn = equals < 0 && !section[0].startsWith('#')
        && urlLayersMatch(raw, layer => layer.includes('@') && !webAddressStart.test(layer), false);
      const openEnd = openSignInEnd(value, match.input.slice(to));
      if (openEnd !== undefined) signInTo = Math.max(signInTo, to + openEnd);
      const masks = urlValueMasks(value, equals < 0 ? '' : label + '=', hidden, depth,
        opaqueName || signInRest || namelessSignIn || openEnd !== undefined || isUrlSecretName(name?.split('=', 1)[0] ?? ''));
      if (opaqueName || signInRest) ranges.push({ from, to });
      else for (const range of masks) ranges.push({ from: from + valueStart + range.from, to: from + valueStart + range.to });
    }
  }
  if (whole && ranges.some(({ from, to }) => text.slice(from, to).includes("'"))) hidden.host = true;
  return ranges;
}

/** Keep ordinary URL text as written and count the parts masked on the card. */
function shownText(text: string, hidden: Hidden) {
  return applyMasks(text, addressMasks([...text.matchAll(webAddress)], hidden, 0), value => hide(hidden, value));
}

/**
 * The card shows ordinary arguments and masks credential values.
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
  + ' private key or account password in it, also not split up. Write a single quote inside a web address as %27, and put a space after'
  + ' a quote that closes one.';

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

