import { chmod, lstat, mkdir, mkdtemp, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  defaultProjectsRoot, ForgetIncomplete, forgetScope, projectFolderName, pruneScope, pruneTranscripts, scopePaths,
  type FolderOwners,
} from '../src/local-scope.ts';

const key = 'tnt_a:usr_1';
const january = new Date('2026-01-01T00:00:00Z');
const december = Date.parse('2026-12-05T00:00:00Z');
let dir = '';
let count = 0;

beforeAll(async () => {
  // Its real path, so that the only links are the ones a test makes.
  dir = await realpath(await mkdtemp(join(tmpdir(), 'bridge-work-folder-')));
  // Every test passes its own folders. This home folder is for the data and transcripts of a call that does not.
  vi.stubEnv('HOME', join(dir, 'home'));
  expect(defaultProjectsRoot()).toBe(join(dir, 'home', '.claude', 'projects'));
});
afterAll(async () => { vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); });

const exists = (path: string) => stat(path).then(() => true, () => false);
const isLink = async (path: string) => (await lstat(path)).isSymbolicLink();

/** The folders of one key, none of them made yet, and `outside`: another folder, with a file in it. */
async function places(above = 'temp') {
  count += 1;
  const base = join(dir, String(count));
  const roots = { dataRoot: join(base, 'data'), workRoot: join(base, above, 'conversations'), projectsRoot: join(base, 'projects') };
  const paths = scopePaths({ key }, roots);
  const outside = join(base, 'outside');
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, 'plan.md'), 'x');
  return { base, roots, paths, work: paths.work, outside };
}

/** The same, where the working folder is a link to `outside`. */
async function linkedWork() {
  const made = await places();
  await mkdir(made.roots.workRoot, { recursive: true });
  await symlink(made.outside, made.work);
  expect(await realpath(made.work)).toBe(made.outside);
  return made;
}

/** The same, where the folder around it is a link to `outside`, which has a folder with the name of the working folder. */
async function linkedAround() {
  const made = await places();
  const place = join(made.outside, basename(made.work));
  await mkdir(place);
  await mkdir(dirname(made.roots.workRoot));
  await symlink(made.outside, made.roots.workRoot);
  expect(await realpath(made.work)).toBe(place);
  return { ...made, place };
}

/** The same, with two real folders whose real path, `place`, is not the path as written. */
async function otherRealPath() {
  const made = await places('temp-name');
  const real = join(made.base, 'real');
  await mkdir(real);
  await symlink(real, join(made.base, 'temp-name'));
  await mkdir(made.work, { recursive: true });
  const place = join(real, 'conversations', basename(made.work));
  expect(await realpath(made.work)).toBe(place);
  return { ...made, place };
}

/** A transcript of the folder `cwd`, last written in January. */
async function transcript(projectsRoot: string, cwd: string) {
  const file = join(projectsRoot, projectFolderName(cwd), 'ses_1.jsonl');
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, '{}');
  await utimes(file, january, january);
  expect(await exists(file)).toBe(true);
  return file;
}

/** Two real folders with a file in the inner one, and a transcript and the data of the key. */
async function realWork() {
  const made = await places();
  const notes = join(made.work, 'notes.md');
  await mkdir(made.work, { recursive: true });
  await writeFile(notes, 'x');
  const own = await transcript(made.roots.projectsRoot, made.work);
  await mkdir(made.paths.root, { recursive: true });
  await writeFile(made.paths.sessions, '{}');
  expect([await exists(notes), await exists(made.paths.root)]).toEqual([true, true]);
  return { ...made, notes, own };
}

/** User 501, with every folder owned by 501 except `folder`. These are the numbers the check is given. */
const notOwn = (folder: string): FolderOwners => ({ own: 501, of: path => Promise.resolve(path === folder ? 502 : 501) });
/** No number for this user. */
const noNumber: FolderOwners = { own: undefined, of: () => Promise.resolve(502) };

/** Forgets the key and returns what it says is still there. `from` is the loaded module to use. */
async function leave(
  roots: Awaited<ReturnType<typeof places>>['roots'], owners?: FolderOwners, from = { forgetScope, ForgetIncomplete },
): Promise<readonly string[]> {
  try {
    await from.forgetScope(key, roots, owners);
    return [];
  } catch (problem) {
    if (!(problem instanceof from.ForgetIncomplete)) throw problem;
    return problem.kept;
  }
}

describe('leaving a workspace', () => {
  it('leaving keeps the transcripts of a project in another folder', async () => {
    const { roots, outside } = await linkedWork();
    const theirs = await transcript(roots.projectsRoot, outside);
    await leave(roots);
    expect(await exists(theirs)).toBe(true);
  });

  it('leaving lists a working folder that is a link, and keeps it', async () => {
    const { roots, work, outside } = await linkedWork();
    expect(await leave(roots)).toEqual([work]);
    expect(await isLink(work)).toBe(true);
    expect(await exists(join(outside, 'plan.md'))).toBe(true);
  });

  it('leaving deletes the other places also when the working folder stays', async () => {
    const { roots, paths, work } = await linkedWork();
    const own = await transcript(roots.projectsRoot, work);
    await mkdir(paths.root, { recursive: true });
    await writeFile(paths.sessions, '{}');
    await leave(roots);
    expect([await exists(own), await exists(paths.root)]).toEqual([false, false]);
  });

  it('leaving lists a link together with a place that cannot be deleted', async () => {
    const { roots, work } = await linkedWork();
    // A file where the projects folder should be: on Linux and macOS, deleting below it fails, also for root.
    await writeFile(roots.projectsRoot, '');
    expect(await leave(roots)).toEqual([join(roots.projectsRoot, projectFolderName(work)), work]);
  });

  it('leaving lists the folder around the working folder when it is a link, and keeps what is in it', async () => {
    const { roots, place } = await linkedAround();
    const file = join(place, 'notes.md');
    await writeFile(file, 'x');
    const kept = await leave(roots);
    expect(await exists(file)).toBe(true);
    expect(kept).toEqual([roots.workRoot]);
    expect(await isLink(roots.workRoot)).toBe(true);
  });

  it('leaving keeps the transcripts of another folder with the same name', async () => {
    const { roots, place } = await linkedAround();
    const theirs = await transcript(roots.projectsRoot, place);
    await leave(roots);
    expect(await exists(theirs)).toBe(true);
  });

  it('leaving lists a file with the name of the working folder, and keeps it', async () => {
    const { roots, work } = await places();
    await mkdir(roots.workRoot, { recursive: true });
    await writeFile(work, 'x');
    expect(await leave(roots)).toEqual([work]);
    expect((await lstat(work)).isFile()).toBe(true);
  });

  it('leaving lists nothing when the folder around the working folder is empty or does not exist', async () => {
    const { roots } = await places();
    expect(await exists(dirname(roots.workRoot))).toBe(false);
    expect(await leave(roots)).toEqual([]);
    await mkdir(roots.workRoot, { recursive: true });
    expect(await leave(roots)).toEqual([]);
  });

  it('leaving deletes the working folder and the transcripts under its real path when both folders are real', async () => {
    const { roots, work, place } = await otherRealPath();
    const own = await transcript(roots.projectsRoot, place);
    expect(await leave(roots)).toEqual([]);
    expect([await exists(own), await exists(work)]).toEqual([false, false]);
  });

  it('leaving lists the folder around the working folder when it cannot be looked at', async () => {
    const { roots } = await places();
    // A file where the folder above it should be: on Linux and macOS, looking below it fails, also for root.
    await writeFile(dirname(roots.workRoot), 'x');
    // Without a number, so that only the check for real folders answers.
    expect(await leave(roots, noNumber)).toEqual([roots.workRoot]);
  });

  it('leaving keeps two real folders and lists the outer one when its owner number is not that of this user', async () => {
    const { roots, paths, notes, own } = await realWork();
    expect(await leave(roots, notOwn(roots.workRoot))).toEqual([roots.workRoot]);
    expect(await exists(notes)).toBe(true);
    expect([await exists(own), await exists(paths.root)]).toEqual([false, false]);
  });

  it('leaving keeps two real folders and lists the inner one when only its owner number is not that of this user', async () => {
    const { roots, paths, work, notes, own } = await realWork();
    expect(await leave(roots, notOwn(work))).toEqual([work]);
    expect(await exists(notes)).toBe(true);
    expect([await exists(own), await exists(paths.root)]).toEqual([false, false]);
  });

  it('leaving keeps two real folders and lists the outer one when its owner number cannot be read', async () => {
    const { roots, notes } = await realWork();
    const refused = Object.assign(new Error('not readable'), { code: 'EACCES' });
    const of = (path: string) => (path === roots.workRoot ? Promise.reject(refused) : Promise.resolve(501));
    expect(await leave(roots, { own: 501, of })).toEqual([roots.workRoot]);
    expect(await exists(notes)).toBe(true);
  });

  it('leaving deletes the working folder of this user also when both folders have mode 0777', async () => {
    const { roots, paths, work, own } = await realWork();
    for (const folder of [roots.workRoot, work]) {
      await chmod(folder, 0o777);
      expect((await stat(folder)).mode & 0o777).toBe(0o777);
    }
    expect(await leave(roots)).toEqual([]);
    expect([await exists(work), await exists(own), await exists(paths.root)]).toEqual([false, false, false]);
  });

  it('leaving deletes a real working folder also on a system without user numbers', async () => {
    const { roots, work } = await realWork();
    expect(await leave(roots, noNumber)).toEqual([]);
    expect(await exists(work)).toBe(false);
  });

  it('leaving lists a link also on a system without user numbers, and keeps it', async () => {
    const { roots, work, outside } = await linkedWork();
    expect(await leave(roots, noNumber)).toEqual([work]);
    expect(await isLink(work)).toBe(true);
    expect(await exists(join(outside, 'plan.md'))).toBe(true);
  });

  it('leaving lists a link in place of the working folder, whoever owns the folder around it', async () => {
    const { roots, work } = await linkedWork();
    expect(await leave(roots, notOwn(roots.workRoot))).toEqual([work]);
    expect(await isLink(work)).toBe(true);
  });

  it('leaving compares the owner number the system gives for a folder with the one it gave for this user', async () => {
    const { roots, notes } = await realWork();
    const number = (await lstat(roots.workRoot)).uid;
    expect(process.getuid?.()).toBe(number);
    const getuid = vi.spyOn(process, 'getuid').mockReturnValue(number + 1);
    try {
      // The module asks for the number when it loads, so it is loaded again, with its own ForgetIncomplete.
      vi.resetModules();
      expect(await leave(roots, undefined, await import('../src/local-scope.ts'))).toEqual([roots.workRoot]);
    } finally {
      // Restored once forgetScope has returned, so that everything it asks gets the same number.
      getuid.mockRestore();
      vi.resetModules();
    }
    expect(await exists(notes)).toBe(true);
  });
});

describe('dropping old transcripts', () => {
  it('dropping old transcripts keeps those of a project in another folder', async () => {
    const { roots, work, outside } = await linkedWork();
    const own = await transcript(roots.projectsRoot, work);
    const theirs = await transcript(roots.projectsRoot, outside);
    const removed = await pruneTranscripts(work, 90, roots.projectsRoot, december);
    expect(await exists(theirs)).toBe(true);
    // The one of the key itself is old too, and is gone.
    expect([await exists(own), removed]).toEqual([false, 1]);
  });

  it('dropping old transcripts in the settings folder of the key keeps those of a project in another folder', async () => {
    const { roots: { dataRoot, workRoot }, paths, work, outside } = await linkedWork();
    const projects = join(paths.configDir, 'projects');
    const own = await transcript(projects, work);
    const theirs = await transcript(projects, outside);
    await pruneScope({ key }, 90, { dataRoot, workRoot, scopedConfig: true }, december);
    expect(await exists(theirs)).toBe(true);
    expect(await exists(own)).toBe(false);
  });

  it('dropping old transcripts finds those under the real path of the working folder when both folders are real', async () => {
    const { roots, work, place } = await otherRealPath();
    const own = await transcript(roots.projectsRoot, place);
    const removed = await pruneTranscripts(work, 90, roots.projectsRoot, december);
    expect([await exists(own), removed]).toEqual([false, 1]);
  });
});
