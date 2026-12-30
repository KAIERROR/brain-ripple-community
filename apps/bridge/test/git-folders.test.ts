// The folders git keeps its data in, in the task folder and in the authorized folders: which names no tool writes there,
// and when a folder is read only because they cannot be told.
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { claudeOptions, permissionHook } from '../src/claude.ts';
import type { FolderLogNote, StoredFolder } from '../src/folders.ts';
import { gitdirOf, withoutLineEnd } from '../src/git-data.ts';
import { sessionStore, unlimited } from '../src/local-scope.ts';
import { checkLinks, closedThisRun, gitFoldersMax } from '../src/protected-links.ts';
import type { LinkCheck } from '../src/protected-links.ts';
import { entry, fill } from './linked-folders.ts';
import { task, tools } from './task-folder-runs.ts';

/** What says where git finds its settings and hooks, or what a remote is. Written out here: a name less is a red test. */
const names = ['hooks', 'config', 'config.worktree', 'info', 'commondir', 'remotes', 'branches'];

let base = '';
let cwd = '';
let a = '';
let b = '';
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'bridge-git-folders-')));
  [cwd, a, b] = [join(base, 'cwd'), join(base, 'a'), join(base, 'b')];
  for (const folder of [cwd, a, b]) await mkdir(folder);
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const lookAt = (...list: readonly StoredFolder[]) => checkLinks({ cwd, folders: { list, agent: 'staff' } });
/** The folders of which every one of `names` is listed, each by its path in `root`. */
const listed = (links: LinkCheck, root: string, ...folders: string[]) =>
  folders.filter(folder => names.every(name => links.git.includes(join(root, folder, name))));
/** A whole folder with git's data. */
const data = (folder: string) => [`${folder}/HEAD`, `${folder}/objects/`, `${folder}/refs/`];

const run = (list: readonly StoredFolder[], links: LinkCheck | undefined, notes: FolderLogNote[] = []) => ({
  model: '', cwd, task: task(), tools: tools(), links, sandbox: { available: true, reason: '' },
  local: { key: 'k', conversationId: 'msg_1', sessions: sessionStore(join(base, 's.json')), limits: unlimited, projectsRoot: join(base, 'p'),
    folders: { list, agent: 'staff' as const, versions: join(base, 'versions'), current: () => Promise.resolve(list),
      log: (note: FolderLogNote) => Promise.resolve(void notes.push(note)) } },
});
/** 'allow', or the reason in the folders' log (in the task folder there is none: 'deny'). */
async function writing(path: string, list: readonly StoredFolder[], links?: LinkCheck) {
  const notes: FolderLogNote[] = [];
  const answer = await permissionHook(run(list, links, notes))({ hook_event_name: 'PreToolUse', tool_name: 'Write',
    tool_input: { file_path: path, content: 'X' } } as never, undefined, { signal: new AbortController().signal }) as {
    hookSpecificOutput: { permissionDecision: string } };
  const decision = answer.hookSpecificOutput.permissionDecision;
  return decision === 'allow' ? decision : notes.at(-1)?.reason ?? decision;
}

describe('which folders hold git data', () => {
  it('something named .git: the names are listed by their full path, there already or not', async () => {
    await fill(a, '.git/HEAD', 'sub/.git/hooks/x', 'sub/deep/.git/');
    const links = await lookAt(entry(a));
    expect(listed(links, a, '.git', 'sub/.git', 'sub/deep/.git')).toEqual(['.git', 'sub/.git', 'sub/deep/.git']);
    expect(links).toMatchObject({ closed: [], notices: [] });
  });

  it('a whole one with any name, and none that is not whole', async () => {
    await fill(a, ...data('store'), 'tree/HEAD', { 'tree/commondir': '../store\n' }, 'notes/HEAD', 'half/HEAD', 'half/objects/', 'headless/objects/', 'headless/refs/');
    const links = await lookAt(entry(a));
    expect(listed(links, a, 'store', 'tree', 'notes', 'half', 'headless')).toEqual(['store', 'tree']);
    expect(links.git.filter(path => /notes|half|headless/.test(path))).toEqual([]);
  });

  it('what is below objects in one with another name counts as well', async () => {
    await fill(a, ...data('store'), 'notes/', ['store/objects/x/.claude', '../../../notes'], 'store/objects/y/.git/HEAD');
    const links = await lookAt(entry(a));
    expect(links).toMatchObject({ places: [join(a, 'notes')], closed: [], notices: [] });
    expect(listed(links, a, 'store', 'store/objects/y/.git')).toEqual(['store', 'store/objects/y/.git']);
  });

  it('the authorized folder itself', async () => {
    await fill(a, 'HEAD', 'objects/', 'refs/');
    expect(listed(await lookAt(entry(a)), a, '')).toEqual(['']);
  });

  it('submodules at any depth, and the data of a work tree', async () => {
    const folders = ['.git/modules/vendor/lib', '.git/modules/vendor/lib/modules/deep', '.git/worktrees/w'];
    await fill(a, ...data('.git'), ...data('.git/modules/vendor/lib'), ...data('.git/modules/vendor/lib/modules/deep'),
      '.git/worktrees/w/HEAD', { '.git/worktrees/w/commondir': '../..\n' });
    const links = await lookAt(entry(a));
    expect(listed(links, a, ...folders)).toEqual(folders);
    expect(links.closed).toEqual([]);
  });

  it('where a .git file leads, also in another folder, and the file itself', async () => {
    // Not whole, so nothing but the file says what they are.
    await fill(a, 'data/HEAD', { 'sub/.git': 'gitdir: ../data\n', 'next/.git': `gitdir: ${join(b, 'data')}` });
    await fill(b, 'data/HEAD');
    const list = [entry(a), entry(b)];
    const links = await lookAt(...list);
    expect(listed(links, a, 'data')).toEqual(['data']);
    expect(listed(links, b, 'data')).toEqual(['data']);
    expect(links.git).toEqual(expect.arrayContaining([join(a, 'sub/.git'), join(a, 'next/.git')]));
    expect(links).toMatchObject({ closed: [], notices: [] });
    // File tools as well.
    expect(await writing(join(a, 'data/hooks/x'), list)).toBe('allow');
    expect(await writing(join(a, 'data/hooks/x'), list, links)).toBe('protected metadata');
    expect(await writing(join(a, 'data/other'), list, links)).toBe('allow');
  });

  it('where commondir leads', async () => {
    await fill(a, 'tree/HEAD', { 'tree/commondir': '../shared\n' }, 'shared/HEAD');
    const links = await lookAt(entry(a));
    expect(listed(links, a, 'tree', 'shared')).toEqual(['tree', 'shared']);
    expect(links.closed).toEqual([]);
  });

  it('a place outside every folder is not listed, there or not', async () => {
    await fill(base, 'outside/HEAD');
    await fill(a, { 'sub/.git': `gitdir: ${join(base, 'outside')}`, 'gone/.git': `gitdir: ${join(base, 'none')}` });
    const links = await lookAt(entry(a));
    expect(links.git.filter(path => path.startsWith(join(base, 'outside')) || path.startsWith(join(base, 'none')))).toEqual([]);
    expect(links).toMatchObject({ closed: [], notices: [] });
  });

  it('a link with one of the names, in a folder with any name: where it leads is protected', async () => {
    await fill(a, ...data('store'), 'scripts/x', ['store/hooks', '../scripts']);
    expect((await lookAt(entry(a))).places).toEqual([join(a, 'scripts')]);
  });

  it('commands get the list', async () => {
    await fill(a, ...data('store'));
    const list = [entry(a)];
    const denyWrite = async (links?: LinkCheck) => (await claudeOptions(run(list, links), new AbortController())).sandbox?.filesystem?.denyWrite;
    expect(await denyWrite()).not.toContain(join(a, 'store/hooks'));
    expect(await denyWrite(await lookAt(...list))).toEqual(expect.arrayContaining(names.map(name => join(a, 'store', name))));
  });

  it('more than one run can name: the folders are read only', async () => {
    for (let index = 0; index < gitFoldersMax; index += 1) await fill(a, `${String(index)}/.git/`);
    expect((await lookAt(entry(a))).closed).toEqual([]);
    await fill(a, 'one more/.git/');
    const links = await lookAt(entry(a));
    expect(links.closed).toEqual([a]);
    expect(links.notices).toEqual(['授權的資料夾這次沒檢查完，所以都只能看，不能改。撤銷用不到的授權後再交辦一次；還是一樣，請找公司的技術人員。']);
  });
});

describe('where git data is cannot be told', () => {
  it.each([
    ['nothing is there yet', { 'sub/.git': 'gitdir: ../none' }],
    ['the way goes through a link', ['real/HEAD', ['link', 'real'], { 'sub/.git': 'gitdir: ../link' }]],
    ['the way goes into a folder and out of it again', ['real/HEAD', 'pkg/', { 'sub/.git': 'gitdir: ../pkg/../real' }]],
    ['the file is too long', ['real/HEAD', { 'sub/.git': `gitdir: ../real${'\n'.repeat(1_000_001)}` }]],
    ['the path in the file is too long', ['real/HEAD', { 'sub/.git': `gitdir: ${'./'.repeat(2100)}../real` }]],
  ])('%s: the folder is read only, and the one next to it is not', async (_, items) => {
    await fill(a, ...Array.isArray(items) ? items as Parameters<typeof fill>[1][] : [items as Record<string, string>]);
    const list = [entry(a), entry(b)];
    const links = await lookAt(...list);
    expect(links.closed).toEqual([a]);
    expect(links.notices).toEqual(['資料夾「a」這次只能看，不能改：`sub/.git` 指到的 git 資料位置沒辦法確認。'
      + '改成直接指到真的位置，或把 `sub` 移到這個資料夾外面，就能改了。']);
    expect(await writing(join(a, 'x'), list, links)).toBe(closedThisRun);
    expect(await writing(join(b, 'x'), list, links)).toBe('allow');
  });

  it('a long run of line ends before the last letter is read in under a second', () => {
    const path = '\n'.repeat(40_000) + 'x';
    const started = performance.now();
    expect(gitdirOf(`gitdir: ${path}\r\n`)?.length).toBe(path.length);
    expect(withoutLineEnd(path).length).toBe(path.length);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('commondir that leads nowhere counts too', async () => {
    await fill(a, 'tree/HEAD', { 'tree/commondir': '../none\n' });
    expect((await lookAt(entry(a))).closed).toEqual([a]);
  });

  it('a file at the top of the folder: there is nothing to move out', async () => {
    await fill(a, { '.git': 'gitdir: none' });
    expect((await lookAt(entry(a))).notices).toEqual(['資料夾「a」這次只能看，不能改：裡面的 `.git` 指到的 git 資料位置沒辦法確認。改成直接指到真的位置，就能改了。']);
  });

  it('a place in another folder: that one is read only', async () => {
    await fill(a, { 'sub/.git': `gitdir: ${join(b, 'none')}` });
    const links = await lookAt(entry(a), entry(b));
    expect(links.closed).toEqual([b]);
    expect(links.notices).toEqual(['資料夾「b」這次只能看，不能改：資料夾「a」裡的 `sub/.git` 指到的 git 資料位置沒辦法確認。改成直接指到真的位置，就能改了。']);
  });

  it.each([
    ['a place where any command can write', () => '/tmp/claude/none'],
    ['a place in the task folder', () => join(cwd, 'none')],
  ])('%s: no run', async (_, place) => {
    await fill(a, { 'sub/.git': `gitdir: ${place()}` });
    expect((await lookAt(entry(a))).refusal).toBe('跑本機工作的 Mac 上，`a/sub/.git` 指到的 git 資料放在暫存位置，或路徑經過工作資料夾，'
      + '所以本機工作沒有開始。改指到這兩處以外的固定位置，再交辦一次。');
  });

  it('a place in another spelling: no run, and the sentence is another', async () => {
    await fill(a, { 'sub/.git': 'gitdir: /.nofollow/Users/x' });
    expect((await lookAt(entry(a))).refusal)
      .toBe('跑本機工作的 Mac 上，沒辦法確認 `a/sub/.git` 指到的 git 資料在哪裡，所以本機工作沒有開始。'
        + '把指過去的路徑改成平常的寫法（例如 `/Users/…` 開頭，不是 `/System/Volumes/Data/…`），再交辦一次。');
  });

  it.each([
    ['nothing is there', '../none'],
    ['a place where any command can write', '/tmp/claude/none'],
    ['a place in another spelling', '/.nofollow/Users/x'],
  ])('in the task folder, %s: no run', async (_, place) => {
    await fill(cwd, { 'sub/.git': `gitdir: ${place}` });
    expect((await lookAt()).refusal).toBe('跑本機工作的 Mac 上，沒辦法確認 `sub/.git` 指到的 git 資料在哪裡，所以本機工作沒有開始。'
      + '先看過 `sub` 是不是你要的東西，把它改指到固定位置（不是暫存資料夾，路徑用 `/Users/…` 這類平常寫法），或把它移出工作資料夾，再交辦一次。');
  });

  it('at the top of the task folder: there is nothing to move out', async () => {
    await fill(cwd, { '.git': 'gitdir: none' });
    expect((await lookAt()).refusal).toBe('跑本機工作的 Mac 上，沒辦法確認 `.git` 指到的 git 資料在哪裡，所以本機工作沒有開始。'
      + '把 `.git` 改指到固定位置（不是暫存資料夾，路徑用 `/Users/…` 這類平常寫法），再交辦一次。');
  });
});

describe('submodules', () => {
  const lib = '[submodule "vendor/lib"]\n\tpath = vendor/lib\n';
  const notCloned = (name: string) => `資料夾「a」這次只能看，不能改：git 子模組 \`${name}\` 還沒抓下來。`
    + '到用它的專案跑 `git submodule update --init --recursive`，就能改了。';
  const old = (name: string) => `資料夾「a」這次只能看，不能改：git 子模組 \`${name}\` 資料不完整，看不到專案在用它，設定卻還記著。確定不用了，`;
  const command = (name: string) => `在這個專案跑 \`git config --remove-section submodule.${name}\`，就能改了；還在用請找技術人員。`;
  const noCommand = '把 git 設定裡這個子模組那一段刪掉';
  const oldInTask = (name: string) => `跑本機工作的 Mac 上，工作資料夾的子模組 \`${name}\` 資料不完整，看不到專案在用它，設定卻還記著，所以本機工作沒有開始。確定不用了，`;

  it('none cloned yet: only the folder for them is listed', async () => {
    await fill(a, ...data('.git'), { '.gitmodules': lib });
    const links = await lookAt(entry(a));
    expect(links.git).toContain(join(a, '.git/modules'));
    expect(links).toMatchObject({ closed: [], notices: [] });
  });

  it('all cloned: the folder can be changed, and the one for submodules is not listed', async () => {
    await fill(a, ...data('.git'), ...data('.git/modules/vendor/lib'), { '.gitmodules': `# [submodule "no"]\n${lib}`, '.git/config': `[core]\n${lib}` });
    const links = await lookAt(entry(a));
    expect(links.git).not.toContain(join(a, '.git/modules'));
    expect(links).toMatchObject({ closed: [], notices: [] });
  });

  it.each([
    ['one is not cloned', { '.gitmodules': `${lib}[submodule "lib"]` }, [], 'lib'],
    ['one is there in part', { '.gitmodules': `${lib}[Submodule "lib"]` }, ['.git/modules/lib/hooks/'], 'lib'],
    ['one is named with escapes', { '.gitmodules': `${lib}[submodule "l\\"b"]` }, [], "l\"b"],
    ['one has a name that leads out', { '.gitmodules': `${lib}[submodule ".."]` }, [], '..'],
    ['one in a submodule is not cloned', { '.gitmodules': lib, 'vendor/lib/.git': 'gitdir: ../../.git/modules/vendor/lib',
      'vendor/lib/.gitmodules': '[submodule "deep"]' }, ['.git/modules/vendor/lib/modules/'], 'deep'],
    ['one that only a work tree names is not cloned', { 'w/.git': 'gitdir: ../.git/worktrees/w', 'w/.gitmodules': '[submodule "lib"]',
      '.git/worktrees/w/commondir': '../..' }, ['.git/worktrees/w/HEAD', '.git/worktrees/w/modules/'], 'lib'],
  ])('%s: the folder is read only', async (_, texts, more, name) => {
    await fill(a, ...data('.git'), ...data('.git/modules/vendor/lib'), texts, ...more);
    const links = await lookAt(entry(a));
    expect(links.closed).toEqual([a]);
    expect(links.notices).toEqual([notCloned(name)]);
  });

  it.each([
    ['the config', { '.git/config': '[submodule "lib"]\n\turl = x' }, []],
    ['the config, in the older form', { '.git/config': '[submodule.lib]\n\turl = x' }, []],
    ['the config that a work tree shares', { '.git/config': lib + '[submodule "lib"]', '.git/worktrees/w/commondir': '../..' },
      ['.git/worktrees/w/HEAD', ...data('.git/worktrees/w/modules/vendor/lib'), ...data('.git/modules/lib')]],
  ])('only %s names one that is not whole: the folder is read only, and the sentence is another', async (_, texts, more) => {
    await fill(a, ...data('.git'), ...data('.git/modules/vendor/lib'), texts, ...more);
    const links = await lookAt(entry(a));
    expect(links.closed).toEqual([a]);
    expect(links.notices).toEqual([old('lib') + command('lib')]);
  });

  it('a name of 40 characters: the command has all of it, also when the folder has a long name', async () => {
    const name = 'vendor/lib-1.x_'.padEnd(40, 'y');
    await fill(a, ...data('.git'), '.git/modules/', { '.git/config': `[submodule "${name}"]` });
    const [notice = ''] = (await lookAt(entry(a, 'read_write', '很長的名稱'.repeat(30)))).notices;
    expect(notice.endsWith(command(name))).toBe(true);
    expect(notice.length).toBeLessThanOrEqual(200);
  });

  it.each(['my lib', '$(x)', 'x;y', 'x&y', "x'y", '子模組', 'x'.repeat(41)])('no command to paste with the name %s', async (name) => {
    await fill(a, ...data('.git'), '.git/modules/', { '.git/config': `[submodule "${name}"]` });
    expect((await lookAt(entry(a))).notices).toEqual([old(name) + noCommand + '，就能改了；還在用請找技術人員。']);
    await fill(cwd, ...data('.git'), '.git/modules/', { '.git/config': `[submodule "${name}"]` });
    expect((await lookAt()).refusal).toBe(oldInTask(name) + noCommand + '再交辦；還在用請找技術人員。');
  });

  it('in the task folder, one is not cloned: no run, and the sentence says how to clone it', async () => {
    const text = '[submodule "lib"]';
    await fill(cwd, ...data('.git'), '.git/modules/', { '.gitmodules': text, '.git/config': text });
    expect((await lookAt()).refusal).toBe('跑本機工作的 Mac 上，工作資料夾裡的 git 子模組 `lib` 還沒抓下來，所以本機工作沒有開始。'
      + '到用它的專案跑 `git submodule update --init --recursive`，再交辦一次。');
  });

  it.each(['lib', 'vendor/lib-1.x_'.padEnd(40, 'y')])('in the task folder, only the config names one that is not whole: no run, and the command has all of %s', async (name) => {
    await fill(cwd, ...data('.git'), '.git/modules/', { '.git/config': `[submodule "${name}"]` });
    const { refusal = '' } = await lookAt();
    expect(refusal.endsWith(`確定不用了，跑 \`git config --remove-section submodule.${name}\` 再交辦；還在用請找技術人員。`)).toBe(true);
    if (name === 'lib') expect(refusal.startsWith(oldInTask(name))).toBe(true);
    expect(refusal.length).toBeLessThanOrEqual(200);
  });

  it('both name it: the sentence says how to clone it', async () => {
    const text = '[submodule "lib"]';
    await fill(a, ...data('.git/modules/sub'), '.git/modules/sub/modules/', { 'sub/.git': 'gitdir: ../.git/modules/sub', 'sub/.gitmodules': text, '.git/modules/sub/config': text });
    expect((await lookAt(entry(a))).notices).toEqual([notCloned('lib')]);
  });

  it('one with a name that is too long for a path: the folder is read only', async () => {
    await fill(a, ...data('.git'), ...data('.git/modules/lib'), { '.gitmodules': `[submodule "${'./'.repeat(2100)}lib"]` });
    expect((await lookAt(entry(a))).closed).toEqual([a]);
  });

  it('a link in the way of a submodule', async () => {
    await fill(a, ...data('.git'), ...data('stores/lib'), ['.git/modules', '../stores'], { '.gitmodules': '[submodule "lib"]' });
    expect((await lookAt(entry(a))).notices).toEqual(['資料夾「a」這次只能看，不能改：裡面的 `.git/modules` 指到的 git 資料位置沒辦法確認。改成直接指到真的位置，就能改了。']);
  });
});

describe('the top of the task folder', () => {
  it('.git and HEAD are listed, and a HEAD in a folder below is an ordinary file', async () => {
    const links = await lookAt();
    expect(links.git).toEqual([join(cwd, '.git'), join(cwd, 'HEAD')]);
    expect(await writing(join(cwd, 'HEAD'), [])).toBe('allow');
    expect(await writing(join(cwd, 'HEAD'), [], links)).toBe('deny');
    expect(await writing(join(cwd, 'sub/HEAD'), [], links)).toBe('allow');
  });

  it.each([
    ['a file', ['HEAD']],
    ['a file and commondir', ['HEAD', 'commondir']],
    ['a whole folder with git data', ['HEAD', 'objects/', 'refs/']],
    ['a folder', ['HEAD/']],
    ['a link to nothing', [['HEAD', 'nowhere']]],
  ] as const)('something named HEAD is there, %s: no run', async (_, items) => {
    await fill(cwd, ...items);
    expect((await lookAt()).refusal).toBe('跑本機工作的 Mac 上，工作資料夾最外層有叫 `HEAD` 的檔案或資料夾，所以本機工作沒有開始。'
      + '先看過是不是你要的東西，改名或移走，再交辦一次。');
  });

  it('without it the run starts', async () => {
    await fill(cwd, 'objects/', 'refs/', 'sub/HEAD');
    expect((await lookAt()).refusal).toBeUndefined();
  });
});
