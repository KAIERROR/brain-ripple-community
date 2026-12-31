// Puts the folder lists, the notes and the runs that go on into the check of a server's start (launch-check.ts).
import { readdir, realpath } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import type { McpNotStarted } from '@brain-ripple/contracts/desktop';
import { cutText } from '@brain-ripple/contracts/text';

import { engineEnv } from './engine.ts';
import { readFolderLists } from './folder-lists.ts';
import { folderNotes, hasServerMark, notesFolder, type FolderRow, type ServerName } from './folder-notes.ts';
import { foldersInUse } from './folders-in-use.ts';
import { checkLaunch, type Checked, type Launch, type User } from './launch-check.ts';
import { noneGivenSince } from './launch-lock.ts';
import { bridgeDataRoot, workBase, type ScopeRoots } from './local-scope.ts';
import { packageMarks, shownPath } from './package-marks.ts';
import type { WritableFolder } from './path-walk.ts';
import type { NotStarted } from './user-mcp.ts';

/** A server as its settings have it. The guard adds the PATH it would get. `from`: where in the settings it is, for its
 *  mark. A server without it is not started. */
export type GuardedLaunch = Omit<Launch, 'path'> & { from?: ServerName | undefined };
/** Asked before the keys of a server are touched, and again right before it starts. It never throws. */
export type LaunchGuard = (launch: GuardedLaunch) => Promise<Checked>;

/** Null: it may start, or its program is not there, which the start itself says. */
export function whyNotStarted(checked: Checked): NotStarted | null {
  if (checked.ok || checked.reason === 'not_found') return null;
  if (checked.reason === 'writable') return 'agent_can_change';
  return checked.reason === 'lists_unreadable' || checked.reason === 'unreadable' ? 'cannot_check' : 'agent_could_change';
}

/** The same with what the person has to know to put it right. For the settings page of this Mac only. */
export function shownReason(checked: Checked): McpNotStarted | null {
  if (checked.ok || checked.reason === 'not_found') return null;
  if (checked.reason === 'was_used') return { reason: 'used_before' };
  if (checked.reason === 'packages') return { reason: 'downloads_could_change', name: checked.name };
  if (checked.reason === 'was_writable') {
    const { part, folder } = checked;
    return { reason: 'agent_could_change', part: part.kind, name: cutText(part.name, 100), folder: cutText(shownPath(folder.path), 4096) };
  }
  if (checked.reason !== 'writable') return { reason: checked.reason === 'lists_unreadable' ? 'lists_unreadable' : 'cannot_check' };
  const { part: { kind, name }, folder: { path }, earlier = false } = checked;
  return { reason: 'agent_can_change', part: kind, name: cutText(name, 100), folder: cutText(path, 4096), earlier };
}

/** The PATH of a server: its own, or else the Bridge's. */
export const pathOf = (env: Readonly<Record<string, string>>) => env['PATH'] ?? engineEnv()['PATH'] ?? '';
export const thisUser = (): User => ({ dir: homedir(), user: userInfo().username, tmp: tmpdir() });

/**
 * What the sandbox lets every command write, whatever a person gave: the folders sandbox-runtime always adds, the one
 * Claude Code makes for its commands, and the working folders of the runs, which are all in the temporary folder.
 */
async function alwaysWritable(user: User, workRoot: string): Promise<WritableFolder[]> {
  const own = (await readdir(user.tmp)).filter(name => name.startsWith('brain-ripple-')).map(name => join(user.tmp, name));
  const shared = ['/tmp/claude', '/private/tmp/claude', '/tmp/claude-' + String(process.getuid?.() ?? '')];
  const inHome = ['.npm/_logs', '.claude/debug'].map(name => join(user.dir, name));
  const places = [...new Set([workRoot, ...own, ...shared, ...inHome])];
  const real = await Promise.all(places.map(place => realpath(place).catch(() => place)));
  return [...new Set(real)].map(path => ({ path }));
}

export interface GuardOptions {
  roots?: ScopeRoots;
  /** pairingMark of the token this Bridge runs with, or null without one: every list is of an earlier pairing then. */
  pairing: string | null;
  /** What the runs that go on can still write. */
  inUse?: () => readonly string[];
  user?: User;
}

/** Everything is read anew for each check: a folder can be given, or taken back, at any time. */
export function launchGuard({ roots = {}, pairing, inUse = foldersInUse, user = thisUser() }: GuardOptions): LaunchGuard {
  const dataRoot = roots.dataRoot ?? bridgeDataRoot();
  const dir = notesFolder(dataRoot);
  const notes = folderNotes(dir);
  const packages = packageMarks({ dir, user });
  /** What the agent could write before, and the package places that still have a mark. Null: the notes cannot be read. */
  async function formerly(rows: readonly FolderRow[], given: readonly WritableFolder[], noneGiven: () => boolean) {
    try {
      const once = notes.onceGiven();
      return { before: await packages.wasWritable(once), marked: await packages.left([...once, ...rows], given, noneGiven) };
    } catch {
      return null;
    }
  }
  return async ({ from, ...launch }) => {
    try {
      const noneGiven = noneGivenSince();
      const { current, old, unreadable } = readFolderLists(join(dataRoot, 'scopes'), pairing ?? '');
      if (unreadable) return { ok: false, reason: 'lists_unreadable' };
      const earlier = notes.reach(old.filter(row => !notes.isOldNoted(row, row.eachRun)));
      // The first that fits is the one that is named: a folder that was given again is in a list, where it can be taken back.
      const given = [...notes.reach(current), ...inUse().map(path => ({ path })), ...earlier];
      const always = await alwaysWritable(user, workBase(roots));
      const former = await formerly([...current, ...old], given, noneGiven);
      // Last of what takes time: the server starts right after it.
      const checked = await checkLaunch({ ...launch, path: pathOf(launch.env) }, { given, always, before: former?.before ?? [] }, user);
      if (!checked.ok && checked.reason === 'writable') return { ...checked, earlier: earlier.includes(checked.folder) };
      if (!former || !from) return { ok: false, reason: 'unreadable' };
      if (!checked.ok && checked.reason !== 'not_found') return checked;
      if (hasServerMark(dir, from)) return { ok: false, reason: 'was_used' };
      const [name] = former.marked;
      return name === undefined ? checked : { ok: false, reason: 'packages', name: '~/' + name };
    } catch {
      // Nobody could look, so nobody knows. The problem can quote a path or a key: dropped.
      return { ok: false, reason: 'unreadable' };
    }
  };
}

