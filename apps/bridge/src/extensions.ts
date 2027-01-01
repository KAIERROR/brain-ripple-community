import { createHash } from 'node:crypto';
import { mkdir, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { appExtensionToggle, appMcpCommands, desktopCommands, maxMcpTools, mcpPrepared } from '@brain-ripple/contracts/desktop';
import type { DesktopOutput, McpNotStarted } from '@brain-ripple/contracts/desktop';
import { canonicalJson, mcpChangeFingerprint, type McpTool } from '@brain-ripple/contracts/mcp-identity';
import type { SkillContent } from '@brain-ripple/contracts/skill-check';
import { cutText } from '@brain-ripple/contracts/text';
import { z } from 'zod';

import type { DesktopErrorCode, FolderCommandResult } from './desktop-folders.ts';
import {
  allOff, isNothing, keysOf, loadExtensions, newAcceptedId, newSettingId, nothing, saveExtensions, takeExtensions,
  type ExtensionsState, type McpEntry,
} from './extensions-file.ts';
import { noteCurrentFolders } from './folder-lists.ts';
import type { ServerName } from './folder-notes.ts';
import { launchGuard, shownReason } from './launch-guard.ts';
import { bridgeDataRoot, ForgetIncomplete, scopePaths, type ScopeRoots } from './local-scope.ts';
import type { ServerMarks } from './server-marks.ts';
import {
  readClaudeMd, readMcpSources, readSkill, readSkillFolders, skillPath, type UserMcpSource, type UserMcpWritten,
} from './user-extensions.ts';
import { openUserMcps } from './user-mcp-connect.ts';
import type { NamedMcpSetting, UserMcpSetup } from './user-mcp-gate.ts';
import { userMcpEntries, userMcpKeyLabel, type UserMcpKeyStore } from './user-mcp-keys.ts';
import { skillChars, userTextsMaxChars, userTextsSection, whyNotText, type UserTextsRun } from './user-texts.ts';

const commands = {
  extensions_list: desktopCommands.extensions_list, extension_set: desktopCommands.extension_set,
  mcp_off_sent: desktopCommands.mcp_off_sent, ...appMcpCommands,
} as const;
type ExtensionCommand = keyof typeof commands;
export const isExtensionCommand = (name: string): name is ExtensionCommand => Object.hasOwn(commands, name);

/** What the contract can show of a command or address. A longer one cannot be read whole, so it cannot be turned on. */
const maxTarget = 1000;
const maxName = 100;
/** Only Claude Code's own list of the person (`claude mcp add --scope user`), never a project's. */
export const userMcpFiles = () => [{ source: 'claude', path: join(homedir(), '.claude.json') }];
/** The person's own, never a project's or a plugin's. */
const userTextFiles = () => ({ claude_md: join(homedir(), '.claude', 'CLAUDE.md'), skills: join(homedir(), '.claude', 'skills') });
/** Where the person finds keys that are, or may be, left in the keychain. */
export const keychainPlace = '「鑰匙圈存取」App 裡名稱是「' + userMcpKeyLabel + '」的項目';

class Refused extends Error {
  readonly code: DesktopErrorCode;
  constructor(code: DesktopErrorCode) {
    super(code);
    this.code = code;
  }
}

/** `right`: aborted when the person may not use local work any more. Then nothing may be turned on. */
function mustStillHave(right: AbortSignal | undefined) {
  if (right?.aborted) throw new Refused('local_not_allowed');
}

const codeOf = (accepted: string, address: UserMcpWritten['address']) =>
  createHash('sha256').update(accepted + '\n' + canonicalJson(address)).digest('base64url');
const sameTools = (one: readonly McpTool[], other: readonly McpTool[]) => {
  const text = (tools: readonly McpTool[]) => tools.map(({ tool, schema_hash }) => tool + ' ' + schema_hash).sort().join('\n');
  return text(one) === text(other);
};
/** Only these two of a source or an entry: the name of its mark. */
const nameOf = ({ source, name }: ServerName): ServerName => ({ source, name });
/** Where a server stands in the user's settings. */
type Named = Pick<UserMcpSource, 'source' | 'name'>;
const isFrom = (entry: McpEntry) => (source: Named) => source.source === entry.source && source.name === entry.name;
/** The servers that are not started because their command has code in it. They are still the person's: not gone. */
type Blocked = readonly Named[];

/** The person this Bridge is paired for. */
export interface BridgePerson { tenant_id: string; user_id: string }
type Off = NonNullable<ExtensionsState['offs']>[number];
const isOffOf = (person: BridgePerson | undefined) => (off: Off) => off.tenant_id === person?.tenant_id && off.user_id === person.user_id;
const withOffs = (state: ExtensionsState, offs: readonly Off[]): ExtensionsState => ({ ...state, offs: offs.length > 0 ? [...offs] : undefined });

/**
 * `state`, in which `off` was just turned off, with what the server has to be told: it keeps a copy of what is on, for
 * every Mac of the person. Not for a server that is still on here under another name.
 */
function toTell(state: ExtensionsState, off: readonly { server_key: string; name: string }[], person: BridgePerson | undefined) {
  if (!person) return state;
  const offs = [...state.offs ?? []];
  for (const { server_key, name } of off) {
    if (state.mcp_servers.some(entry => entry.accepted && entry.server_key === server_key)) continue;
    if (offs.some(one => one.server_key === server_key && isOffOf(person)(one))) continue;
    offs.push({ server_key, name, tenant_id: person.tenant_id, user_id: person.user_id });
  }
  return withOffs(state, offs);
}

/**
 * `state`, of which the person turned `gone` off or took it away, with the same server under other names off too when
 * only blocked ones are left on. The page has no switch for those, and as long as one is on the server is not told.
 * While the settings file cannot be read it is not known which are blocked, and none goes off with another.
 */
function withBlockedOff(state: ExtensionsState, gone: readonly McpEntry[], blocked: Blocked): ExtensionsState {
  const left = state.mcp_servers.filter(({ accepted, server_key }) => accepted && gone.some(entry => entry.accepted && entry.server_key === server_key))
    .filter(entry => !gone.includes(entry));
  const isUsed = (entry: McpEntry) => !blocked.some(isFrom(entry));
  const off = left.filter(entry => !left.some(other => other.server_key === entry.server_key && isUsed(other)));
  return off.length === 0 ? state : { ...state, keys_left: [...state.keys_left, ...off.flatMap(keysOf)],
    mcp_servers: state.mcp_servers.map(entry => (off.includes(entry) ? { ...entry, changed: false, accepted: null } : entry)) };
}

/**
 * The list next to the user's settings file as it is now. Off and gone, or off and changed, unless it is the same server.
 * A blocked one stays exactly as it was: it is not gone, and which server it would be is not known.
 */
function matched(state: ExtensionsState, sources: readonly UserMcpSource[], blocked: Blocked, person: BridgePerson | undefined): ExtensionsState {
  const found = sources.map((source): McpEntry => {
    const old = state.mcp_servers.find(entry => isFrom(entry)(source));
    if (old?.server_key === source.server_key) return old;
    return { id: newSettingId(), source: source.source, name: source.name, server_key: source.server_key,
      changed: old !== undefined && (old.changed || old.accepted !== null), ...(old?.reopen && { reopen: old.reopen }), accepted: null };
  });
  const mcp_servers = [...found, ...state.mcp_servers.filter(entry => blocked.some(isFrom(entry)))];
  const gone = state.mcp_servers.filter(entry => !mcp_servers.includes(entry));
  const next = { ...state, mcp_servers, keys_left: [...state.keys_left, ...gone.flatMap(keysOf)] };
  return toTell(withBlockedOff(next, gone, blocked), gone.filter(entry => entry.accepted), person);
}

/** The person's texts as they are now, on or off. */
async function readTexts(paths: ReturnType<typeof userTextFiles>) {
  return { path: paths.claude_md, claude_md: await readClaudeMd(paths.claude_md, null), skills: await readSkillFolders(paths.skills) };
}
type Texts = Awaited<ReturnType<typeof readTexts>>;
/** Fixed for a folder name, so a skill that is off needs no entry. */
const skillId = (folder: string) => 'skill_' + createHash('sha256').update(folder).digest('base64url').slice(0, 24);

/** A text as the person sees it: on, changed since they turned it on, and why it cannot be turned on. */
function textsNow(state: ExtensionsState, { path, claude_md, skills }: Texts) {
  const claudeMd = { hash: state.claude_md, read: claude_md, chars: claude_md.ok ? claude_md.text.length : 0 };
  const listed = skills.map(({ folder, path: at, read }) => ({ folder, path: at, read,
    hash: state.skills.find(entry => entry.folder === folder)?.hash ?? null, chars: read.ok ? skillChars(read.skill) : 0 }));
  const isOn = ({ hash, read }: typeof claudeMd | (typeof listed)[number]) => read.ok && read.hash === hash;
  const used = [claudeMd, ...listed].filter(isOn).reduce((sum, { chars }) => sum + chars, 0);
  const shown = (item: typeof claudeMd | (typeof listed)[number]) => {
    const enabled = isOn(item);
    const why = !item.read.ok ? item.read : !enabled && used + item.chars > userTextsMaxChars ? 'too_much' : undefined;
    const hash = item.read.ok ? item.read.hash : undefined;
    const refused = why && (why === 'too_much' || why.reason !== 'missing') ? whyNotText(why) : undefined;
    return { enabled, changed: item.hash !== null && !enabled, ...(hash && { hash }), ...(refused && { refused: cutText(refused, 300) }) };
  };
  const found = claude_md.ok || claude_md.reason !== 'missing';
  return {
    claude_md: { found, path: found ? path : '', chars: claudeMd.chars, ...shown(claudeMd) },
    skills: listed.map(item => ({ id: skillId(item.folder), path: item.path, chars: item.chars, ...shown(item),
      name: item.read.ok ? item.read.skill.name : item.folder, description: item.read.ok ? cutText(item.read.skill.description, 1000) : '' })),
  };
}

/** How an open server was last seen. In memory: after a start every server that is on counts as fine until it is used. */
interface Seen { status: 'ok' | 'error' | 'tools_changed'; tools: readonly McpTool[] }

/** What the person is asked about and the server is sent: kept, so that exactly this is turned on, without reading again. */
interface Prepared {
  fingerprint: string;
  server_key: string;
  name: string;
  /** The command or address that was opened, as codeOf has it. */
  address: string;
  keys: UserMcpWritten['keys'];
  has_keys: boolean;
  tools: readonly McpTool[];
}

export interface ExtensionsOptions {
  store: UserMcpKeyStore;
  /** This pairing's mark (pairingMark), or null without one: what another pairing turned on is off. */
  pairing: string | null;
  /** Whose Bridge this is (line 2 of stdin). Without it no server can be turned on. */
  person?: BridgePerson | undefined;
  roots?: ScopeRoots;
  /** The user's settings files. Default ~/.claude.json. */
  files?: () => readonly { source: string; path: string }[];
  /** The user's CLAUDE.md and the folder of their skills. Default both in ~/.claude. */
  texts?: typeof userTextFiles;
  /** Written down which servers are where the agent could write, at each look at the settings. Default: not at all. */
  marks?: Pick<ServerMarks, 'refresh'> | undefined;
}

export function userExtensions({ store, pairing, person, roots = {}, files = userMcpFiles, texts: textFiles = userTextFiles, marks }: ExtensionsOptions) {
  const seen = new Map<string, Seen>();
  /** By setting id. In memory only: after a start the App has to ask again. */
  const prepared = new Map<string, Prepared>();
  /** The right under which `prepared` was filled: when it is taken away, no key and no answer stays in memory. */
  let preparedUnder: AbortSignal | undefined;
  /** By setting id: turning it on was tried, and the check of its start said no. It is looked at again for each list. */
  const refused = new Set<string>();
  const ending = new AbortController();
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = <Result>(work: () => Promise<Result>) => {
    const result = queue.then(work);
    queue = result.catch(() => undefined);
    return result;
  };
  const rootOf = (key: string) => scopePaths({ key }, roots).root;
  const guard = launchGuard({ roots, pairing });

  /** `sources` null: the settings file is there and cannot be read, so it is not known which servers are gone, or blocked. */
  async function sourcesNow(): Promise<{ sources: readonly UserMcpSource[] | null; blocked: Blocked }> {
    const { servers, refused, unread } = await readMcpSources(files());
    if (unread.some(({ reason }) => reason !== 'missing')) return { sources: null, blocked: [] };
    return { sources: servers,
      blocked: refused.flatMap(({ source, name, reason }) => (reason === 'code_in_command' && name !== null ? [{ source, name }] : [])) };
  }

  /** Deletes what `keys_left` names from the keychain; what it refuses stays named. */
  async function dropKeys(root: string, state: ExtensionsState): Promise<ExtensionsState> {
    const keys_left: ExtensionsState['keys_left'] = [];
    for (const item of state.keys_left) {
      try { await store.remove(item.id); } catch { keys_left.push(item); }
    }
    if (keys_left.length === state.keys_left.length) return state;
    const next = { ...state, keys_left };
    await saveExtensions(root, next, pairing);
    return next;
  }
  /** Off is written first, so a keychain that refuses, or a Bridge that stops here, never leaves a server on. */
  async function write(root: string, state: ExtensionsState) {
    await saveExtensions(root, state, pairing);
    return dropKeys(root, state);
  }

  /** What is known of a server that went off together with another one was known of it while it was on. */
  function unsee(before: ExtensionsState, now: ExtensionsState) {
    for (const { id, accepted } of before.mcp_servers) {
      if (!accepted || !now.mcp_servers.some(entry => entry.id === id && !entry.accepted)) continue;
      seen.delete(id);
      prepared.delete(id);
    }
    return now;
  }

  async function current(root: string) {
    const { state: saved, own } = await takeExtensions(root, pairing);
    const { sources, blocked } = await sourcesNow();
    const texts = await readTexts(textFiles());
    if (!sources) return { state: saved, sources, blocked, texts };
    void marks?.refresh();
    const state = { ...unsee(saved, matched(saved, sources, blocked, person)),
      claude_md: !texts.claude_md.ok && texts.claude_md.reason === 'missing' ? null : saved.claude_md,
      skills: saved.skills.filter(entry => texts.skills.some(({ folder }) => folder === entry.folder)) };
    const same = own && JSON.stringify(state) === JSON.stringify(saved);
    return { state: same ? saved : await write(root, state), sources, blocked, texts };
  }

  /** Null: it may start. Asked before its keys go into the keychain: they stay out of it for a server that cannot start. */
  const notStarted = async (root: string, from: ServerName, { address, keys: { env } }: UserMcpWritten) =>
    address.transport === 'http' ? null : shownReason(await guard({ argv: address.argv, env, cwd: join(root, 'mcp'), from }));

  /** The servers that this Mac would not start now. Looked at anew: a folder can be given, or taken back, at any time. */
  async function notStartedNow(root: string, state: ExtensionsState, sources: readonly UserMcpSource[]) {
    const stopped = new Map<string, McpNotStarted>();
    // One after another: together they would wait for the same disk, and none would be done in time.
    for (const source of sources) {
      const entry = state.mcp_servers.find(item => isFrom(item)(source));
      if (!entry || (!entry.accepted && !refused.has(entry.id))) continue;
      const written = source.launch();
      const why = written && await notStarted(root, nameOf(source), written);
      if (why) stopped.set(entry.id, why);
    }
    return stopped;
  }

  async function view(root: string, { state, sources, blocked, texts }: {
    state: ExtensionsState; sources: readonly UserMcpSource[] | null; blocked: Blocked; texts: Texts;
  }): Promise<DesktopOutput<'extensions_list'>> {
    if (!sources) throw new Refused('no_permission');
    const stopped = await notStartedNow(root, state, sources);
    return {
      ...textsNow(state, texts),
      mcp_servers: sources.flatMap(source => {
        const entry = state.mcp_servers.find(item => isFrom(item)(source));
        if (!entry) return [];
        const last = seen.get(entry.id);
        const why = stopped.get(entry.id);
        const enabled = entry.accepted !== null;
        const tools = last?.status === 'tools_changed' ? last.tools : entry.accepted?.tools ?? [];
        return [{
          id: entry.id, name: cutText(entry.name, maxName), transport: source.transport,
          target: source.target.length > maxTarget ? cutText(source.target, maxTarget - 1) + '…' : source.target,
          has_headers: source.has_keys, key_names: source.key_names.slice(0, 500).map(name => cutText(name, 100)),
          enabled, changed: entry.changed, ...(entry.reopen && { reopen: entry.reopen }),
          status: why ? 'error' as const : last?.status ?? (enabled ? 'ok' as const : 'off' as const),
          ...(why && { not_started: why }),
          tools: tools.map(({ tool }) => tool),
        }];
      }),
      keys_left: state.keys_left.flatMap(({ name }) => (name ? [cutText(name, 100)] : [])),
      ...(blocked.length > 0 && { mcp_blocked: blocked.map(({ name }) => cutText(name, maxName)) }),
      offs_waiting: (state.offs ?? []).filter(isOffOf(person)),
    };
  }

  const cwdOf = async (root: string) => {
    const cwd = join(root, 'mcp');
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    return cwd;
  };
  /** The server's tools now, over the connection a run would have. Null when it cannot be used. */
  async function toolsNow(root: string, entry: McpEntry, address: UserMcpWritten['address'], has_keys: boolean, right: AbortSignal | undefined) {
    const { entries } = await userMcpEntries([{ id: entry.id, has_keys, accepted: { server_key: entry.server_key, tools: [] },
      address: address.transport === 'http' ? address : { ...address, from: nameOf(entry), cwd: await cwdOf(root) } }], store, guard);
    // A signal of its own: the connection keeps listening to the one it is given, and `ending` lives as long as the Bridge.
    const over = AbortSignal.any([ending.signal, ...(right ? [right] : [])]);
    const run = await openUserMcps(entries, guard, over);
    try {
      return over.aborted ? null : run.servers[0]?.current ?? null;
    } finally {
      await run.close();
    }
  }

  /**
   * Opens the server and gives its tools for the person to read; nothing is on yet. The keys of one that is off are in
   * the keychain only while it is open, named in the file first, so a Bridge that stops half-way leaves none unknown.
   */
  async function prepare(root: string, now: { state: ExtensionsState; sources: readonly UserMcpSource[] }, entry: McpEntry, right: AbortSignal | undefined) {
    prepared.delete(entry.id);
    refused.delete(entry.id);
    if (!person) throw new Refused('not_paired');
    // The last off goes first: sent after this, it would turn off what the person is about to turn on.
    if (now.state.offs?.some(off => off.server_key === entry.server_key && isOffOf(person)(off))) throw new Refused('off_waiting');
    const source = now.sources.find(isFrom(entry));
    const written = source && source.target.length <= maxTarget ? source.launch() : null;
    const name = entry.name.trim();
    if (!source || !written || !name || name.length > maxName) throw new Refused('refused');
    const has_keys = entry.accepted?.has_keys ?? source.has_keys;
    const forNow = has_keys && !entry.accepted;
    const named = { ...now.state, keys_left: [...now.state.keys_left.filter(({ id }) => id !== entry.id), { id: entry.id, name: entry.name }] };
    const failed = () => {
      seen.set(entry.id, { status: 'error', tools: entry.accepted?.tools ?? [] });
      return new Refused('refused');
    };
    const why = await notStarted(root, nameOf(entry), written);
    mustStillHave(right);
    if (why) {
      refused.add(entry.id);
      throw new Refused('refused');
    }
    let tools: readonly McpTool[] | null = null;
    try {
      if (forNow) {
        await saveExtensions(root, named, pairing);
        await store.save(entry.id, entry.server_key, written.keys);
      }
      tools = await toolsNow(root, entry, written.address, has_keys, right);
    } catch {
      // A keychain that refused, keys it cannot hold, or a file that cannot be written. The problem is dropped.
    }
    if (forNow) await dropKeys(root, named);
    mustStillHave(right);
    if (!tools) throw failed();
    if (!entry.accepted) seen.delete(entry.id);
    else seen.set(entry.id, { status: sameTools(tools, entry.accepted.tools) ? 'ok' : 'tools_changed', tools });
    if (tools.length > maxMcpTools) throw new Refused('too_many_tools');
    const change = mcpPrepared.parse({ op: 'accept', server: { name, transport: source.transport, target: source.target },
      tools: tools.map(({ tool, schema_hash }) => ({ tool, schema_hash })) });
    const fingerprint = await mcpChangeFingerprint(change);
    // Nothing is waited for from here on: what is kept now goes when the right goes.
    mustStillHave(right);
    if (right && right !== preparedUnder) right.addEventListener('abort', () => { prepared.clear(); }, { once: true });
    preparedUnder = right;
    prepared.set(entry.id, { fingerprint, server_key: entry.server_key, name: entry.name,
      address: codeOf('', written.address), keys: written.keys, has_keys, tools: change.tools });
    return change;
  }

  function turnOff(root: string, state: ExtensionsState, entry: McpEntry) {
    seen.delete(entry.id);
    prepared.delete(entry.id);
    refused.delete(entry.id);
    return write(root, toTell({ ...state, keys_left: [...state.keys_left, ...keysOf(entry)],
      mcp_servers: state.mcp_servers.map(item => (item === entry ? { ...entry, changed: false, accepted: null } : item)) }, [entry], person));
  }

  /**
   * The server agreed to what has this fingerprint: exactly that is on now, from the copy of `prepare`. With no such copy
   * any more, or another server in the settings since, it stays off and the server is told so. One that is on and has
   * become blocked stays as it was, as in the list.
   */
  async function turnOnCopy(
    root: string, now: { state: ExtensionsState; sources: readonly UserMcpSource[] | null; blocked: Blocked }, id: string, fingerprint: string,
    right: AbortSignal | undefined,
  ) {
    const entry = now.state.mcp_servers.find(item => item.id === id);
    const source = entry && now.sources?.find(isFrom(entry));
    if (entry?.accepted && source && fingerprint === await mcpChangeFingerprint({ op: 'accept',
      server: { name: entry.name.trim(), transport: source.transport, target: source.target }, tools: entry.accepted.tools })) {
      // Said twice, because the first answer was lost. Not another decision.
      seen.set(id, { status: 'ok', tools: entry.accepted.tools });
      prepared.delete(id);
      return now.state;
    }
    const copy = prepared.get(id);
    const address = source?.launch()?.address;
    if (entry && address && copy?.fingerprint === fingerprint && copy.server_key === entry.server_key && copy.address === codeOf('', address)) {
      prepared.delete(id);
      if (await notStarted(root, nameOf(entry), { address, keys: copy.keys })) {
        await turnOff(root, now.state, entry);
        mustStillHave(right);
        refused.add(id);
        throw new Refused('refused');
      }
      const named = { ...now.state, keys_left: [...now.state.keys_left.filter(item => item.id !== id), { id, name: entry.name }] };
      const on: McpEntry = { ...entry, changed: false, reopen: undefined,
        accepted: { id: newAcceptedId(), has_keys: copy.has_keys, tools: [...copy.tools], confirmed: true } };
      try {
        if (copy.has_keys && !entry.accepted) {
          await saveExtensions(root, named, pairing);
          await store.save(id, entry.server_key, copy.keys);
        }
        const state = { ...now.state, mcp_servers: now.state.mcp_servers.map(item => (item === entry ? on : item)),
          keys_left: now.state.keys_left.filter(item => item.id !== id) };
        await saveExtensions(root, state, pairing, () => { mustStillHave(right); });
        seen.set(id, { status: 'ok', tools: copy.tools });
        return state;
      } catch {
        // As in prepare. It stays off, its keys go, and the server is told below.
      }
      await turnOff(root, copy.has_keys ? named : now.state, entry);
      mustStillHave(right);
      seen.set(id, { status: 'error', tools: [] });
      throw new Refused('refused');
    }
    prepared.delete(id);
    if (entry?.accepted && now.blocked.some(isFrom(entry))) throw new Refused('refused');
    if (entry) await turnOff(root, now.state, entry);
    else if (copy) await write(root, toTell(now.state, [copy], person));
    mustStillHave(right);
    throw new Refused('refused');
  }

  /** Turns a text on, or off. `id`: a skill's; undefined for CLAUDE.md. Null, and nothing is written, when the file is
   *  not the one the person was asked about (`hash`). What is written is that hash, so a file changed later is not used. */
  async function setText(root: string, state: ExtensionsState, texts: Texts, { id, enabled, hash: askedAbout }: z.infer<typeof appExtensionToggle>,
    right: AbortSignal | undefined) {
    const now = textsNow(state, texts);
    const skill = id === undefined ? undefined : texts.skills.find(({ folder }) => skillId(folder) === id);
    const shown = id === undefined ? now.claude_md : now.skills.find(item => item.id === id);
    const read = id === undefined ? texts.claude_md : skill?.read;
    if (!shown || !read || ('found' in shown && !shown.found)) throw new Refused('not_found');
    if (enabled && (!read.ok || shown.refused !== undefined)) throw new Refused('refused');
    const hash = enabled && read.ok ? read.hash : null;
    if (hash !== null && hash !== askedAbout) return null;
    const others = state.skills.filter(({ folder }) => folder !== skill?.folder);
    const next: ExtensionsState = !skill ? { ...state, claude_md: hash }
      : { ...state, skills: hash === null || !skill.read.ok ? others : [...others, { folder: skill.folder, name: skill.read.skill.name, hash }] };
    await saveExtensions(root, next, pairing, () => { if (enabled) mustStillHave(right); });
    return next;
  }

  /** The list as it is now, with the text that was not turned on marked: its file is another one than the person was shown. */
  function notThatFile(list: DesktopOutput<'extensions_list'>, id: string | undefined): DesktopOutput<'extensions_list'> {
    return id === undefined ? { ...list, claude_md: { ...list.claude_md, changed: !list.claude_md.enabled } }
      : { ...list, skills: list.skills.map(item => (item.id === id ? { ...item, changed: !item.enabled } : item)) };
  }

  async function command(name: ExtensionCommand, input: unknown, root: string, right: AbortSignal | undefined) {
    if (name === 'extensions_list') {
      commands.extensions_list.input.parse(input ?? {});
      return view(root, await current(root));
    }
    if (name === 'mcp_off_sent') {
      const { server_key } = commands.mcp_off_sent.input.parse(input);
      const { state, ...now } = await current(root);
      const left = withOffs(state, (state.offs ?? []).filter(off => off.server_key !== server_key || !isOffOf(person)(off)));
      await saveExtensions(root, left, pairing);
      return view(root, { ...now, state: left });
    }
    if (name === 'mcp_accepted') {
      const { id, fingerprint } = commands.mcp_accepted.input.parse(input);
      const { state, ...now } = await current(root);
      return view(root, { ...now, state: await turnOnCopy(root, { ...now, state }, id, fingerprint, right) });
    }
    const asked = name === 'extension_set' ? appExtensionToggle.parse(input)
      : { kind: 'mcp_server' as const, enabled: true, ...commands.mcp_prepare.input.parse(input) };
    const { state, sources, blocked, texts } = await current(root);
    if (asked.kind !== 'mcp_server') {
      if (!sources && asked.enabled) throw new Refused('no_permission'); // the answer needs the whole list
      const next = await setText(root, state, texts, asked, right);
      return next ? view(root, { state: next, sources, blocked, texts }) : notThatFile(await view(root, { state, sources, blocked, texts }), asked.id);
    }
    const entry = state.mcp_servers.find(({ id }) => id === asked.id);
    if (!entry) throw new Refused('not_found');
    if (!asked.enabled) {
      const together = unsee(state, withBlockedOff(state, [entry], blocked));
      return view(root, { state: await turnOff(root, together, entry), sources, blocked, texts });
    }
    if (!sources) throw new Refused('no_permission');
    return prepare(root, { state, sources }, entry, right);
  }

  /** Every key's list on this Mac: no key is needed, so it also works for a workspace the person left. False: keys may be left. */
  async function everywhere(change: (root: string, state: ExtensionsState, own: boolean) => Promise<ExtensionsState>) {
    const scopes = join(roots.dataRoot ?? bridgeDataRoot(), 'scopes');
    let clean = true;
    for (const name of await readdir(scopes).catch(() => [])) {
      const root = join(scopes, name);
      const { state, own, lost } = await takeExtensions(root, pairing);
      const { keys_left } = await change(root, state, own);
      if (lost || keys_left.length > 0) clean = false;
    }
    return clean;
  }

  const tidy = (key: string) => inTurn(async () => { if (!ending.signal.aborted) await current(rootOf(key)); });

  return {
    /** One of the commands above. `key` as for folderRunner: undefined before a heartbeat, null without local work. `right`: aborted
     *  when the key that is there now is taken away; what a command would turn on after that stays off. */
    async run(name: string, input: unknown, key: string | null | undefined, right?: AbortSignal): Promise<FolderCommandResult> {
      if (!isExtensionCommand(name)) return { ok: false, error: 'invalid' };
      if (key === undefined || ending.signal.aborted) return { ok: false, error: 'bridge_offline' };
      if (key === null) return { ok: false, error: 'local_not_allowed' };
      try {
        return { ok: true, output: commands[name].output.parse(await inTurn(() => command(name, input, rootOf(key), right))) };
      } catch (problem) {
        if (problem instanceof Refused) return { ok: false, error: problem.code };
        if (problem instanceof z.ZodError) return { ok: false, error: 'invalid' };
        throw problem;
      } finally {
        void noteCurrentFolders(pairing ?? '', roots);
      }
    },

    /** Matches the list to the settings file: at the first heartbeat, and when a run found that they differ. */
    tidy,

    /** At the start: keys the keychain did not delete before. */
    retryKeys: () => inTurn(() => everywhere((root, state) => dropKeys(root, state))),

    /** Unpaired: everything is off and no key stays. False when the keychain refused one, or a damaged list named some. */
    forgetAll: () => inTurn(() => everywhere((root, state, own) =>
      (isNothing(state) && own ? Promise.resolve(state) : write(root, allOff(state))))).finally(() => { void marks?.refresh(); }),

    /** The person left the workspace. The keys go before the list that names them; `forget` deletes the folder. */
    async forget(key: string, forget: () => Promise<void>) {
      ending.abort();
      await inTurn(async () => {
        const root = rootOf(key);
        const { state: saved, own, lost } = await takeExtensions(root, pairing);
        const state = allOff(saved);
        // Off is written first, also when it has no keys: the folder may stay. A write that fails does not keep the folder.
        if (state.keys_left.length === 0 && !(isNothing(saved) && own)) await saveExtensions(root, state, pairing).catch(() => undefined);
        const { keys_left } = state.keys_left.length > 0 ? await write(root, state) : state;
        const kept: string[] = lost || keys_left.length > 0 ? [keychainPlace] : [];
        try {
          await forget();
        } catch (problem) {
          if (!(problem instanceof ForgetIncomplete)) throw problem;
          kept.unshift(...problem.kept);
        } finally {
          void marks?.refresh();
          // Only the ids, for the next start.
          if (keys_left.length > 0) await saveExtensions(root, { ...nothing(), keys_left: keys_left.map(({ id }) => ({ id, name: '' })) }, pairing);
        }
        if (kept.length > 0) throw new ForgetIncomplete(kept);
      });
    },

    /** The Bridge stops: a server that is being turned on is closed and stays off. */
    async stop() {
      ending.abort();
      await queue;
    },

    /**
     * For one run of a local task of `key`: the texts that are on, as they are when it starts. Each file is read here
     * and nowhere else on the way to the engine; one that is not the file the person turned on gives a notice instead.
     */
    texts: async (key: string): Promise<UserTextsRun> => {
      const { claude_md, skills } = await loadExtensions(rootOf(key), pairing);
      if (ending.signal.aborted || (claude_md === null && skills.length === 0)) return { text: '', notices: [] };
      const paths = textFiles();
      const notices: string[] = [];
      let left = userTextsMaxChars;
      const gone = new Set<string>();
      const fits = (chars: number) => chars <= left && (left -= chars, true);
      const skip = (what: string, why: Parameters<typeof whyNotText>[0]) => {
        notices.push(what + '這次沒有用到：' + whyNotText(why));
        if (why !== 'too_much' && why.reason === 'missing') gone.add(what);
      };
      let ownClaudeMd: string | null = null;
      if (claude_md !== null) {
        const read = await readClaudeMd(paths.claude_md, claude_md);
        if (!read.ok) skip('你的 CLAUDE.md ', read);
        else if (fits(read.text.length)) ownClaudeMd = read.text;
        else skip('你的 CLAUDE.md ', 'too_much');
      }
      const used: SkillContent[] = [];
      for (const { folder, name, hash } of skills) {
        const read = await readSkill(skillPath(paths.skills, folder), hash);
        if (!read.ok) skip('skill 「' + name + '」', read);
        else if (fits(skillChars(read.skill))) used.push(read.skill);
        else skip('skill 「' + name + '」', 'too_much');
      }
      if (gone.size > 0) void tidy(key).catch(() => undefined);
      return { text: userTextsSection({ claude_md: ownClaudeMd, skills: used }), notices };
    },

    /** For one run of a local task of `key`: its servers, read when it starts and checked again at every call. */
    setup: (key: string): UserMcpSetup => {
      const root = rootOf(key);
      const accepted = new Map<string, string>();
      void marks?.refresh();
      return {
        store, guard, cwd: join(root, 'mcp'),
        async settings() {
          const { mcp_servers } = await loadExtensions(root, pairing);
          const open = mcp_servers.filter(entry => entry.accepted);
          // Read also when none is on: a blocked one has no switch, so the person is not asked to turn it on again.
          const reads = !ending.signal.aborted && mcp_servers.some(entry => entry.accepted ?? entry.reopen ?? entry.changed);
          const { sources, blocked } = reads ? await sourcesNow() : { sources: null, blocked: [] };
          const isBlocked = (entry: McpEntry) => blocked.some(isFrom(entry));
          const reopen = mcp_servers.filter(entry => entry.reopen && !isBlocked(entry)).map(({ name }) => name);
          const changed = mcp_servers.filter(entry => entry.changed && !entry.reopen && !isBlocked(entry)).map(({ name }) => name);
          if (ending.signal.aborted || open.length === 0) return { on: [], changed, reopen };
          if (!sources) throw new Refused('no_permission');
          const stopped = open.filter(isBlocked).map(({ name }) => name);
          const on: NamedMcpSetting[] = [];
          for (const entry of open) {
            const source = sources.find(isFrom(entry));
            const address = source?.server_key === entry.server_key ? source.launch()?.address : undefined;
            if (entry.accepted && address) {
              accepted.set(entry.id, entry.accepted.id);
              on.push({ id: entry.id, name: entry.name, has_keys: entry.accepted.has_keys,
                address: address.transport === 'http' ? address : { ...address, from: nameOf(entry) },
                accepted: { server_key: entry.server_key, tools: entry.accepted.tools }, accepted_id: codeOf(entry.accepted.id, address) });
            } else if (source) changed.push(entry.name);
          }
          if (on.length + stopped.length < open.length) void tidy(key).catch(() => undefined);
          if (on.length > 0) await cwdOf(root);
          return { on, changed, reopen, ...(stopped.length > 0 && { blocked: stopped }) };
        },
        isOn: async id => accepted.has(id)
          && (await loadExtensions(root, pairing)).mcp_servers.some(entry => entry.id === id && entry.accepted?.id === accepted.get(id)),
        seen: (id, status, tools) => { seen.set(id, { status, tools }); },
      };
    },
  };
}
export type UserExtensions = ReturnType<typeof userExtensions>;

