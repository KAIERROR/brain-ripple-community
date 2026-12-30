// For the tests of servers that start, and of the folders that stop them.
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { folderNotes, notesFolder, type FolderRow } from '../src/folder-notes.ts';
import { checkLaunch } from '../src/launch-check.ts';
import { pathOf, thisUser, type LaunchGuard } from '../src/launch-guard.ts';

/** The real check, for an agent that can write nowhere. */
export const anyLaunch: LaunchGuard = launch => checkLaunch({ ...launch, path: pathOf(launch.env) }, { given: [], always: [] }, thisUser());

/** The folder list of one company, whose folder is `root`: a person let the agent write in `path`. */
export async function giveFolder(root: string, path: string, pairing: string) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const file = join(root, 'folders.json');
  await writeFile(file, JSON.stringify({ version: 2, pairing, folders: [{
    id: 'fld_given', path, name: 'given', access: 'read_write', max_data_level: 'internal', agents: 'staff_and_personal',
    last_used: null, created_at: '2026-01-01T00:00:00.000Z',
  }] }), { mode: 0o600 });
  return file;
}

/** Takes the folder of giveFolder() back, as the Bridge does it: first the note, then the list. `list`: the file of it. */
export async function takeBack(dataRoot: string, row: FolderRow, list: string) {
  folderNotes(notesFolder(dataRoot)).takenBack(row);
  await rm(list);
}
