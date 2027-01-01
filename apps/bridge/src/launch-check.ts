// Can the agent change what a server of the user's own runs? Then the server must not start: it runs outside the
// sandbox, with the user's own rights. This file puts the checks together: the program, what reads it, what is around
// both, the arguments, the variables, the working folder, and the settings files and caches of npx and uvx.
import { delimiter } from 'node:path';

import { diskInTime } from './disk-slots.ts';
import type { Home } from './launch-paths.ts';
import { findProgram, programsOf, safePath, type Programs } from './launch-program.ts';
import { locate, projectCheck, sharedFolders, type Located, type Used } from './launch-projects.ts';
import { targetsOf, type Part, type Setting } from './launch-targets.ts';
import { CannotWalk, folderAt, inAny, readOnce, realDisk, walk, type Disk, type WritableFolder } from './path-walk.ts';

/** How a server is about to start. */
export interface Launch {
  argv: readonly string[];
  /** Only what the settings of the server set. The Bridge's own values are the same for every server. */
  env: Readonly<Record<string, string>>;
  /** The PATH it would get, from the settings or from the Bridge. */
  path: string;
  cwd: string;
}
/** Where the agent can write. */
export interface Reach {
  /** What people gave to the agent, now or to a run that still goes on. */
  given: readonly WritableFolder[];
  /** What the sandbox lets every command write. */
  always: readonly WritableFolder[];
  /** What the agent could write before. What it left there still counts, but not for the package places in the home
   *  folder: those have marks of their own (package-marks.ts), or deleting them would not help. */
  before?: readonly WritableFolder[];
}
export interface User extends Home {
  /** The temporary folder. */
  tmp: string;
}
export type Checked =
  /** Run `program.real`, with this PATH and no other. */
  | { ok: true; program: Used; path: string }
  /** `part` says where the settings lead into `folder`. It has no text of the settings, which can be a key. `earlier`:
   *  only an earlier pairing gave that folder, so no list shows it now. */
  | { ok: false; reason: 'writable'; part: Part; folder: WritableFolder; earlier?: boolean }
  /** The agent cannot write in `folder` any more, but could. */
  | { ok: false; reason: 'was_writable'; part: Part; folder: WritableFolder }
  /** `was_used`: this server has a mark. `packages`: the package place `name`, such as ~/.npm, has one. */
  | { ok: false; reason: 'was_used' }
  | { ok: false; reason: 'packages'; name: string }
  /** `lists_unreadable` is about every server, `unreadable` about this one. `not_found` is only given when all the rest
   *  is in order. */
  | { ok: false; reason: 'lists_unreadable' | 'unreadable' | 'not_found' };

// Together the time that a start may wait for a disk that does not answer.
const foldersMs = 1000;
const serverMs = 2000;
// In the home folder: npm, uv and pnpm run packages from here. Which server uses them is not guessed.
export const packageCaches = ['.npm', '.cache/uv', '.local/share/uv/tools', 'Library/pnpm/store'];
// Also there: these say where npm and uv get packages from. Many people have them as a link to a folder of their own.
export const packageSettings = ['.npmrc', '.config/uv/uv.toml'];

/** `others`: more folders that must not be in the PATH. `ownPackages`: false leaves out the package places in the user's
 *  own home folder. */
async function check(launch: Launch, given: readonly Located[], always: readonly Located[], user: User, disk: Disk,
  others: readonly Located[] = [], ownPackages = true): Promise<Checked> {
  const located = [...given, ...always];
  const folders = located.map(({ folder }) => folder);
  const shared = [...sharedFolders, user.dir, user.tmp];
  const loads = await projectCheck(located, shared, disk);
  const writable = ({ kind, name }: Part, folder: WritableFolder): Checked => ({ ok: false, reason: 'writable', part: { kind, name }, folder });

  const [name = '', ...args] = launch.argv;
  const path = await safePath(launch.path, [...folders, ...others.map(({ folder }) => folder)], disk);
  const found = await findProgram(name, path, disk);
  const started: Programs = found === null ? { writable: null, programs: [], args: [] } : await programsOf(found, path, folders, disk);
  if (started.writable) return writable({ kind: started.interpreter ? 'interpreter' : 'program', name: '' }, started.writable);
  for (const [index, program] of started.programs.entries()) {
    const folder = await loads(program);
    if (folder) return writable({ kind: index === 0 ? 'program' : 'interpreter', name: '' }, folder);
  }

  /** For a folder that the server uses without a word in its settings. It does not have to be there yet. */
  const usedFolder = async (at: string, among: readonly WritableFolder[], loadsAmong: typeof loads) => {
    const walked = await walk(at, inAny(among), disk);
    if (walked.end === 'stopped') return folderAt(among, walked.place);
    return loadsAmong({ path: at, real: walked.end === 'found' ? walked.path : at, folder: true });
  };
  const aroundCwd = await usedFolder(launch.cwd, folders, loads);
  if (aroundCwd) return writable({ kind: 'working_folder', name: '' }, aroundCwd);

  const settings: Setting[] = [
    ...args.map((text, index) => ({ kind: 'argument' as const, name: String(index + 1), text })),
    ...started.args.map(text => ({ kind: 'interpreter' as const, name: '', text })),
    // The PATH is cleaned instead: most have a folder that does not matter to this server.
    ...Object.entries(launch.env).filter(([variable]) => variable !== 'PATH').map(([variable, text]) => ({ kind: 'variable' as const, name: variable, text })),
  ];
  // With another HOME in the settings, `~` is that one for most programs, and still the user's own for some.
  const homes = new Set([user.dir, launch.env['HOME'] ?? user.dir]);
  for (const dir of homes) {
    const pointed = await targetsOf(settings, launch.cwd, { dir, user: user.user }, folders, disk);
    if (pointed.writable) return writable(pointed.setting, pointed.writable);
    for (const target of pointed.targets) {
      const folder = await loads(target, target.setting.kind !== 'variable');
      if (folder) return writable(target.setting, folder);
    }
  }

  // The walk stops at a folder that the agent can write. The file behind it may be missing: the agent could make it.
  const packageHomes = [...homes].filter(dir => ownPackages || dir !== user.dir);
  for (const dir of packageHomes) for (const file of packageSettings) {
    const walked = await walk(dir + '/' + file, inAny(folders), disk);
    if (walked.end === 'stopped') return writable({ kind: 'package_settings', name: '~/' + file }, folderAt(folders, walked.place));
  }

  // Only what people gave: every sandbox may write to ~/.npm/_logs, and that must not stop every server.
  const loadsGiven = await projectCheck(given, shared, disk);
  const givenFolders = given.map(({ folder }) => folder);
  for (const dir of packageHomes) for (const cache of packageCaches) {
    const folder = await usedFolder(dir + '/' + cache, givenFolders, loadsGiven);
    if (folder) return writable({ kind: 'package_cache', name: '~/' + cache }, folder);
  }

  const [program] = started.programs;
  return program ? { ok: true, program, path: path.join(delimiter) } : { ok: false, reason: 'not_found' };
}

/** The same for what the agent could write before. A program that is only there is named: it is not missing. */
async function checkBefore(launch: Launch, before: readonly Located[], now: readonly Located[], user: User, disk: Disk): Promise<Checked> {
  const checked = await check(launch, before, [], user, disk, now, false);
  if (checked.ok) return checked;
  if (checked.reason === 'writable') return { ok: false, reason: 'was_writable', part: checked.part, folder: checked.folder };
  if (checked.reason !== 'not_found') return checked;
  const path = await safePath(launch.path, now.map(({ folder }) => folder), disk);
  const found = await findProgram(launch.argv[0] ?? '', path, disk);
  const folders = before.map(({ folder }) => folder);
  const walked = found === null ? null : await walk(found, inAny(folders), disk);
  return walked?.end === 'stopped'
    ? { ok: false, reason: 'was_writable', part: { kind: 'program', name: '' }, folder: folderAt(folders, walked.place) } : checked;
}

/** Says whether a server may start. It starts nothing and changes nothing. The answer holds for this moment only: check
 *  again right before the start. */
export async function checkLaunch(launch: Launch, reach: Reach, user: User, disk: Disk = realDisk): Promise<Checked> {
  // The folders have a time of their own. One on a disk that went away must not use up that of a server elsewhere.
  let until = AbortSignal.timeout(foldersMs);
  const inTime = readOnce(diskInTime(() => until, disk));
  try {
    const [given, always, before] = await Promise.all([locate(reach.given, inTime), locate(reach.always, inTime), locate(reach.before ?? [], inTime)]);
    until = AbortSignal.timeout(serverMs);
    const checked = await check(launch, given, always, user, inTime);
    if (before.length === 0 || (!checked.ok && checked.reason !== 'not_found')) return checked;
    return await checkBefore(launch, before, [...given, ...always], user, inTime);
  } catch (problem) {
    if (problem instanceof CannotWalk) return { ok: false, reason: 'unreadable' };
    throw problem;
  }
}

