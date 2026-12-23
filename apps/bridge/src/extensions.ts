import { createHash } from 'node:crypto';
import { mkdir, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { desktopCommands } from '@brain-ripple/contracts/desktop';
import type { DesktopOutput } from '@brain-ripple/contracts/desktop';
import { canonicalJson, type McpTool } from '@brain-ripple/contracts/mcp-identity';
import { cutText } from '@brain-ripple/contracts/text';
import { z } from 'zod';

import type { DesktopErrorCode, FolderCommandResult } from './desktop-folders.ts';
import {
  allOff, keysOf, loadExtensions, newAcceptedId, newSettingId, saveExtensions, takeExtensions, type ExtensionsState, type McpEntry,
} from './extensions-file.ts';
import { bridgeDataRoot, ForgetIncomplete, scopePaths, type ScopeRoots } from './local-scope.ts';
import { readMcpSources, type UserMcpSource, type UserMcpWritten } from './user-extensions.ts';
import { openUserMcps } from './user-mcp-connect.ts';
import type { NamedMcpSetting, UserMcpSetup } from './user-mcp-gate.ts';
import { userMcpEntries, userMcpKeyLabel, type UserMcpKeyStore } from './user-mcp-keys.ts';

export const extensionCommandNames = ['extensions_list', 'extension_set', 'mcp_accept_tools'] as const;
type ExtensionCommand = (typeof extensionCommandNames)[number];
export const isExtensionCommand = (name: string): name is ExtensionCommand => (extensionCommandNames as readonly string[]).includes(name);

/** What the contract can show of a command or address. A longer one cannot be read whole, so it cannot be turned on. */
const maxTarget = 1000;
/** Only Claude Code's own list of the person (`claude mcp add --scope user`), never a project's. */
const userMcpFiles = () => [{ source: 'claude', path: join(homedir(), '.claude.json') }];
/** Where the person finds keys that are, or may be, left in the keychain. */
export const keychainPlace = '「鑰匙圈存取」App 裡名稱是「' + userMcpKeyLabel + '」的項目';

class Refused extends Error {
  readonly code: DesktopErrorCode;
  constructor(code: DesktopErrorCode) {
    super(code);
    this.code = code;
  }
}

const codeOf = (accepted: string, address: UserMcpWritten['address']) =>
  createHash('sha256').update(accepted + '\n' + canonicalJson(address)).digest('base64url');
const sameTools = (one: readonly McpTool[], other: readonly McpTool[]) => {
  const text = (tools: readonly McpTool[]) => tools.map(({ tool, schema_hash }) => tool + ' ' + schema_hash).sort().join('\n');
  return text(one) === text(other);
};
const isFrom = (entry: McpEntry) => (source: UserMcpSource) => source.source === entry.source && source.name === entry.name;

/** The list next to the user's settings file as it is now. Off and gone, or off and changed, unless it is the same server. */
function matched(state: ExtensionsState, sources: readonly UserMcpSource[]): ExtensionsState {
  const mcp_servers = sources.map((source): McpEntry => {
    const old = state.mcp_servers.find(entry => isFrom(entry)(source));
    if (old?.server_key === source.server_key) return old;
    return { id: newSettingId(), source: source.source, name: source.name, server_key: source.server_key,
      changed: old !== undefined && (old.changed || old.accepted !== null), accepted: null };
  });
  const gone = state.mcp_servers.filter(entry => !mcp_servers.includes(entry));
  return { ...state, mcp_servers, keys_left: [...state.keys_left, ...gone.flatMap(keysOf)] };
}

/** How an open server was last seen. In memory: after a start every server that is on counts as fine until it is used. */
interface Seen { status: 'ok' | 'error' | 'tools_changed'; tools: readonly McpTool[] }

export interface ExtensionsOptions {
  store: UserMcpKeyStore;
  roots?: ScopeRoots;
  /** The user's settings files. Default ~/.claude.json. */
  files?: () => readonly { source: string; path: string }[];
}

export function userExtensions({ store, roots = {}, files = userMcpFiles }: ExtensionsOptions) {
  const seen = new Map<string, Seen>();
  /** The tool list of each server as the App last got it. A run writes `seen`, never this. */
  const shown = new Map<string, readonly McpTool[]>();
  const ending = new AbortController();
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = <Result>(work: () => Promise<Result>) => {
    const result = queue.then(work);
    queue = result.catch(() => undefined);
    return result;
  };
  const rootOf = (key: string) => scopePaths({ key }, roots).root;

  /** Null: the settings file is there and cannot be read, so it is not known which servers are gone. */
  async function sourcesNow() {
    const { servers, unread } = await readMcpSources(files());
    return unread.some(({ reason }) => reason !== 'missing') ? null : servers;
  }

  /** Deletes what `keys_left` names from the keychain; what it refuses stays named. */
  async function dropKeys(root: string, state: ExtensionsState): Promise<ExtensionsState> {
    const keys_left: ExtensionsState['keys_left'] = [];
    for (const item of state.keys_left) {
      try { await store.remove(item.id); } catch { keys_left.push(item); }
    }
    if (keys_left.length === state.keys_left.length) return state;
    const next = { ...state, keys_left };
    await saveExtensions(root, next);
    return next;
  }
  /** Off is written first, so a keychain that refuses, or a Bridge that stops here, never leaves a server on. */
  async function write(root: string, state: ExtensionsState) {
    await saveExtensions(root, state);
    return dropKeys(root, state);
  }

  async function current(root: string) {
    const { state: saved, own } = await takeExtensions(root);
    const sources = await sourcesNow();
    if (!sources) return { state: saved, sources };
    const state = matched(saved, sources);
    const same = own && JSON.stringify(state) === JSON.stringify(saved);
    return { state: same ? saved : await write(root, state), sources };
  }

  function view({ state, sources }: { state: ExtensionsState; sources: readonly UserMcpSource[] | null }): DesktopOutput<'extensions_list'> {
    if (!sources) throw new Refused('no_permission');
    return {
      claude_md: { found: false, path: '', chars: 0, enabled: false }, skills: [],
      mcp_servers: sources.flatMap(source => {
        const entry = state.mcp_servers.find(item => isFrom(item)(source));
        if (!entry) return [];
        const last = seen.get(entry.id);
        const enabled = entry.accepted !== null;
        const tools = last?.status === 'tools_changed' ? last.tools : entry.accepted?.tools ?? [];
        shown.set(entry.id, tools);
        return [{
          id: entry.id, name: cutText(entry.name, 100), transport: source.transport,
          target: source.target.length > maxTarget ? cutText(source.target, maxTarget - 1) + '…' : source.target,
          has_headers: source.has_keys, key_names: source.key_names.slice(0, 500).map(name => cutText(name, 100)),
          enabled, changed: entry.changed,
          status: last?.status ?? (enabled ? 'ok' as const : 'off' as const),
          tools: tools.map(({ tool }) => tool),
        }];
      }),
      keys_left: state.keys_left.flatMap(({ name }) => (name ? [cutText(name, 100)] : [])),
    };
  }

  const cwdOf = async (root: string) => {
    const cwd = join(root, 'mcp');
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    return cwd;
  };
  /** The server's tools now, over the connection a run would have. Null when it cannot be used; refused while the vault's
   *  window is open. */
  async function toolsNow(root: string, entry: McpEntry, address: UserMcpWritten['address'], has_keys: boolean) {
    const { entries } = await userMcpEntries([{ id: entry.id, has_keys, accepted: { server_key: entry.server_key, tools: [] },
      address: address.transport === 'http' ? address : { ...address, cwd: await cwdOf(root) } }], store);
    // A signal of its own: the connection keeps listening to the one it is given, and `ending` lives as long as the Bridge.
    const run = await openUserMcps(entries, AbortSignal.any([ending.signal]));
    try {
      if (run.failed[0]?.reason === 'vault_open') throw new Refused('vault_open');
      return ending.signal.aborted ? null : run.servers[0]?.current ?? null;
    } finally {
      await run.close();
    }
  }

  async function turnOn(root: string, now: { state: ExtensionsState; sources: readonly UserMcpSource[] }, entry: McpEntry) {
    const source = now.sources.find(isFrom(entry));
    const written = source && source.target.length <= maxTarget ? source.launch() : null;
    if (!source || !written) throw new Refused('refused');
    const others = now.state.keys_left.filter(({ id }) => id !== entry.id);
    const off = { ...now.state, keys_left: source.has_keys ? [...others, { id: entry.id, name: entry.name }] : now.state.keys_left };
    try {
      if (source.has_keys) {
        await saveExtensions(root, off);
        await store.save(entry.id, entry.server_key, written.keys);
      }
      const tools = await toolsNow(root, entry, written.address, source.has_keys);
      if (tools) {
        const on: McpEntry = { ...entry, changed: false, accepted: { id: newAcceptedId(), has_keys: source.has_keys, tools: [...tools] } };
        const state = { ...off, keys_left: source.has_keys ? others : off.keys_left,
          mcp_servers: off.mcp_servers.map(item => (item === entry ? on : item)) };
        await saveExtensions(root, state);
        seen.set(entry.id, { status: 'ok', tools });
        return state;
      }
    } catch (problem) {
      if (problem instanceof Refused) {
        await dropKeys(root, off);
        throw problem;
      }
      // A keychain that refused, keys it cannot hold, or a file that cannot be written. The problem is dropped.
    }
    seen.set(entry.id, { status: 'error', tools: [] });
    return dropKeys(root, off);
  }

  function turnOff(root: string, state: ExtensionsState, entry: McpEntry) {
    seen.delete(entry.id);
    return write(root, { ...state, keys_left: [...state.keys_left, ...keysOf(entry)],
      mcp_servers: state.mcp_servers.map(item => (item === entry ? { ...entry, changed: false, accepted: null } : item)) });
  }

  /** Accepts the new list only when it is the one the App got last. Another one, also one a run found since, is shown first. */
  async function acceptTools(root: string, now: { state: ExtensionsState; sources: readonly UserMcpSource[] }, entry: McpEntry) {
    const address = now.sources.find(isFrom(entry))?.launch()?.address;
    if (!entry.accepted || !address) throw new Refused('refused');
    const known = shown.get(entry.id) ?? entry.accepted.tools;
    const tools = await toolsNow(root, entry, address, entry.accepted.has_keys);
    if (!tools) {
      seen.set(entry.id, { status: 'error', tools: known });
      return now.state;
    }
    if (!sameTools(tools, known)) {
      seen.set(entry.id, { status: 'tools_changed', tools });
      return now.state;
    }
    const on: McpEntry = { ...entry, accepted: { ...entry.accepted, id: newAcceptedId(), tools: [...tools] } };
    const state = { ...now.state, mcp_servers: now.state.mcp_servers.map(item => (item === entry ? on : item)) };
    await saveExtensions(root, state);
    seen.set(entry.id, { status: 'ok', tools });
    return state;
  }

  async function command(name: ExtensionCommand, input: unknown, root: string) {
    if (name === 'extensions_list') {
      desktopCommands.extensions_list.input.parse(input ?? {});
      return view(await current(root));
    }
    const asked = name === 'extension_set' ? desktopCommands.extension_set.input.parse(input)
      : { kind: 'mcp_server' as const, enabled: 'accept' as const, ...desktopCommands.mcp_accept_tools.input.parse(input) };
    if (asked.kind !== 'mcp_server') throw new Refused('unsupported');
    const { state, sources } = await current(root);
    const entry = state.mcp_servers.find(({ id }) => id === asked.id);
    if (!entry) throw new Refused('not_found');
    if (asked.enabled === false) return view({ state: await turnOff(root, state, entry), sources });
    if (!sources) throw new Refused('no_permission');
    if (asked.enabled === 'accept') return view({ state: await acceptTools(root, { state, sources }, entry), sources });
    return view({ state: entry.accepted ? state : await turnOn(root, { state, sources }, entry), sources });
  }

  /** Every key's list on this Mac: no key is needed, so it also works for a workspace the person left. False: keys may be left. */
  async function everywhere(change: (root: string, state: ExtensionsState) => Promise<ExtensionsState>) {
    const scopes = join(roots.dataRoot ?? bridgeDataRoot(), 'scopes');
    let clean = true;
    for (const name of await readdir(scopes).catch(() => [])) {
      const root = join(scopes, name);
      const { state, lost } = await takeExtensions(root);
      const { keys_left } = await change(root, state);
      if (lost || keys_left.length > 0) clean = false;
    }
    return clean;
  }

  const tidy = (key: string) => inTurn(async () => { if (!ending.signal.aborted) await current(rootOf(key)); });

  return {
    /** One of the three commands. `key` as for folderRunner: undefined before a heartbeat, null without local work. */
    async run(name: string, input: unknown, key: string | null | undefined): Promise<FolderCommandResult> {
      if (!isExtensionCommand(name)) return { ok: false, error: 'invalid' };
      if (key === undefined || ending.signal.aborted) return { ok: false, error: 'bridge_offline' };
      if (key === null) return { ok: false, error: 'local_not_allowed' };
      try {
        return { ok: true, output: desktopCommands[name].output.parse(await inTurn(() => command(name, input, rootOf(key)))) };
      } catch (problem) {
        if (problem instanceof Refused) return { ok: false, error: problem.code };
        if (problem instanceof z.ZodError) return { ok: false, error: 'invalid' };
        throw problem;
      }
    },

    /** Matches the list to the settings file: at the first heartbeat, and when a run found that they differ. */
    tidy,

    /** At the start: keys the keychain did not delete before. */
    retryKeys: () => inTurn(() => everywhere((root, state) => dropKeys(root, state))),

    /** Unpaired: everything is off and no key stays. False when the keychain refused one, or a damaged list named some. */
    forgetAll: () => inTurn(() => everywhere((root, state) =>
      (state.mcp_servers.length + state.keys_left.length === 0 ? Promise.resolve(state) : write(root, allOff(state))))),

    /** The person left the workspace. The keys go before the list that names them; `forget` deletes the folder. */
    async forget(key: string, forget: () => Promise<void>) {
      ending.abort();
      await inTurn(async () => {
        const root = rootOf(key);
        const { state: saved, lost } = await takeExtensions(root);
        const state = allOff(saved);
        const { keys_left } = state.keys_left.length > 0 ? await write(root, state) : state;
        const kept: string[] = lost || keys_left.length > 0 ? [keychainPlace] : [];
        try {
          await forget();
        } catch (problem) {
          if (!(problem instanceof ForgetIncomplete)) throw problem;
          kept.unshift(...problem.kept);
        } finally {
          // Only the ids, for the next start.
          if (keys_left.length > 0) await saveExtensions(root, { version: 1, mcp_servers: [], keys_left: keys_left.map(({ id }) => ({ id, name: '' })) });
        }
        if (kept.length > 0) throw new ForgetIncomplete(kept);
      });
    },

    /** The Bridge stops: a server that is being turned on is closed and stays off. */
    async stop() {
      ending.abort();
      await queue;
    },

    /** For one run of a local task of `key`: its servers, read when it starts and checked again at every call. */
    setup: (key: string): UserMcpSetup => {
      const root = rootOf(key);
      const accepted = new Map<string, string>();
      return {
        store, cwd: join(root, 'mcp'),
        async settings() {
          const { mcp_servers } = await loadExtensions(root);
          const changed = mcp_servers.filter(entry => entry.changed).map(({ name }) => name);
          const open = mcp_servers.filter(entry => entry.accepted);
          if (ending.signal.aborted || open.length === 0) return { on: [], changed };
          const sources = await sourcesNow();
          if (!sources) throw new Refused('no_permission');
          const on: NamedMcpSetting[] = [];
          for (const entry of open) {
            const source = sources.find(isFrom(entry));
            const address = source?.server_key === entry.server_key ? source.launch()?.address : undefined;
            if (entry.accepted && address) {
              accepted.set(entry.id, entry.accepted.id);
              on.push({ id: entry.id, name: entry.name, has_keys: entry.accepted.has_keys, address,
                accepted: { server_key: entry.server_key, tools: entry.accepted.tools }, accepted_id: codeOf(entry.accepted.id, address) });
            } else if (source) changed.push(entry.name);
          }
          if (on.length < open.length) void tidy(key).catch(() => undefined);
          if (on.length > 0) await cwdOf(root);
          return { on, changed };
        },
        isOn: async id => accepted.has(id)
          && (await loadExtensions(root)).mcp_servers.some(entry => entry.id === id && entry.accepted?.id === accepted.get(id)),
        seen: (id, status, tools) => { seen.set(id, { status, tools }); },
      };
    },
  };
}
export type UserExtensions = ReturnType<typeof userExtensions>;
