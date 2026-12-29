// Reads the folder lists of every company on this Mac at once. A server of the user's own is started by the same user
// for each of them, so a folder that the agent may write for one company counts for the others too.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { folderNotes, notesFolder, type FolderNotes, type FolderRow } from './folder-notes.ts';
import { anyFolderList, numbersOf, writableRows } from './folders.ts';
import { bridgeDataRoot, forgetScope, type ScopeRoots } from './local-scope.ts';
import { readSmall } from './small-files.ts';

/** Only for the notes and the check of a server. It gives nobody a folder: that is folderStore's list. */
export interface FolderLists {
  /** What the agent may write now, with this pairing. */
  current: FolderRow[];
  /** What it could write with an earlier pairing. `eachRun`: see folderNotes. */
  old: (FolderRow & { eachRun: boolean })[];
  /** There is a list that says nothing this Bridge can read, so nobody knows which folders are in it. */
  unreadable: boolean;
}

/** `scopes`: the folder with one folder for each company. `pairing`: pairingMark of the token this Bridge runs with. */
export function readFolderLists(scopes: string, pairing: string): FolderLists {
  const lists: FolderLists = { current: [], old: [], unreadable: false };
  let names: string[];
  try {
    names = readdirSync(scopes);
  } catch (problem) {
    return { ...lists, unreadable: (problem as NodeJS.ErrnoException).code !== 'ENOENT' };
  }
  for (const name of names) {
    try {
      const text = readSmall(join(scopes, name, 'folders.json'));
      if (text === null) continue;
      const saved = anyFolderList.parse(JSON.parse(text));
      const rows = writableRows(saved.folders);
      if (saved.version === 2 && saved.pairing === pairing) lists.current.push(...rows);
      else lists.old.push(...rows.map(row => ({ ...row, eachRun: saved.version === 1 })));
    } catch {
      lists.unreadable = true;
    }
  }
  return lists;
}

/** Writes down what the agent could write with the lists of an earlier pairing, for every company. What cannot be
 *  written down still counts as a folder that it can write, and is tried again at the next start. */
export function noteOldFolders(pairing: string, roots: ScopeRoots = {}, notes?: Pick<FolderNotes, 'old'>) {
  const dataRoot = roots.dataRoot ?? bridgeDataRoot();
  const written = notes ?? folderNotes(notesFolder(dataRoot));
  for (const row of readFolderLists(join(dataRoot, 'scopes'), pairing).old) written.old([row], row.eachRun);
}

/** Writes down what the agent can write now, for every company, where this run of the Bridge has no note of it: a folder that
 *  an earlier version gave, or another folder that is at the same path now. Never throws, and changes no list: a folder
 *  without a note is still in its list, so it counts as one that the agent can write. */
export async function noteCurrentFolders(pairing: string, roots: ScopeRoots = {}) {
  const dataRoot = roots.dataRoot ?? bridgeDataRoot();
  const rows = () => readFolderLists(join(dataRoot, 'scopes'), pairing).current;
  // One that cannot be looked at in time is noted without its numbers.
  const looked = new Map(await Promise.all([...new Set(rows().map(({ path }) => path))]
    .map(async path => [path, await numbersOf(path).catch(() => null)] as const)));
  // Read again, and nothing can happen from here on: a folder that was taken back in the meantime gets no new note.
  folderNotes(notesFolder(dataRoot)).current(rows().flatMap((row) => {
    const numbers = looked.get(row.path);
    return numbers === undefined ? [] : [{ ...row, numbers }];
  }));
}

/** The person left this company: all of it is deleted, also when it could not be written down first. */
export async function forgetCompany(key: string, roots: ScopeRoots = {}) {
  // With no pairing each list is an old one, also the one of this company.
  noteOldFolders('', roots);
  await forgetScope(key, roots);
}

