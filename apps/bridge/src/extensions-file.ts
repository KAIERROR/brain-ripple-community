import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TenantId, UserId } from '@brain-ripple/contracts';
import { z } from 'zod';

import { skillFolderName } from './user-extensions.ts';

const settingId = z.string().regex(/^mcp_[A-Za-z0-9_-]{16}$/);
const mcpEntry = z.strictObject({
  /** Fixed while the server is in the user's settings under this name with this server_key; also its keychain item. */
  id: settingId,
  /** The settings file it is from (the Bridge's name for it) and its name there. */
  source: z.string().max(40),
  name: z.string().min(1).max(200),
  server_key: z.string().regex(/^[0-9a-f]{32}$/),
  /** It was on until its server_key became another one; the person is told until they decide again. */
  changed: z.boolean(),
  /** It was on from before the App showed the person its tools; as with `changed`, told until it is turned on again. */
  reopen: z.literal(true).optional(),
  /** Null: off. Else what the person turned on. */
  accepted: z.strictObject({
    /** The random value of this one decision, never used twice. */
    id: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
    /** Its keys are in the keychain. The server is never started without them. */
    has_keys: z.boolean(),
    tools: z.strictObject({ tool: z.string().max(128), schema_hash: z.string().regex(/^[0-9a-f]{64}$/) }).array(),
    /** The person read these tools in the App's own windows and the server agreed. Without it, it does not count as on. */
    confirmed: z.literal(true).optional(),
  }).nullable(),
});
/** The hash of a whole file: what the person turned on. */
const fileHash = z.string().regex(/^[0-9a-f]{64}$/);
const skillEntry = z.strictObject({
  /** Its folder in ~/.claude/skills: one name, never a path. */
  folder: z.string().regex(skillFolderName),
  /** What the person is told when the file is another one later. */
  name: z.string().max(100),
  hash: fileHash,
});
const extensionsState = z.strictObject({
  claude_md: fileHash.nullable().default(null),
  /** Only the skills that are on. */
  skills: skillEntry.array().default([]),
  mcp_servers: mcpEntry.array(),
  keys_left: z.strictObject({ id: settingId, name: z.string().max(200) }).array(),
  /** Servers turned off here that the server has not been told of. Whose they are: no other sign-in may send them. */
  offs: z.strictObject({
    server_key: z.string().regex(/^[0-9a-f]{32}$/), name: z.string().max(200), tenant_id: TenantId, user_id: UserId,
  }).array().optional(),
});
/** What the person turned on. How the file marks it (its version and pairing) stays in this module. */
export type ExtensionsState = z.infer<typeof extensionsState>;
/** Version 1 is from an earlier build and does not say which pairing it is from. The mark is pairingMark's, or null: of no pairing. */
const extensionsFile = z.union([
  extensionsState.extend({ version: z.literal(1) })
    .transform(({ version, ...written }) => ({ version, pairing: undefined, written })),
  extensionsState.extend({ version: z.literal(2), pairing: z.string().regex(/^[0-9a-f]{64}$/).nullable() })
    .transform(({ version, pairing, ...written }) => ({ version, pairing, written })),
]);
export type McpEntry = ExtensionsState['mcp_servers'][number];

export const newSettingId = () => 'mcp_' + randomBytes(12).toString('base64url');
export const newAcceptedId = () => randomBytes(24).toString('base64url');

/** This entry's keychain item, when it has one, as an item nobody uses. */
export const keysOf = ({ id, name, accepted }: McpEntry) => (accepted?.has_keys ? [{ id, name }] : []);
export const allOff = (state: ExtensionsState): ExtensionsState => ({
  ...state, claude_md: null, skills: [],
  mcp_servers: state.mcp_servers.map(entry => ({ ...entry, accepted: null })),
  keys_left: [...state.keys_left, ...state.mcp_servers.flatMap(keysOf)],
});

/**
 * The MCP servers an earlier build turned on are off, and their keys are for nobody: before version 2 it is not known which
 * pairing they are from. The person is told to turn them on again. The server is not told: its list is for all their Macs.
 */
function onlyConfirmed(state: ExtensionsState, version: 1 | 2): ExtensionsState {
  const isOld = ({ accepted }: McpEntry) => accepted !== null && (version === 1 || accepted.confirmed !== true);
  return state.mcp_servers.some(isOld) ? {
    ...state,
    mcp_servers: state.mcp_servers.map(entry => (isOld(entry) ? { ...entry, accepted: null, reopen: true as const } : entry)),
    keys_left: [...state.keys_left, ...state.mcp_servers.filter(isOld).flatMap(keysOf)],
  } : state;
}

const fileOf = (root: string) => join(root, 'extensions.json');
const damagedOf = (root: string) => join(root, 'extensions.damaged.json');
export const nothing = (): ExtensionsState => ({ claude_md: null, skills: [], mcp_servers: [], keys_left: [] });
/** With `offs`: what the server has not been told of is lost with the file. */
export const isNothing = ({ claude_md, skills, mcp_servers, keys_left, offs = [] }: ExtensionsState) =>
  claude_md === null && skills.length + mcp_servers.length + keys_left.length + offs.length === 0;

interface Read {
  state: ExtensionsState;
  /** False for a file that others could have written, or that is from an earlier build or another pairing: it has to be written again. */
  own: boolean;
  /** The file is there and says nothing this Bridge can read. */
  damaged: boolean;
}
/** `pairing`: this pairing's mark (pairingMark), or null when there is none. A list with another mark is all off. */
async function readExtensions(root: string, pairing: string | null): Promise<Read> {
  let file;
  try {
    file = await open(fileOf(root), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const { mode, uid } = await file.stat();
    // All of it is read before the mark counts: a list that nothing can read may name keys, whoever's it is.
    const { version, pairing: mark, written } = extensionsFile.parse(JSON.parse(await file.readFile('utf8')));
    // What it says may be someone else's choice, so nothing is on. Its ids are only used to delete keys.
    const mine = (mode & 0o077) === 0 && uid === process.getuid?.();
    if (!mine || (version === 2 && mark !== pairing)) return { state: allOff(written), own: false, damaged: false };
    const state = onlyConfirmed(written, version);
    return { state, own: version === 2 && state === written, damaged: false };
  } catch (problem) {
    // Only the code is looked at: the problem may quote the file. These two: there is no file, or no folder for one.
    const missing = ['ENOENT', 'ENOTDIR'].includes((problem as NodeJS.ErrnoException).code ?? '');
    return { state: nothing(), own: true, damaged: !missing };
  } finally {
    await file?.close();
  }
}
export const loadExtensions = async (root: string, pairing: string | null) => (await readExtensions(root, pairing)).state;

/**
 * For whoever may write the file next: a damaged one is moved aside first. `lost`: there is, or was, a damaged one here,
 * so the keychain may hold keys that nothing names.
 */
export async function takeExtensions(root: string, pairing: string | null): Promise<{ state: ExtensionsState; own: boolean; lost: boolean }> {
  const { state, own, damaged } = await readExtensions(root, pairing);
  if (damaged) await rename(fileOf(root), damagedOf(root)).catch(() => undefined);
  const lost = damaged || await lstat(damagedOf(root)).then(() => true, () => false);
  return { state, own, lost };
}

/** In place whole or not at all. With nothing left to keep, the file goes, and its folder when nothing else is in it.
 *  `last`: called in the same step in which the file is put in place; when it throws, the file stays as it was. */
export async function saveExtensions(root: string, state: ExtensionsState, pairing: string | null, last?: () => void) {
  if (isNothing(state)) {
    await rm(fileOf(root), { force: true });
    await rmdir(root).catch(() => undefined);
    return;
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  const temporary = `${fileOf(root)}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(temporary, JSON.stringify({ version: 2, pairing, ...state }, null, 2) + '\n', { mode: 0o600 });
  try {
    last?.();
  } catch (problem) {
    await rm(temporary, { force: true });
    throw problem;
  }
  await rename(temporary, fileOf(root));
}

