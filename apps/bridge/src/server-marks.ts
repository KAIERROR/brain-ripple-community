// Writes down for each MCP server of the user that it was once at a place the agent could write. The notes of the folders
// cannot say that of a server that was moved away since, because the settings only have the place where it is now.
// Nothing here stops a server, and nobody is told when a mark cannot be written.
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { extname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';

import { diskInTime } from './disk-slots.ts';
import { userMcpFiles } from './extensions.ts';
import { readFolderLists } from './folder-lists.ts';
import { folderNotes, notesFolder, type FolderNumbers, type FolderRow } from './folder-notes.ts';
import type { Launch, User } from './launch-check.ts';
import { pathOf, thisUser } from './launch-guard.ts';
import { findProgram, programsOf, safePath } from './launch-program.ts';
import { locate, projectCheck, sharedFolders, type Located, type Used } from './launch-projects.ts';
import { targetsOf, type Setting } from './launch-targets.ts';
import { bridgeDataRoot, type ScopeRoots } from './local-scope.ts';
import { CannotWalk, inAny, readOnce, realDisk, walk, type Disk, type WritableFolder } from './path-walk.ts';
import { readSmall, saveSmall } from './small-files.ts';
import { readMcpSources } from './user-extensions.ts';

const wholeNumber = z.string().regex(/^-?\d{1,20}$/);
/** One part of the settings that led into a folder. It has no path and no value: a value can be a key. */
const seenPlace = z.object({
  part: z.enum(['program', 'interpreter', 'argument', 'variable']),
  /** The number of an argument, counted from 1, or the name of a variable. */
  name: z.string(),
  target: z.enum(['file', 'folder', 'unknown']),
  /** Of a file, such as .js. Empty when it has none, or one that looks like no ending of a file. */
  extension: z.string(),
  folder_id: z.string(),
  /** With them the folder is still known after its note got another name, which it does at each start. */
  numbers: z.object({ dev: wholeNumber, ino: wholeNumber }).nullable(),
  /** The note of the folder when this was last seen. It counts also when there is no such note any more. */
  note: z.string().nullable(),
});
type SeenPlace = z.output<typeof seenPlace>;
const markFile = z.object({ kind: z.literal('server'), server: z.string(), places: z.array(seenPlace) });

/** A folder that the agent can write, or once could. */
interface Noted extends FolderRow { numbers: FolderNumbers; note: string | null }
type Found = Pick<SeenPlace, 'part' | 'name' | 'target' | 'extension'>;

// Together the time that all servers may take.
const foldersMs = 1000;
const serversMs = 2000;

const markOf = (source: string, name: string) => createHash('sha256').update(JSON.stringify([source, name])).digest('base64url');
const extensionOf = (path: string) => /^\.[a-z0-9]{1,10}$/i.exec(extname(path))?.[0].toLowerCase() ?? '';
/** What cannot be read is left out, and what is found elsewhere still counts. */
async function orNull<T>(work: Promise<T>): Promise<T | null> {
  try {
    return await work;
  } catch (problem) {
    if (problem instanceof CannotWalk) return null;
    throw problem;
  }
}

/** The parts of a server's settings that lead into one of the folders, or to something that has it in it. `now`: what the
 *  agent can write now. A server never takes its program from there by way of the PATH. */
async function partsIn(launch: Launch, folders: readonly Located[], now: readonly WritableFolder[], user: User, disk: Disk): Promise<Found[][]> {
  const [name = '', ...args] = launch.argv;
  const path = await orNull(safePath(launch.path, now, disk)) ?? [];
  const program = await orNull(findProgram(name, path, disk));
  const started = program === null ? null : await orNull(programsOf(program, path, [], disk));
  const passedOn = started && !started.writable ? started.args : [];
  const programs = started && !started.writable ? started.programs : [];
  const settings: Setting[] = [
    ...args.map((text, index) => ({ kind: 'argument' as const, name: String(index + 1), text })),
    ...passedOn.map(text => ({ kind: 'interpreter' as const, name: '', text })),
    ...Object.entries(launch.env).filter(([variable]) => variable !== 'PATH').map(([variable, text]) => ({ kind: 'variable' as const, name: variable, text })),
  ];
  const homes = new Set([user.dir, launch.env['HOME'] ?? user.dir]);

  const inFolder = async (located: Located) => {
    const { folder } = located;
    const found: Found[] = [];
    const add = ({ kind, name: named }: Pick<Setting, 'kind' | 'name'>, target: Used | null) => {
      if (kind === 'working_folder' || kind === 'package_cache' || kind === 'package_settings') return;
      found.push({ part: kind, name: named, target: !target ? 'unknown' : target.folder ? 'folder' : 'file',
        extension: target && !target.folder ? extensionOf(target.real) : '' });
    };
    const loads = await orNull(projectCheck([located], [...sharedFolders, user.dir, user.tmp], disk));
    const leadsIn = async (used: Used, mayBeData: boolean) =>
      (await orNull(walk(used.path, inAny([folder]), disk)))?.end === 'stopped' || Boolean(loads && await orNull(loads(used, mayBeData)));

    for (const [index, used] of programs.entries()) {
      if (await leadsIn(used, false)) add({ kind: index === 0 ? 'program' : 'interpreter', name: '' }, used);
    }
    // What it runs is not clear, but where it is may be.
    if (program !== null && programs.length === 0) {
      const used = { path: program, real: program, folder: false };
      if (await leadsIn(used, false)) add({ kind: 'program', name: '' }, used);
    }

    for (const dir of homes) {
      const home = { dir, user: user.user };
      const into = async (among: readonly Setting[]): Promise<Setting[]> => {
        const pointed = await orNull(targetsOf(among, launch.cwd, home, [folder], disk));
        if (!pointed) return [];
        if (pointed.writable) return [pointed.setting, ...await into(among.filter(one => one !== pointed.setting))];
        const inside: Setting[] = [];
        for (const target of pointed.targets) if (await leadsIn(target, target.setting.kind !== 'variable')) inside.push(target.setting);
        return inside;
      };
      // Each one alone, so that one that cannot be read hides no other. Then together: an argument can start from the
      // folder that another one names.
      const hits = new Set(await into(settings));
      for (const setting of settings) for (const hit of await into([setting])) hits.add(hit);
      for (const setting of hits) {
        const there = await orNull(targetsOf([setting], launch.cwd, home, [], disk));
        const targets: Used[] = [];
        for (const target of there && !there.writable ? there.targets : []) {
          if (await leadsIn(target, setting.kind !== 'variable')) targets.push(target);
        }
        if (targets.length === 0) add(setting, null);
        for (const target of targets) add(setting, target);
      }
    }
    return found;
  };
  const parts: Found[][] = [];
  for (const folder of folders) parts.push(await inFolder(folder));
  return parts;
}

export interface ServerMarksOptions {
  roots?: ScopeRoots;
  /** pairingMark of the token this Bridge runs with, or null without one. */
  pairing: string | null;
  /** The user's settings files, as for userExtensions. */
  files?: typeof userMcpFiles;
  user?: User;
  disk?: Disk;
}

/** The marks are next to the notes of the folders: unpairing keeps them. One for a server, whatever company it is used in. */
export function serverMarks({ roots = {}, pairing, files = userMcpFiles, user = thisUser(), disk = realDisk }: ServerMarksOptions) {
  const dataRoot = roots.dataRoot ?? bridgeDataRoot();
  const scopes = join(dataRoot, 'scopes');
  const dir = notesFolder(dataRoot);
  const notes = folderNotes(dir);

  /** What the mark has. One that is damaged is still a mark: it stays until there is something to write. */
  function placesOf(file: string): SeenPlace[] {
    try {
      return markFile.parse(JSON.parse(readSmall(file) ?? '')).places;
    } catch {
      return [];
    }
  }
  const samePlace = ({ part, name, target, extension, folder_id, numbers }: SeenPlace) =>
    JSON.stringify([part, name, target, extension, folder_id, numbers?.dev, numbers?.ino]);
  function write(server: string, seen: readonly SeenPlace[]) {
    const file = join(dir, `server_${server}.json`);
    const before = new Map(placesOf(file).map(place => [samePlace(place), place]));
    const isNew = (place: SeenPlace) => {
      const old = before.get(samePlace(place));
      return !old || old.note !== place.note;
    };
    if (!seen.some(isNew)) return;
    const places = [...new Map([...before, ...seen.map(place => [samePlace(place), place] as const)]).values()];
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    saveSmall(file, JSON.stringify({ kind: 'server', server, places }) + '\n');
  }

  /** Looks where the servers are. The result writes it down at once, with no more waiting. */
  async function look<Folder extends { path: string; numbers: FolderNumbers }>(folders: readonly Folder[], now: readonly WritableFolder[]) {
    const { servers } = await readMcpSources(files());
    let until = AbortSignal.timeout(foldersMs);
    const inTime = readOnce(diskInTime(() => until, disk));
    const located = await locate(folders.map(({ path, numbers }) => ({ path, ...numbers })), inTime);
    until = AbortSignal.timeout(serversMs);
    // At the same time: one on a disk that does not answer must not use up the time of the others.
    const found = await Promise.all(servers.map(async source => {
      const written = source.launch();
      if (!written || written.address.transport !== 'stdio') return [];
      const { env } = written.keys;
      // As deep as the folder that it starts in.
      const launch = { argv: written.address.argv, env, path: pathOf(env), cwd: join(scopes, 'any', 'mcp') };
      const parts = await partsIn(launch, located, now, user, inTime);
      return [{ server: markOf(source.source, source.name), parts }];
    }));
    return (rowOf: (folder: Folder) => { id: string; note: string | null }) => {
      for (const { server, parts } of found.flat()) {
        write(server, folders.flatMap((folder, index) => (parts[index] ?? []).map((part): SeenPlace => {
          const { id, note } = rowOf(folder);
          const { numbers } = folder;
          return { ...part, folder_id: id, numbers: numbers && { dev: String(numbers.dev), ino: String(numbers.ino) }, note };
        })));
      }
    };
  }

  async function all(taken: readonly FolderRow[]) {
    const { current, old } = readFolderLists(scopes, pairing ?? '');
    const noted: Noted[] = notes.everGiven();
    const missing = [...current, ...old, ...taken].filter(row => !noted.some(({ id, path }) => id === row.id && path === row.path));
    const folders = [...noted, ...missing.map(({ id, path }): Noted => ({ id, path, numbers: null, note: null }))];
    if (folders.length === 0) return;
    (await look(folders, notes.reach(current)))(folder => folder);
  }

  let last: Promise<void> = Promise.resolve();
  let next: Promise<void> | null = null;
  let taken: FolderRow[] = [];
  return {
    /** Before a folder is given to write. The result writes the marks down, and throws when that fails. */
    async beforeGiving(folder: { path: string; numbers: FolderNumbers }): Promise<(row: { id: string; note: string | null }) => void> {
      const { current } = readFolderLists(scopes, pairing ?? '');
      const writeDown = await look([folder], notes.reach(current));
      return row => { writeDown(() => row); };
    },
    /** Looks at every folder that the agent could ever write, in the background. `rows`: just taken back, for when there
     *  is no note of them. It never fails. */
    refresh(rows: readonly FolderRow[] = []): Promise<void> {
      taken.push(...rows);
      if (next) return next;
      const work = last.then(async () => {
        next = null;
        const those = taken;
        taken = [];
        await all(those);
      }).catch(() => undefined);
      last = work;
      next = work;
      return work;
    },
    /** The Bridge stops: what goes on may end, but not for longer than it takes with a disk that does not answer. */
    settled: () => Promise.race([last, wait(foldersMs + serversMs, undefined, { ref: false })]),
  };
}
export type ServerMarks = ReturnType<typeof serverMarks>;
