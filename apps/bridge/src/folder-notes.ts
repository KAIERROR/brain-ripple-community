// Writes down which folders the agent may write. The list of folders forgets one when it is taken back, but what the
// agent left in it is still there. The notes are outside the folders of the companies, so unpairing keeps them, and in
// the Bridge's own folder, which no command of the agent can read or write.
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

import type { WritableFolder } from './path-walk.ts';
import { readSmall, saveSmall } from './small-files.ts';

/** Where the notes are in the Bridge's own folder. */
export const notesFolder = (dataRoot: string) => join(dataRoot, 'folder-notes');

/** An MCP server of the user as its settings name it: which file, and the name there. */
export interface ServerName { source: string; name: string }
/** The mark of a server that was once where the agent could write (server-marks.ts). */
export const serverMark = (dir: string, { source, name }: ServerName) =>
  join(dir, `server_${createHash('sha256').update(JSON.stringify([source, name])).digest('base64url')}.json`);
/** Whatever is in it: a damaged mark is one too. Throws when nobody can look. */
export function hasServerMark(dir: string, server: ServerName) {
  try {
    lstatSync(serverMark(dir, server));
    return true;
  } catch (problem) {
    if ((problem as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw problem;
  }
}

/** A folder in a list: its id there, new each time a folder is added, and its real path. */
export interface FolderRow { id: string; path: string }
/** Which folder it was, also after it got another name. Null: nobody could look. */
export type FolderNumbers = { dev: bigint; ino: bigint } | null;

const wholeNumber = z.string().regex(/^-?\d{1,20}$/).transform(text => BigInt(text));
const noteFile = z.object({
  /** A later version may write other kinds. They count for nothing here and stay as they are. */
  kind: z.literal('folder'),
  folder_id: z.string(),
  path: z.string(),
  numbers: z.object({ dev: wholeNumber, ino: wholeNumber }).nullable(),
  access: z.enum(['read', 'read_write']),
  /** Since when, as far as the notes know. */
  since: z.iso.datetime(),
});
type Note = z.output<typeof noteFile> & { name: string };
const anyNote = z.object({ kind: z.string() });

const noteName = /^note_[A-Za-z0-9_-]{16}\.json$/;
const newName = () => `note_${randomBytes(12).toString('base64url')}.json`;

/** What this run of the Bridge wrote. An earlier version may have run before it, and that one writes no notes. */
export interface Run {
  notes: Set<string>;
  rows: Set<string>;
  /** Taken back while no note could be written. Only this run knows of them. */
  unwritten: Map<string, FolderRow>;
}
export const newRun = (): Run => ({ notes: new Set(), rows: new Set(), unwritten: new Map() });
/** One for the whole Bridge: each command makes its own folderNotes. */
const thisRun = newRun();

const keyOf = ({ id, path }: FolderRow) => JSON.stringify([id, path]);
/** A note that this folder of the list could be written. */
const isOf = ({ id, path }: FolderRow) => (note: Note) => note.folder_id === id && note.path === path && note.access === 'read_write';
const sameNumbers = (a: FolderNumbers, b: FolderNumbers) => a?.dev === b?.dev && a?.ino === b?.ino;

interface Options { run?: Run; now?: () => Date; save?: typeof saveSmall }

/** `dir`: where the notes are, one small file for each. Nothing here looks at a folder that a person gave. */
export function folderNotes(dir: string, { run = thisRun, now = () => new Date(), save = saveSmall }: Options = {}) {
  /** One that is damaged or cannot be read counts for nothing. It stays, and the others count. */
  function read(name: string): Note[] {
    try {
      return [{ ...noteFile.parse(JSON.parse(readSmall(join(dir, name)) ?? '')), name }];
    } catch {
      return [];
    }
  }
  /** For the check of a start. One that says nothing could be of any folder, so this throws, also when another Bridge just
   *  wrote a new one in its place: that one is not in the names that were read. */
  function readForStart(name: string): Note[] {
    const saved: unknown = JSON.parse(readSmall(join(dir, name)) ?? '');
    return anyNote.parse(saved).kind === 'folder' ? [{ ...noteFile.parse(saved), name }] : [];
  }
  function all(readOne = read): Note[] {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (problem) {
      if ((problem as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw problem;
    }
    return names.filter(name => noteName.test(name)).flatMap(name => readOne(name));
  }

  /** Gives the name of the note. */
  function write(row: FolderRow, numbers: FolderNumbers): string {
    // Listed before the new one is written: another Bridge may write one at the same time, and with both of them
    // deleting what they find afterwards there would be none left.
    const replaced = all().filter(note => isOf(row)(note) && sameNumbers(note.numbers, numbers));
    const [since] = [now().toISOString(), ...replaced.map(note => note.since)].sort();
    const name = newName();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    save(join(dir, name), JSON.stringify({
      kind: 'folder', folder_id: row.id, path: row.path,
      numbers: numbers && { dev: String(numbers.dev), ino: String(numbers.ino) }, access: 'read_write', since,
    }) + '\n');
    run.notes.add(name);
    run.rows.add(keyOf(row));
    for (const old of replaced) {
      try {
        rmSync(join(dir, old.name), { force: true });
      } catch {
        // One note too many: the person is asked once more than needed.
      }
    }
    return name;
  }
  /** Writes the notes that are missing, and gives the folders that still have none. */
  const complete = <Row extends FolderRow>(rows: readonly Row[], isThere: (row: Row) => boolean, numbersOf: (row: Row) => FolderNumbers) =>
    rows.filter(row => {
      try {
        if (!isThere(row)) write(row, numbersOf(row));
        return false;
      } catch {
        return true;
      }
    });
  /** `eachRun`: the list is one that an earlier version can change without a note, so one from an earlier run is not enough. */
  const hasOldNote = (row: FolderRow, eachRun: boolean) => (!eachRun || run.rows.has(keyOf(row))) && all().some(isOf(row));

  return {
    /** Before a folder is given to write. Throws when there is no note, and then it must not be given. Always a new one:
     *  what a person agreed to after an earlier one does not count for this one. */
    given: write,
    /** For the folders that can be written now, so each run of the Bridge has a new note of each: noteCurrentFolders. */
    current: (rows: readonly (FolderRow & { numbers: FolderNumbers })[]) => complete(rows, row =>
      all().some(note => run.notes.has(note.name) && isOf(row)(note) && sameNumbers(note.numbers, row.numbers)), row => row.numbers),
    /** Before a folder is taken back, which goes on also when this gives false: there is no note then. */
    takenBack(row: FolderRow) {
      const noted = complete([row], () => all().some(note => run.notes.has(note.name) && isOf(row)(note)), () => null).length === 0;
      if (!noted) run.unwritten.set(keyOf(row), { id: row.id, path: row.path });
      return noted;
    },
    /** For the folders in a list of an earlier pairing. */
    old: (rows: readonly FolderRow[], eachRun: boolean) => complete(rows, row => hasOldNote(row, eachRun), () => null),
    /** Only looks. Without a note, a folder in an old list counts as one that can be written now. */
    isOldNoted(row: FolderRow, eachRun: boolean) {
      try {
        return hasOldNote(row, eachRun);
      } catch {
        return false;
      }
    },
    /** Every folder with a note that it could be written, also one that was taken back since. */
    everGiven: () => all().filter(note => note.access === 'read_write')
      .map(({ folder_id, path, numbers, name }) => ({ id: folder_id, path, numbers, note: name })),
    /** The same for the check of a start, with what this run could not write down. Throws when a note cannot be read. */
    onceGiven: (): (FolderRow & { numbers: FolderNumbers })[] => [
      ...all(readForStart).filter(note => note.access === 'read_write').map(({ folder_id, path, numbers }) => ({ id: folder_id, path, numbers })),
      ...[...run.unwritten.values()].map(row => ({ ...row, numbers: null })),
    ],
    /** These folders for checkLaunch, by their path and by every number they had: one that was moved is still found. */
    reach(rows: readonly FolderRow[]): WritableFolder[] {
      let notes: Note[] = [];
      try {
        notes = all();
      } catch {
        // The paths are still right.
      }
      return rows.flatMap(row => [{ path: row.path },
        ...notes.filter(isOf(row)).flatMap(({ path, numbers }) => (numbers ? [{ path, ...numbers }] : []))]);
    },
  };
}
export type FolderNotes = ReturnType<typeof folderNotes>;

