import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { mcpCommandHasCode, mcpServerKey, mcpTargetNorm } from '@brain-ripple/contracts/mcp-identity';
import type { McpServerSpec, McpTransport } from '@brain-ripple/contracts/mcp-identity';
import { checkSkillMd } from '@brain-ripple/contracts/skill-check';
import type { SkillContent, SkillRefusal } from '@brain-ripple/contracts/skill-check';
import { z } from 'zod';

/** A skill body holds 20,000 characters at most (skillMaxChars), 4 bytes each, plus its frontmatter. */
export const skillMaxBytes = 96 * 1024;
export const claudeMdMaxBytes = 64 * 1024;
/** ~/.claude.json also holds Claude Code's own state, so it is larger than the settings in it. */
export const mcpConfigMaxBytes = 8 * 1024 * 1024;

export type FileRefusal = 'missing' | 'unreadable' | 'symlink' | 'not_file' | 'too_big' | 'not_text';
type FileRead = { ok: true; text: string; hash: string } | { ok: false; reason: FileRefusal };

async function readWhole(path: string, maxBytes: number): Promise<FileRead> {
  const refuse = (reason: FileRefusal): FileRead => ({ ok: false, reason });
  if (!isAbsolute(path)) return refuse('unreadable');
  let file;
  try {
    // NONBLOCK: opening a named pipe returns at once instead of waiting for a writer.
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = await file.stat();
    if (!opened.isFile()) return refuse('not_file');
    // O_NOFOLLOW covers the last part only. The path must be its own real path, and still be the file opened above.
    const there = await lstat(path);
    if (await realpath(path) !== path || there.ino !== opened.ino || there.dev !== opened.dev) return refuse('symlink');
    // One byte more than the limit, so a file that grows while it is read is refused too.
    const buffer = Buffer.alloc(Math.min(opened.size, maxBytes) + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (opened.size > maxBytes || length > opened.size) return refuse('too_big');
    const bytes = buffer.subarray(0, length);
    try {
      return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), hash: createHash('sha256').update(bytes).digest('hex') };
    } catch {
      return refuse('not_text');
    }
  } catch (problem) {
    const code = (problem as NodeJS.ErrnoException).code;
    return refuse(code === 'ENOENT' ? 'missing' : code === 'ELOOP' ? 'symlink' : 'unreadable');
  } finally {
    await file?.close();
  }
}

/** `changed`: not what the user turned on; it has to be turned on again before its content is used. */
interface Refused { ok: false; reason: FileRefusal | 'changed' }

async function readEnabled(path: string, maxBytes: number, enabledHash: string | null): Promise<FileRead | Refused> {
  const read = await readWhole(path, maxBytes);
  return read.ok && enabledHash !== null && read.hash !== enabledHash ? { ok: false, reason: 'changed' } : read;
}

/**
 * CLAUDE.md as plain text; `@file` references in it are not followed. `enabledHash` is the hash from when the user
 * turned it on, or null only while they are turning it on.
 */
export const readClaudeMd = (path: string, enabledHash: string | null) => readEnabled(path, claudeMdMaxBytes, enabledHash);

export type SkillRead =
  | { ok: true; skill: SkillContent; hash: string }
  | Refused
  | { ok: false; reason: 'bad_skill'; refusal: SkillRefusal; message: string };

/** One SKILL.md, checked with the same rules as the skills on the server. `enabledHash` as for readClaudeMd. */
export async function readSkill(path: string, enabledHash: string | null): Promise<SkillRead> {
  const read = await readEnabled(path, skillMaxBytes, enabledHash);
  if (!read.ok) return read;
  const checked = checkSkillMd(read.text);
  return checked.ok
    ? { ok: true, skill: checked.skill, hash: read.hash }
    : { ok: false, reason: 'bad_skill', refusal: checked.refusal, message: checked.message };
}

/** A skill's folder: one name. Not a hidden folder, and no control or direction characters, because the user sees it. */
export const skillFolderName = /^(?!\.)[^/\p{C}]{1,100}$/u;
/** Folders looked at, by name; a later one counts as not there. */
export const skillFoldersMax = 200;
export const skillPath = (parent: string, folder: string) => join(parent, folder, 'SKILL.md');
export interface SkillFile { folder: string; path: string; read: SkillRead }

/** Every skill in `parent` (one folder each, with a SKILL.md), also the ones that are refused, with the reason. */
export async function readSkillFolders(parent: string): Promise<SkillFile[]> {
  const entries = await readdir(parent, { withFileTypes: true }).catch(() => []);
  // A link to a folder is looked at too: readSkill refuses it, so the user reads why.
  const folders = entries.filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) && skillFolderName.test(entry.name))
    .map(({ name }) => name).sort().slice(0, skillFoldersMax);
  const found: SkillFile[] = [];
  for (const folder of folders) {
    const path = skillPath(parent, folder);
    const read = await readSkill(path, null);
    if (read.ok || read.reason !== 'missing') found.push({ folder, path, read });
  }
  return found;
}

// ---- MCP settings ------------------------------------------------------------
// Only these fields are looked at. env and headers are read by name (for the person to see), never by value here.
const anyEntries = z.record(z.string(), z.unknown()).optional();
const stdioEntry = z.object({
  type: z.literal('stdio').optional(), command: z.string().min(1), args: z.string().array().default([]), env: anyEntries,
});
const remoteEntry = z.object({ type: z.enum(['http', 'sse']), url: z.string(), headers: anyEntries });
const entrySchema = z.union([stdioEntry, remoteEntry]);
const configSchema = z.object({ mcpServers: z.record(z.string(), z.unknown()).default({}) });
// No control or direction characters: the name is shown to the user.
const serverName = /^[^\p{C}]{1,100}$/u;

export interface UserMcpServer {
  /** For display only; server_key is the identity. */
  name: string;
  source: string;
  transport: McpTransport;
  /** target_norm: the command and arguments (a JSON list) or the URL, with every key masked. */
  target: string;
  server_key: string;
  /** It has environment variables, headers, or a key in its arguments or URL. Which ones is not said. */
  needs_key: boolean;
}
/** What starts or reaches a server, as the user wrote it: keys included. */
export interface UserMcpWritten {
  address: { transport: 'stdio'; argv: readonly string[] } | { transport: 'http'; url: string };
  keys: { env: Record<string, string>; headers: Record<string, string> };
}
export interface UserMcpSource extends UserMcpServer {
  /** It has environment variables or headers (needs_key also counts a key in its arguments or URL). */
  has_keys: boolean;
  /** The names of those environment variables or headers, sorted. Never their values. */
  key_names: string[];
  /**
   * A function, so a log or a JSON text of this object never holds a key. Null when the Bridge cannot use the server:
   * the old `sse` connection, or a variable or header that is not text.
   */
  launch: () => UserMcpWritten | null;
}
export interface UserMcpServers<Server extends UserMcpServer = UserMcpServer> {
  servers: Server[];
  /** `name` is null when it is not safe to show. */
  refused: { source: string; name: string | null; reason: 'duplicate_name' | 'bad_name' | 'bad_entry' | 'bad_url' | 'code_in_command' }[];
  unread: { source: string; reason: FileRefusal | 'bad_json' }[];
}

const sameName = (name: string) => name.trim().normalize('NFC');
const hasAny = (entries: Record<string, unknown> | undefined) => entries !== undefined && Object.keys(entries).length > 0;

function configEntries(text: string) {
  try {
    const config = configSchema.safeParse(JSON.parse(text));
    return config.success ? Object.entries(config.data.mcpServers) : null;
  } catch {
    return null; // the error quotes the file, which may be a key: dropped here
  }
}

const texts = z.record(z.string(), z.string()).default({});
function writtenOf(spec: McpServerSpec, given: Record<string, unknown> | undefined): UserMcpWritten | null {
  const values = texts.safeParse(given);
  if (!values.success || spec.transport === 'sse') return null;
  return 'argv' in spec
    ? { address: { transport: 'stdio', argv: spec.argv }, keys: { env: values.data, headers: {} } }
    : { address: { transport: 'http', url: spec.url }, keys: { env: {}, headers: values.data } };
}

async function serverFrom(source: string, name: string, value: unknown): Promise<UserMcpSource | 'bad_entry' | 'bad_url' | 'code_in_command'> {
  const entry = entrySchema.safeParse(value);
  if (!entry.success) return 'bad_entry';
  const spec: McpServerSpec = 'url' in entry.data
    ? { transport: entry.data.type, url: entry.data.url }
    : { transport: 'stdio', argv: [entry.data.command, ...entry.data.args] };
  if (await mcpCommandHasCode(spec)) return 'code_in_command';
  const target = await mcpTargetNorm(spec);
  if (target === null) return 'bad_url';
  // Masking the target, or leaving out part of the URL, means the server was given a key there.
  const keyInTarget = target.includes('[secret')
    || ('url' in spec ? /\?|\/\/[^/]*@/.test(spec.url) : spec.argv.some(text => /:\/\/(?!git@)[^/]*@/.test(text)));
  const given = 'url' in entry.data ? entry.data.headers : entry.data.env;
  return {
    name, source, transport: spec.transport, target, server_key: await mcpServerKey(spec.transport, target),
    needs_key: keyInTarget || hasAny(given), has_keys: hasAny(given), key_names: Object.keys(given ?? {}).sort(),
    launch: () => writtenOf(spec, given),
  };
}

/** The MCP servers (`mcpServers`) in the settings files the caller names. `source` is the caller's name for a file. */
export async function readMcpServers(files: readonly { source: string; path: string }[]): Promise<UserMcpServers> {
  const { servers, ...rest } = await readMcpSources(files);
  return { ...rest, servers: servers.map(({ name, source, transport, target, server_key, needs_key }) =>
    ({ name, source, transport, target, server_key, needs_key })) };
}

/** The same, for the Bridge's own use: with the way to start each server. */
export async function readMcpSources(files: readonly { source: string; path: string }[]): Promise<UserMcpServers<UserMcpSource>> {
  const result: UserMcpServers<UserMcpSource> = { servers: [], refused: [], unread: [] };
  const found: { source: string; name: string; value: unknown }[] = [];
  for (const { source, path } of files) {
    const read = await readWhole(path, mcpConfigMaxBytes);
    const entries = read.ok ? configEntries(read.text) : null;
    if (entries) found.push(...entries.map(([name, value]) => ({ source, name, value })));
    else result.unread.push({ source, reason: read.ok ? 'bad_json' : read.reason });
  }
  // Counted before anything else is checked: a broken entry still takes its name.
  const taken = new Map<string, number>();
  for (const { name } of found) taken.set(sameName(name), (taken.get(sameName(name)) ?? 0) + 1);
  for (const { source, name, value } of found) {
    const refuse = (reason: UserMcpServers['refused'][number]['reason'], shown: string | null = name) => {
      result.refused.push({ source, name: shown, reason });
    };
    if (!serverName.test(name)) refuse('bad_name', null);
    else if (taken.get(sameName(name)) !== 1) refuse('duplicate_name');
    else {
      const server = await serverFrom(source, name, value);
      if (typeof server === 'string') refuse(server);
      else result.servers.push(server);
    }
  }
  return result;
}

