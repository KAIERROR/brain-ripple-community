import { chmod, lstat, mkdir, mkdtemp, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  defaultProjectsRoot, ForgetIncomplete, forgetScope, projectFolderName, pruneScope, pruneTranscripts, scopePaths,
  type FolderOwners,
} from '../src/local-scope.ts';
import { plainDisk } from './plain-disk.ts';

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

/** What a transcripts folder may hold: an old transcript, the folder of the same session, and a transcript of this month. */
async function transcriptsIn(folder: string) {
  const files = [join(folder, 'ses_1.jsonl'), join(folder, 'ses_1', 'agent.jsonl'), join(folder, 'ses_2.jsonl')] as const;
  await mkdir(join(folder, 'ses_1'), { recursive: true });
  for (const file of files) await writeFile(file, '{}');
  await utimes(files[0], january, january);
  await utimes(files[2], new Date(december), new Date(december));
  expect(await there(files)).toEqual(allThere);
  return files;
}
const there = (files: readonly string[]) => Promise.all(files.map(exists));
const allThere = [true, true, true];
/** The old transcript and its folder are gone, the other transcript is not. */
const oldOnesGone = [false, false, true];

/** Makes `link` a link to `target`, a folder with the three files of transcriptsIn. */
async function linkedTranscripts(link: string, target: string) {
  const files = await transcriptsIn(target);
  await mkdir(dirname(link), { recursive: true });
  await symlink(target, link);
  expect([await stillLink(link), await realpath(link)]).toEqual([true, target]);
  return files;
}
/** False also when nothing is at `path` any more. */
const stillLink = (path: string) => isLink(path).catch(() => false);

/** The same folders as `made`, now with a file in the working folder and one in the data folder of the key. */
async function filled<T extends Awaited<ReturnType<typeof places>>>(made: T) {
  await mkdir(made.work, { recursive: true });
  await writeFile(join(made.work, 'notes.md'), 'x');
  await mkdir(made.paths.root, { recursive: true });
  await writeFile(made.paths.sessions, '{}');
  const own = [made.work, made.paths.root];
  expect(await there(own)).toEqual([true, true]);
  return { ...made, own };
}

/** Runs `run` and returns what it gives, and each line it writes as a warning. */
async function warned<T>(run: () => Promise<T>) {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const result = await run();
    return { result, lines: warn.mock.calls.map(line => line.map(String).join(' ')) };
  } finally {
    warn.mockRestore();
  }
}
/** The whole line for a transcripts folder that is skipped: where to look, and the name of the working folder. */
const skippedLine = (place: string, name: string) => `[bridge] 舊對話紀錄沒有清，已跳過。${place} 裡結尾是 ${name} 的項目中，`
  + '有一個不是一般資料夾（可能是捷徑或檔案），或是看不了。請先查看，不要直接刪。';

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

  /** The folder with the copies that a stopped Bridge left, and what leaving takes the locks off. */
  async function leftCopies() {
    const { base, roots, paths } = await places();
    const bases = join(paths.root, 'version-bases');
    await mkdir(join(bases, 'left'), { recursive: true });
    const unlocked: string[] = [];
    const disk = plainDisk({ unlock: (path) => { unlocked.push(path); return Promise.resolve(); } });
    return { base, bases, unlocked, forget: () => forgetScope(key, roots, undefined, disk) };
  }

  it('leaving takes the locks off the copies that were left behind', async () => {
    const { bases, unlocked, forget } = await leftCopies();
    await forget();
    expect(unlocked).toEqual([bases]);
  });

  it.each([0, 1, 2])('leaving takes no locks off where a link leads (case %i)', async (up) => {
    const { base, bases, unlocked, forget } = await leftCopies();
    let place = bases;
    for (let at = 0; at < up; at += 1) place = dirname(place);
    await rename(place, join(base, 'elsewhere'));
    await symlink(join(base, 'elsewhere'), place);
    await forget();
    expect(unlocked).toEqual([]);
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

  it('leaving keeps a link in place of the transcripts folder, and lists the link', async () => {
    const { base, roots, work, own } = await filled(await places());
    const link = join(roots.projectsRoot, projectFolderName(work));
    const elsewhere = await linkedTranscripts(link, join(base, 'elsewhere'));
    const kept = await leave(roots);
    expect(await there(elsewhere)).toEqual(allThere);
    expect(await stillLink(link)).toBe(true);
    expect(kept).toEqual([link]);
    expect(await there(own)).toEqual([false, false]);
  });

  it('leaving a second time lists the link in place of the transcripts folder again', async () => {
    const { base, roots, work, paths } = await filled(await places());
    const link = join(roots.projectsRoot, projectFolderName(work));
    const elsewhere = await linkedTranscripts(link, join(base, 'elsewhere'));
    expect([await leave(roots), await exists(paths.root)]).toEqual([[link], false]);
    expect(await leave(roots)).toEqual([link]);
    expect(await stillLink(link)).toBe(true);
    expect(await there(elsewhere)).toEqual(allThere);
  });

  it('leaving lists nothing any more after the person removed the link in place of the transcripts folder', async () => {
    const { base, roots, work } = await filled(await places());
    const link = join(roots.projectsRoot, projectFolderName(work));
    const elsewhere = await linkedTranscripts(link, join(base, 'elsewhere'));
    expect(await leave(roots)).toEqual([link]);
    await rm(link);
    expect(await leave(roots)).toEqual([]);
    expect(await there(elsewhere)).toEqual(allThere);
  });

  it('leaving keeps and lists only the link when just the transcripts folder under the real path is one', async () => {
    const { base, roots, work, place } = await filled(await otherRealPath());
    const link = join(roots.projectsRoot, projectFolderName(place));
    const real = join(roots.projectsRoot, projectFolderName(work));
    const elsewhere = await linkedTranscripts(link, join(base, 'elsewhere'));
    await transcriptsIn(real);
    const kept = await leave(roots);
    expect(await there(elsewhere)).toEqual(allThere);
    expect(await stillLink(link)).toBe(true);
    expect(kept).toEqual([link]);
    expect(await exists(real)).toBe(false);
    expect(await leave(roots)).toEqual([link]);
  });

  it('leaving keeps and lists only the link when just the transcripts folder under the path as written is one', async () => {
    const { base, roots, work, place } = await filled(await otherRealPath());
    const link = join(roots.projectsRoot, projectFolderName(work));
    const real = join(roots.projectsRoot, projectFolderName(place));
    const elsewhere = await linkedTranscripts(link, join(base, 'elsewhere'));
    await transcriptsIn(real);
    const kept = await leave(roots);
    expect(await there(elsewhere)).toEqual(allThere);
    expect(await stillLink(link)).toBe(true);
    expect(kept).toEqual([link]);
    expect(await exists(real)).toBe(false);
    expect(await leave(roots)).toEqual([link]);
  });

  it('leaving keeps two links in place of the transcripts folders, and lists the one under the path as written first', async () => {
    const { base, roots, work, place } = await filled(await otherRealPath());
    const links = [work, place].map(path => join(roots.projectsRoot, projectFolderName(path)));
    const first = await linkedTranscripts(links[0] ?? '', join(base, 'elsewhere'));
    const second = await linkedTranscripts(links[1] ?? '', join(base, 'elsewhere-too'));
    const kept = await leave(roots);
    expect([await there(first), await there(second)]).toEqual([allThere, allThere]);
    expect(kept).toEqual(links);
  });

  it('leaving deletes both transcripts folders of the key when they are real, and no others', async () => {
    const { base, roots, work, place } = await filled(await otherRealPath());
    const folders = [work, place].map(path => join(roots.projectsRoot, projectFolderName(path)));
    for (const folder of folders) await transcriptsIn(folder);
    const other = await transcript(roots.projectsRoot, join(base, 'other'));
    expect(await leave(roots)).toEqual([]);
    expect(await there(folders)).toEqual([false, false]);
    expect(await exists(other)).toBe(true);
  });

  it('leaving deletes a file in place of the transcripts folder, and does not list it', async () => {
    const { roots, work } = await filled(await places());
    const file = join(roots.projectsRoot, projectFolderName(work));
    await mkdir(roots.projectsRoot, { recursive: true });
    await writeFile(file, 'x');
    expect(await exists(file)).toBe(true);
    expect(await leave(roots)).toEqual([]);
    expect(await exists(file)).toBe(false);
  });

  it('leaving still deletes a real transcripts folder when all transcripts are kept behind a link', async () => {
    const { base, roots, work } = await filled(await places());
    const elsewhere = join(base, 'elsewhere');
    const folder = join(elsewhere, projectFolderName(work));
    await transcriptsIn(folder);
    await symlink(elsewhere, roots.projectsRoot);
    expect(await isLink(roots.projectsRoot)).toBe(true);
    expect(await leave(roots)).toEqual([]);
    expect(await exists(folder)).toBe(false);
    expect(await stillLink(roots.projectsRoot)).toBe(true);
  });

  it('leaving removes a link in place of the data folder of the key, and does not list it', async () => {
    const { base, roots, paths } = await places();
    const target = join(base, 'elsewhere');
    await mkdir(target);
    await writeFile(join(target, 'sessions.json'), '{}');
    await mkdir(dirname(paths.root), { recursive: true });
    await symlink(target, paths.root);
    expect([await isLink(paths.root), await exists(paths.sessions)]).toEqual([true, true]);
    expect(await leave(roots)).toEqual([]);
    expect(await stillLink(paths.root)).toBe(false);
    expect(await exists(join(target, 'sessions.json'))).toBe(true);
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

  it('dropping old transcripts leaves a link under the path as written alone, and still cleans the folder under the real path', async () => {
    const { base, roots, work, place } = await otherRealPath();
    const link = join(roots.projectsRoot, projectFolderName(work));
    const elsewhere = await linkedTranscripts(link, join(base, 'elsewhere'));
    const own = await transcriptsIn(join(roots.projectsRoot, projectFolderName(place)));
    const { result } = await warned(() => pruneTranscripts(work, 90, roots.projectsRoot, december));
    expect(await there(elsewhere)).toEqual(allThere);
    expect(await stillLink(link)).toBe(true);
    expect(await there(own)).toEqual(oldOnesGone);
    expect(result).toBe(1);
  });

  it('dropping old transcripts leaves a link under the real path alone, and does not tell that path', async () => {
    const { base, roots, work, place } = await otherRealPath();
    const elsewhere = await linkedTranscripts(join(roots.projectsRoot, projectFolderName(place)), join(base, 'elsewhere'));
    const own = await transcriptsIn(join(roots.projectsRoot, projectFolderName(work)));
    const { lines } = await warned(() => pruneTranscripts(work, 90, roots.projectsRoot, december));
    expect(await there(elsewhere)).toEqual(allThere);
    expect(await there(own)).toEqual(oldOnesGone);
    expect(lines.join('\n')).not.toContain(projectFolderName(place));
    expect(lines).toHaveLength(1);
  });

  it('dropping old transcripts in the settings folder of the key does not follow a link', async () => {
    const { base, roots: { dataRoot, workRoot }, paths, work } = await places();
    const elsewhere = await linkedTranscripts(join(paths.configDir, 'projects', projectFolderName(work)), join(base, 'elsewhere'));
    await warned(() => pruneScope({ key }, 90, { dataRoot, workRoot, scopedConfig: true }, december));
    expect(await there(elsewhere)).toEqual(allThere);
  });

  it('dropping old transcripts in the default folder does not follow a link', async () => {
    const { base, roots: { dataRoot, workRoot }, work } = await places();
    expect(defaultProjectsRoot()).toBe(join(dir, 'home', '.claude', 'projects'));
    const elsewhere = await linkedTranscripts(join(defaultProjectsRoot(), projectFolderName(work)), join(base, 'elsewhere'));
    await warned(() => pruneScope({ key }, 90, { dataRoot, workRoot }, december));
    expect(await there(elsewhere)).toEqual(allThere);
  });

  it('dropping old transcripts says in one line that a folder was skipped and where to look, not what a link points to', async () => {
    const skipped = async (scopedConfig: boolean) => {
      const { base, roots: { dataRoot, workRoot }, paths, work } = await places();
      const projects = scopedConfig ? join(paths.configDir, 'projects') : defaultProjectsRoot();
      const target = join(base, 'elsewhere');
      await linkedTranscripts(join(projects, projectFolderName(work)), target);
      const { lines } = await warned(() => pruneScope({ key }, 90, { dataRoot, workRoot, scopedConfig }, december));
      expect(lines.join('\n')).not.toContain(target);
      expect(lines).toHaveLength(1);
      return { line: lines[0], name: basename(work) };
    };
    const byDefault = await skipped(false);
    expect(byDefault.name).toMatch(/^[0-9a-f]{32}$/);
    expect(byDefault.line).toBe(skippedLine('~/.claude/projects', byDefault.name));
    const own = await skipped(true);
    expect(own.line).toBe(skippedLine(`~/.brain-ripple/scopes/${own.name}/claude/projects`, own.name));
  });

  it('dropping old transcripts says nothing when both folders are real', async () => {
    const { roots, work, place } = await otherRealPath();
    const written = await transcriptsIn(join(roots.projectsRoot, projectFolderName(work)));
    const real = await transcriptsIn(join(roots.projectsRoot, projectFolderName(place)));
    const { lines } = await warned(() => pruneTranscripts(work, 90, roots.projectsRoot, december));
    expect([await there(written), await there(real)]).toEqual([oldOnesGone, oldOnesGone]);
    expect(lines).toEqual([]);
  });

  it('dropping old transcripts says nothing when there never were any', async () => {
    const { roots, work } = await places();
    expect(await exists(roots.projectsRoot)).toBe(false);
    const { lines } = await warned(() => pruneTranscripts(work, 90, roots.projectsRoot, december));
    expect(lines).toEqual([]);
  });

  it('dropping old transcripts keeps a file in place of the folder, and says so', async () => {
    const { roots, work } = await places();
    const file = join(roots.projectsRoot, projectFolderName(work));
    await mkdir(roots.projectsRoot, { recursive: true });
    await writeFile(file, 'x');
    const { lines } = await warned(() => pruneTranscripts(work, 90, roots.projectsRoot, december));
    expect(await exists(file)).toBe(true);
    expect(lines).toEqual([skippedLine(`~/.brain-ripple/scopes/${basename(work)}/claude/projects`, basename(work))]);
  });

  it('dropping old transcripts goes on when the folder cannot be looked at, and says so', async () => {
    const { roots, work } = await places();
    // A file where the projects folder should be: on Linux and macOS, looking below it fails, also for root.
    await writeFile(roots.projectsRoot, 'x');
    const { lines } = await warned(() => expect(pruneTranscripts(work, 90, roots.projectsRoot, december)).resolves.toBe(0));
    expect(lines).toEqual([skippedLine(`~/.brain-ripple/scopes/${basename(work)}/claude/projects`, basename(work))]);
  });

  it('dropping old transcripts leaves two links alone, and says so for each', async () => {
    const { base, roots, work, place } = await otherRealPath();
    const first = await linkedTranscripts(join(roots.projectsRoot, projectFolderName(work)), join(base, 'elsewhere'));
    const second = await linkedTranscripts(join(roots.projectsRoot, projectFolderName(place)), join(base, 'elsewhere-too'));
    const { lines } = await warned(() => pruneTranscripts(work, 90, roots.projectsRoot, december));
    expect([await there(first), await there(second)]).toEqual([allThere, allThere]);
    expect(lines).toHaveLength(2);
  });

  it('dropping old transcripts still cleans a real folder when all transcripts are kept behind a link', async () => {
    const { base, roots, work } = await places();
    const elsewhere = join(base, 'elsewhere');
    const own = await transcriptsIn(join(elsewhere, projectFolderName(work)));
    await symlink(elsewhere, roots.projectsRoot);
    expect(await isLink(roots.projectsRoot)).toBe(true);
    const { lines } = await warned(() => pruneTranscripts(work, 90, roots.projectsRoot, december));
    expect(await there(own)).toEqual(oldOnesGone);
    expect(lines).toEqual([]);
  });

  it.each(['.jsonl', '..jsonl', '...jsonl'])('dropping old transcripts deletes only the own folder of a transcript named %s', async name => {
    const { base, roots, work } = await places();
    const folder = join(roots.projectsRoot, projectFolderName(work));
    const old = join(folder, name);
    const recent = join(folder, 'ses_2.jsonl');
    const other = join(roots.projectsRoot, 'other-project', 'ses_3.jsonl');
    for (const file of [old, recent, other]) {
      expect(file.startsWith(join(base, 'projects'))).toBe(true);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, '{}');
    }
    await utimes(old, january, january);
    await utimes(recent, new Date(december), new Date(december));
    expect(await there([other, recent, old])).toEqual([true, true, true]);
    await pruneTranscripts(work, 90, roots.projectsRoot, december);
    expect(await there([other, recent, old])).toEqual([true, true, false]);
  });
});
