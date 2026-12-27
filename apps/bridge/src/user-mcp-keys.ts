import { randomUUID } from 'node:crypto';
import { mcpServerKey, mcpTargetNorm, type McpServerSpec } from '@brain-ripple/contracts/mcp-identity';
import { z } from 'zod';

import type { ChannelLine } from './desktop-channel.ts';
import type { UserMcpEntry, UserMcpLaunch } from './user-mcp-connect.ts';
import type { AcceptedMcpServer } from './user-mcp.ts';

/**
 * The desktop app keeps the keys, in a keychain place only the signed app can open (apps/desktop/src-tauri/src/keys.rs).
 * The Bridge asks on stdout and reads the app's answer on stdin, one line each way:
 *   Bridge → app   BRIDGE_KEYS {"id","line_key","op":"read","setting","server_key"} | store (+"value")
 *                  | {"id","line_key","op":"delete","setting"}
 *   app → Bridge   {"keys":id,"answer":"ok"[,"value"]|"none"|"failed"}
 * `line_key` is the one the app gave on stdin line 4 for this start (desktop-channel.ts): without it the app answers
 * nothing.
 */
export const keysPrefix = 'BRIDGE_KEYS ';
/** The longest value the app keeps for one setting. */
const longestValue = 4000;
/** The app starts its helper for each request; a few seconds is normal, this is not. */
const answerWaitMs = 15_000;
/** The app answers this many requests at once and refuses one more (KEYS_IN_FLIGHT in bridge.rs): the rest wait here. */
const askedAtOnce = 4;

const serverKeyPattern = /^[0-9a-f]{32}$/;
const settingPattern = /^[A-Za-z0-9_-]{1,64}$/;
const keysSchema = z.strictObject({
  env: z.record(z.string().regex(/^[^\0=]+$/), z.string().regex(/^[^\0]*$/)),
  headers: z.record(z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/), z.string().regex(/^[^\0\r\n]*$/)),
});
const itemSchema = keysSchema.extend({ setting: z.string(), server_key: z.string() });
const answerSchema = z.strictObject({ keys: z.string(), answer: z.enum(['ok', 'none', 'failed']), value: z.string().optional() });
export type UserMcpKeys = z.infer<typeof keysSchema>;
type Answer = z.infer<typeof answerSchema>;

/** Fixed texts only: no key, no server's address and nothing the app said. */
export class UserMcpKeysError extends Error {
  readonly reason: 'bad_keys' | 'too_big' | 'keychain';
  constructor(reason: UserMcpKeysError['reason']) {
    super(reason === 'bad_keys' ? '標頭或環境變數的名稱或內容不能用。'
      : reason === 'too_big' ? '標頭和環境變數加起來太長，鑰匙圈放不下。' : '無法使用鑰匙圈。');
    this.name = 'UserMcpKeysError';
    this.reason = reason;
  }
}

/** `setting`: the fixed id of one entry in the user's list, never its name. */
export interface UserMcpKeyStore {
  /** Null when nothing is saved by this setting for this server. Throws when the keychain, or what is in it, cannot be read. */
  read: (setting: string, serverKey: string) => Promise<UserMcpKeys | null>;
  /** Replaces what this setting saved, also when that was for another server. */
  save: (setting: string, serverKey: string, keys: UserMcpKeys) => Promise<void>;
  /** Throws unless the keys of this setting are gone. */
  remove: (setting: string) => Promise<void>;
}

const checkSetting = (setting: string) => { if (!settingPattern.test(setting)) throw new Error('Invalid MCP setting id'); };
const checkServerKey = (serverKey: string) => { if (!serverKeyPattern.test(serverKey)) throw new Error('Invalid server_key'); };

export interface AppKeys {
  store: UserMcpKeyStore;
  /** True when the line is the app's answer to a keys request: then it is this store's alone, and nothing else reads it. */
  answer: (line: ChannelLine) => boolean;
  /** No answer comes any more (stdin ended): every wait, sent or queued, ends now as "could not be read". */
  close: () => void;
}

/** The keys as the desktop app keeps them. `write`: one whole stdout line. `lineKey`: from stdin line 4. */
export function appKeyStore(write: (line: string) => void, lineKey: string, waitMs = answerWaitMs): AppKeys {
  const waiting = new Map<string, (answer: Answer | null) => void>();
  /** Not sent yet, oldest first. Each one goes out, or ends when the store is closed, as soon as a place is free. */
  const queued: (() => void)[] = [];
  let closed = false;
  const sendQueued = () => {
    while (waiting.size < askedAtOnce) {
      const send = queued.shift();
      if (!send) return;
      send();
    }
  };
  const ask = (request: Record<string, string>) => new Promise<Answer | null>(resolve => {
    queued.push(() => {
      if (closed) { resolve(null); return; }
      const id = randomUUID();
      // The wait for an answer starts here, not while the request was queued.
      const timer = setTimeout(() => { done(null); }, waitMs);
      const done = (answer: Answer | null) => { clearTimeout(timer); waiting.delete(id); resolve(answer); sendQueued(); };
      waiting.set(id, done);
      write(keysPrefix + JSON.stringify({ id, line_key: lineKey, ...request }) + '\n');
    });
    sendQueued();
  });
  const store: UserMcpKeyStore = {
    async read(setting, serverKey) {
      checkSetting(setting);
      checkServerKey(serverKey);
      const got = await ask({ op: 'read', setting, server_key: serverKey });
      if (got?.answer === 'none' && got.value === undefined) return null;
      if (got?.answer === 'ok' && got.value !== undefined) {
        try {
          const { setting: owner, server_key, ...keys } = itemSchema.parse(JSON.parse(Buffer.from(got.value, 'base64').toString()));
          // The app gives keys only to the setting and the server they were saved for; checked here again.
          if (owner === setting && server_key === serverKey) return keys;
        } catch {
          // The error quotes the item: dropped here.
        }
      }
      throw new UserMcpKeysError('keychain');
    },
    async save(setting, serverKey, keys) {
      checkSetting(setting);
      checkServerKey(serverKey);
      const checked = keysSchema.safeParse(keys);
      if (!checked.success) throw new UserMcpKeysError('bad_keys');
      const value = Buffer.from(JSON.stringify({ setting, server_key: serverKey, ...checked.data })).toString('base64');
      if (value.length > longestValue) throw new UserMcpKeysError('too_big');
      // "ok" only after the app read the same value back.
      const got = await ask({ op: 'store', setting, server_key: serverKey, value });
      if (got?.answer !== 'ok' || got.value !== undefined) throw new UserMcpKeysError('keychain');
    },
    async remove(setting) {
      checkSetting(setting);
      const got = await ask({ op: 'delete', setting });
      if (got?.answer !== 'ok' || got.value !== undefined) throw new UserMcpKeysError('keychain');
    },
  };
  return {
    store,
    answer(line) {
      if (typeof line !== 'string') return false;
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        return false;
      }
      if (typeof raw !== 'object' || raw === null || !Object.hasOwn(raw, 'keys')) return false;
      const parsed = answerSchema.safeParse(raw);
      const id = (raw as { keys?: unknown }).keys;
      // A late answer, after its wait ended, is dropped too. An answer that is not one counts as "could not be read".
      if (typeof id === 'string') waiting.get(id)?.(parsed.success ? parsed.data : null);
      return true;
    },
    close() {
      closed = true;
      for (const done of [...waiting.values()]) done(null);
    },
  };
}

/** Without the app's channel: no key can be read or kept. */
export const noKeyStore: UserMcpKeyStore = {
  read: () => Promise.reject(new UserMcpKeysError('keychain')),
  save: () => Promise.reject(new UserMcpKeysError('keychain')),
  remove: () => Promise.reject(new UserMcpKeysError('keychain')),
};

/**
 * `bridge user-mcp forget`, which the app runs when this Mac is unpaired: the lists are cleared here, and right after it
 * the app deletes every MCP key at once (a key no list names any more included). Nothing is read or kept.
 */
export const keysDeletedByApp: UserMcpKeyStore = { ...noKeyStore, remove: () => Promise.resolve() };

/** A server the user turned on, as it is known outside the keychain. */
export interface UserMcpSetting {
  /** Fixed for as long as the entry is in the user's list, and no other entry's. */
  id: string;
  accepted: AcceptedMcpServer;
  address: { transport: 'stdio'; argv: readonly string[]; cwd: string } | { transport: 'http'; url: string };
  /** The user gave it environment variables or headers. It is not started without them. */
  has_keys: boolean;
}
/**
 * keys_unreadable: the keychain refused or is locked. keys_missing: nothing saved for this server. changed: not the
 * server that was accepted. same_server: two settings with one server_key (the same command or address for two accounts,
 * with their keys saved or in the address) are on at once. Each has its own keys, but approvals and the audit name a server by its server_key, so they cannot tell which
 * account a call is for.
 */
export type UserMcpKeysReason = 'keys_unreadable' | 'keys_missing' | 'changed' | 'same_server';

const specOf = (address: UserMcpSetting['address']): McpServerSpec => address.transport === 'http'
  ? { transport: 'http', url: address.url } : { transport: 'stdio', argv: [...address.argv] };
/** The address is checked first: keys go only to the server they were saved for. */
async function isAccepted({ accepted, address }: UserMcpSetting) {
  const target = await mcpTargetNorm(specOf(address));
  return target !== null && await mcpServerKey(address.transport, target) === accepted.server_key;
}

async function launchOf(setting: UserMcpSetting, store: UserMcpKeyStore): Promise<UserMcpLaunch | UserMcpKeysReason> {
  if (!await isAccepted(setting)) return 'changed';
  let keys: UserMcpKeys | null = { env: {}, headers: {} };
  if (setting.has_keys) {
    try {
      keys = await store.read(setting.id, setting.accepted.server_key);
    } catch {
      return 'keys_unreadable';
    }
    if (!keys) return 'keys_missing';
  }
  return setting.address.transport === 'http'
    ? { ...setting.address, headers: keys.headers } : { ...setting.address, env: keys.env };
}

/**
 * What openUserMcps() needs, with each server's keys read from the keychain. Call it when a run starts and keep the
 * result nowhere else. A server without its keys is in `failed`, and the others go on.
 */
export async function userMcpEntries(settings: readonly UserMcpSetting[], store: UserMcpKeyStore) {
  const entries: UserMcpEntry[] = [];
  const failed: { server_key: string; reason: UserMcpKeysReason }[] = [];
  const twice = (key: string) => settings.filter(({ accepted }) => accepted.server_key === key).length > 1;
  const launches = await Promise.all(settings.map(async setting =>
    twice(setting.accepted.server_key) ? 'same_server' as const : await launchOf(setting, store)));
  for (const [index, launch] of launches.entries()) {
    const accepted = settings[index]?.accepted;
    if (!accepted) continue;
    if (typeof launch === 'string') failed.push({ server_key: accepted.server_key, reason: launch });
    else entries.push({ accepted, launch });
  }
  return { entries, failed };
}
