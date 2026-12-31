import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { mcpCommandHasCode, mcpServerKey, mcpTargetNorm, type McpServerSpec } from '@brain-ripple/contracts/mcp-identity';
import { z } from 'zod';

import { spawnPath } from './exec.ts';
import type { ServerName } from './folder-notes.ts';
import { whyNotStarted, type LaunchGuard } from './launch-guard.ts';
import type { UserMcpEntry, UserMcpLaunch } from './user-mcp-connect.ts';
import type { AcceptedMcpServer, NotStarted } from './user-mcp.ts';

const security = '/usr/bin/security';
export const userMcpKeyService = 'brain-ripple.user-mcp';
/** The item's name in the Keychain Access app. */
export const userMcpKeyLabel = 'Brain Ripple MCP';
const timeoutMs = 4000;
/** `security -i` reads 4095 bytes at most as one command. The rest of a longer line would be run as another command. */
const maxLineBytes = 4000;
/** errSecItemNotFound. Any other failure is a keychain that could not be read (locked, refused), not "no keys". */
const notFound = 44;

const profilePattern = /^[A-Za-z0-9._-]{1,64}$/;
const serverKeyPattern = /^[0-9a-f]{32}$/;
const settingPattern = /^[A-Za-z0-9_-]{1,64}$/;
const keysSchema = z.strictObject({
  env: z.record(z.string().regex(/^[^\0=]+$/), z.string().regex(/^[^\0]*$/)),
  headers: z.record(z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/), z.string().regex(/^[^\0\r\n]*$/)),
});
const itemSchema = keysSchema.extend({ setting: z.string(), server_key: z.string() });
export type UserMcpKeys = z.infer<typeof keysSchema>;

/** Fixed texts only: no key, no server's address and nothing `security` said. */
export class UserMcpKeysError extends Error {
  readonly reason: 'bad_keys' | 'too_big' | 'keychain';
  constructor(reason: UserMcpKeysError['reason']) {
    super(reason === 'bad_keys' ? '標頭或環境變數的名稱或內容不能用。'
      : reason === 'too_big' ? '標頭和環境變數加起來太長，鑰匙圈放不下。' : '無法使用鑰匙圈。');
    this.name = 'UserMcpKeysError';
    this.reason = reason;
  }
}

/** Runs `security`. `code` is null when it did not start, was ended by the time limit, or broke off. */
const run = (args: readonly string[], line = '') => new Promise<{ code: number | null; out: string }>(resolve => {
  const child = spawnPath(security, [...args], { stdio: ['pipe', 'pipe', 'ignore'], timeout: timeoutMs });
  let out = '';
  child.stdout.on('data', chunk => { out += String(chunk); });
  child.once('error', () => { resolve({ code: null, out: '' }); });
  child.once('close', code => { resolve({ code, out: out.trim() }); });
  child.stdin.on('error', () => undefined); // it ended before it read the line: its exit code says so
  child.stdin.end(line);
});

/** Whether the default keychain is a file in the folder that sandbox.ts denies, with every link followed. Unknown is no. */
async function isDefaultKeychainDenied() {
  const { code, out } = await run(['default-keychain']);
  const path = code === 0 ? /^"([^"\n]+)"$/.exec(out)?.[1] : undefined;
  if (!path) return false;
  try {
    const [folder, file] = await Promise.all([realpath(join(homedir(), 'Library', 'Keychains')), realpath(path)]);
    return file.startsWith(folder + sep);
  } catch {
    return false;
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

/** `profile`: the Bridge profile, as for the API key (api-key.ts). `keychain` is for the manual check (a throwaway keychain). */
export function userMcpKeyStore(profile = 'default', keychain?: string): UserMcpKeyStore {
  if (!profilePattern.test(profile)) throw new Error('Invalid Bridge profile name');
  if (keychain !== undefined && !/^[A-Za-z0-9._/-]+$/.test(keychain)) throw new Error('Invalid keychain path');
  const where = keychain ? [keychain] : [];
  const item = (setting: string) => {
    if (!settingPattern.test(setting)) throw new Error('Invalid MCP setting id');
    return ['-s', userMcpKeyService, '-a', profile + '.' + setting];
  };
  const read = async (setting: string, serverKey: string) => {
    const { code, out } = await run(['find-generic-password', ...item(setting), '-w', ...where]);
    if (code === notFound) return null;
    if (code !== 0) throw new UserMcpKeysError('keychain');
    try {
      const { setting: owner, server_key, ...keys } = itemSchema.parse(JSON.parse(Buffer.from(out, 'base64').toString()));
      if (owner === setting) return server_key === serverKey ? keys : null;
    } catch {
      // The error quotes the item: dropped here.
    }
    throw new UserMcpKeysError('keychain');
  };
  return {
    read,
    async save(setting, serverKey, keys) {
      if (!serverKeyPattern.test(serverKey)) throw new Error('Invalid server_key');
      const checked = keysSchema.safeParse(keys);
      if (!checked.success) throw new UserMcpKeysError('bad_keys');
      // Base64: one word without quotes, and `security -w` prints it back as it is (other text comes back as hex).
      const text = Buffer.from(JSON.stringify({ setting, server_key: serverKey, ...checked.data })).toString('base64');
      const line = ['add-generic-password', '-U', ...item(setting), '-l', `"${userMcpKeyLabel}"`, '-w', text, ...where].join(' ') + '\n';
      if (Buffer.byteLength(line) > maxLineBytes) throw new UserMcpKeysError('too_big');
      if (!keychain && !await isDefaultKeychainDenied()) throw new UserMcpKeysError('keychain');
      const { code } = await run(['-i'], line);
      const saved = code === 0 ? await read(setting, serverKey) : null;
      if (JSON.stringify(saved) !== JSON.stringify(checked.data)) throw new UserMcpKeysError('keychain');
    },
    async remove(setting) {
      const { code } = await run(['delete-generic-password', ...item(setting), ...where]);
      if (code !== 0 && code !== notFound) throw new UserMcpKeysError('keychain');
    },
  };
}

/** A server the user turned on, as it is known outside the keychain. */
export interface UserMcpSetting {
  /** Fixed for as long as the entry is in the user's list, and no other entry's. */
  id: string;
  accepted: AcceptedMcpServer;
  address: { transport: 'stdio'; argv: readonly string[]; cwd: string; from?: ServerName | undefined } | { transport: 'http'; url: string };
  /** The user gave it environment variables or headers. It is not started without them. */
  has_keys: boolean;
}
/**
 * keys_unreadable: the keychain refused or is locked. keys_missing: nothing saved for this server. changed: not the
 * server that was accepted. code_in_command: its command has code in it.
 * same_server: two settings with one server_key (the same command or address for two accounts,
 * with their keys saved or in the address) are on at once. Each has its own keys, but approvals and the audit name a server by its server_key, so they cannot tell which
 * account a call is for.
 */
export type UserMcpKeysReason = NotStarted | 'keys_unreadable' | 'keys_missing' | 'changed' | 'code_in_command' | 'same_server';

const specOf = (address: UserMcpSetting['address']): McpServerSpec => address.transport === 'http'
  ? { transport: 'http', url: address.url } : { transport: 'stdio', argv: [...address.argv] };
/** The address is checked first: keys go only to the server they were saved for. */
async function isAccepted({ accepted, address }: UserMcpSetting) {
  const target = await mcpTargetNorm(specOf(address));
  return target !== null && await mcpServerKey(address.transport, target) === accepted.server_key;
}

async function launchOf(setting: UserMcpSetting, store: UserMcpKeyStore, guard: LaunchGuard): Promise<UserMcpLaunch | UserMcpKeysReason> {
  if (await mcpCommandHasCode(specOf(setting.address))) return 'code_in_command';
  if (!await isAccepted(setting)) return 'changed';
  if (setting.address.transport === 'stdio') {
    // Before its keys are read. openUserMcps() checks again with them, right before the start.
    const why = whyNotStarted(await guard({ ...setting.address, env: {} }));
    if (why) return why;
  }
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
export async function userMcpEntries(settings: readonly UserMcpSetting[], store: UserMcpKeyStore, guard: LaunchGuard) {
  const entries: UserMcpEntry[] = [];
  const failed: { server_key: string; reason: UserMcpKeysReason }[] = [];
  const twice = (key: string) => settings.filter(({ accepted }) => accepted.server_key === key).length > 1;
  const launches = await Promise.all(settings.map(async setting =>
    twice(setting.accepted.server_key) ? 'same_server' as const : await launchOf(setting, store, guard)));
  for (const [index, launch] of launches.entries()) {
    const accepted = settings[index]?.accepted;
    if (!accepted) continue;
    if (typeof launch === 'string') failed.push({ server_key: accepted.server_key, reason: launch });
    else entries.push({ accepted, launch });
  }
  return { entries, failed };
}
