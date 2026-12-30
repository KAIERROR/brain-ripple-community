// Links with protected names: where they lead is protected too, or the folders on the way are read only for the run.
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { claudeEngine, claudeOptions, permissionHook } from '../src/claude.ts';
import { executeWithEngines } from '../src/engine.ts';
import type { FolderLogNote, StoredFolder } from '../src/folders.ts';
import { sessionStore, unlimited } from '../src/local-scope.ts';
import { checkLinks, closedThisRun } from '../src/protected-links.ts';
import type { LinkCheck } from '../src/protected-links.ts';
import { reservedName } from '../src/sandbox.ts';
import { entry, fill } from './linked-folders.ts';
import { slowCli } from './slow-cli.ts';
import { engineDoing, pairing, rootsIn, scopeOf, task, tools } from './task-folder-runs.ts';

const isProtected = 'protected metadata';

let base = '';
let cwd = '';
/** Three folders next to each other: `a` has the links. */
let a = '';
let b = '';
let c = '';
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'bridge-links-')));
  [cwd, a, b, c] = [join(base, 'cwd'), join(base, 'a'), join(base, 'b'), join(base, 'c')];
  for (const folder of [cwd, a, b, c]) await mkdir(folder);
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const lookAt = (list: readonly StoredFolder[], extra: Partial<Parameters<typeof checkLinks>[0]> = {}) =>
  checkLinks({ cwd, folders: { list, agent: 'staff' }, ...extra });

function runWith(list: readonly StoredFolder[], links?: LinkCheck, current: readonly StoredFolder[] = list) {
  const notes: FolderLogNote[] = [];
  const input = {
    model: '', cwd, task: task(), tools: tools(), links, sandbox: { available: true, reason: '' },
    local: { key: 'k', conversationId: 'msg_1', sessions: sessionStore(join(base, 's.json')), limits: unlimited, projectsRoot: join(base, 'p'),
      folders: { list, agent: 'staff' as const, versions: join(base, 'versions'), current: () => Promise.resolve(current),
        log: (note: FolderLogNote) => Promise.resolve(void notes.push(note)) } },
  };
  return { input, notes };
}
/** 'allow', or the reason in the folders' log (in the task folder there is none: 'deny'). */
async function writing(path: string, ...run: Parameters<typeof runWith>) {
  const { input, notes } = runWith(...run);
  const answers = [];
  for (const [tool, fields] of [['Write', { content: 'X' }], ['Edit', { old_string: 'X', new_string: 'Y' }]] as const) {
    const answer = await permissionHook(input)({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { file_path: path, ...fields } } as never,
      undefined, { signal: new AbortController().signal }) as { hookSpecificOutput: { permissionDecision: string } };
    const decision = answer.hookSpecificOutput.permissionDecision;
    const reason = notes.splice(0).at(-1)?.reason; // of this call only
    answers.push(decision === 'allow' ? decision : reason ?? decision);
  }
  expect(answers[0]).toBe(answers[1]);
  return answers[0];
}

describe('a protected name that leads straight to a place', () => {
  it.each(['.claude', 'sub/.claude'])('%s: the place is not written either, and what lies next to it is', async (name) => {
    await fill(a, 'config/claude/x', 'config/other/x', [name, join(a, 'config', 'claude')]);
    const list = [entry(a)];
    const links = await lookAt(list);
    expect(links).toMatchObject({ places: [join(a, 'config/claude')], closed: [], notices: [] });
    for (const file of ['config/claude/x', 'config/claude/new/y', 'Config/Claude/x']) {
      expect(await writing(join(a, file), list), file).toBe('allow');
      expect(await writing(join(a, file), list, links), file).toBe(isProtected);
    }
    for (const file of ['config/other/x', 'config/new', 'other.txt']) expect(await writing(join(a, file), list, links), file).toBe('allow');
  });

  it('a link inside a protected folder counts, also a file', async () => {
    await fill(a, 'scripts/pre-commit', 'scripts/build', ['sub/.git/hooks/pre-commit', '../../../scripts/pre-commit'],
      'skills/x/a.md', ['.claude/skills/x', '../../skills/x']);
    const list = [entry(a)];
    const links = await lookAt(list);
    expect([...links.places].sort()).toEqual([join(a, 'scripts/pre-commit'), join(a, 'skills/x')]);
    // The folder of each link stays where it is, too.
    expect([...links.pins].sort()).toEqual([join(a, '.claude/skills', reservedName), join(a, 'sub/.git/hooks', reservedName)]);
    expect(links.closed).toEqual([]);
    for (const file of ['scripts/pre-commit', 'sub/.git/hooks/pre-commit', 'skills/x/a.md']) {
      expect(await writing(join(a, file), list, links), file).toBe(isProtected);
    }
    expect(await writing(join(a, 'scripts/build'), list, links)).toBe('allow');
  });

  it('a link behind the first one is found as well', async () => {
    await fill(a, 'config/claude/', 'shared/x', ['.claude', 'config/claude'], ['config/claude/more', '../../shared']);
    const list = [entry(a)];
    const links = await lookAt(list);
    expect(links.places).toContain(join(a, 'shared'));
    expect(await writing(join(a, 'shared/x'), list, links)).toBe(isProtected);
  });

  it('a read only folder counts: its link may lead to a folder that can be written', async () => {
    await fill(b, 'shared/x', 'other.txt');
    await fill(a, ['.claude', join(b, 'shared')]);
    const list = [entry(a, 'read'), entry(b)];
    const links = await lookAt(list);
    expect(await writing(join(b, 'shared/x'), list, links)).toBe(isProtected);
    expect(await writing(join(b, 'other.txt'), list, links)).toBe('allow');
  });

  it('a link in a place outside every folder counts as well', async () => {
    const shared = join(base, 'shared');
    await fill(shared, ['skills', join(a, 'skills')]);
    await fill(a, 'skills/x', 'other.txt', ['.claude', shared]);
    const list = [entry(a)];
    const links = await lookAt(list);
    expect(links).toMatchObject({ places: [join(a, 'skills')], closed: [], notices: [] });
    expect(await writing(join(a, 'skills/x'), list, links)).toBe(isProtected);
    expect(await writing(join(a, 'other.txt'), list, links)).toBe('allow');
  });

  it('a link to the folder around the authorized ones: nothing in them can be changed', async () => {
    await fill(a, ['.claude', '..']);
    await fill(b, 'other.txt');
    const list = [entry(a, 'read'), entry(b)];
    const links = await lookAt(list);
    expect(links.places).toEqual([base]);
    expect(await writing(join(b, 'other.txt'), list, links)).toBe(isProtected);
  });

  it('a link to the task folder is protected there', async () => {
    await fill(cwd, 'settings/x', 'other.txt');
    await fill(a, ['.claude', join(cwd, 'settings')]);
    const list = [entry(a)];
    const links = await lookAt(list);
    expect(links.refusal).toBeUndefined();
    expect(await writing(join(cwd, 'settings/x'), list)).toBe('allow');
    expect(await writing(join(cwd, 'settings/x'), list, links)).toBe('deny');
    expect(await writing(join(cwd, 'other.txt'), list, links)).toBe('allow');
  });
});

describe('a link made after the run started', () => {
  it('a write is refused by the names on its way, in any spelling', async () => {
    await fill(a, 'later/x', 'gitdata/x', 'documents/x', 'odd/.git/x/', 'app/');
    const list = [entry(a)];
    const links = await lookAt(list);
    expect(links).toMatchObject({ places: [], closed: [] });
    await fill(a, ['one/.claude', '../later'], ['two/.CLAUDE', '../later'], ['odd/.git/hooks', '../../later'], ['app/.git', '../gitdata'],
      ['docs', 'documents'], ['byway', 'app/.git'], ['lib/.g\u200Cit', '../gitdata'], ['side', 'lib/.g\u200Cit']);
    // `app/..` is the folder around it; `byway` and `side` lead on through a link named .git.
    for (const file of ['one/.claude/x', 'two/.CLAUDE/x', 'app/../one/.claude/x', 'odd/.git/x/../hooks/x', 'app/.git/x', 'byway/x', 'side/x']) {
      expect(await writing(`${a}/${file}`, list, links), file).toBe(isProtected);
    }
    // A link with any other name is only a link.
    expect(await writing(join(a, 'docs/x'), list, links)).toBe('allow');
    expect(await writing(join(a, 'later/x'), list, links)).toBe('allow');
  });

  it('a protected name that is not there yet is refused as well', async () => {
    const list = [entry(a)];
    expect(await writing(join(a, 'new/folder/.claude/x'), list, await lookAt(list))).toBe(isProtected);
  });

  it('names count from the authorized folder on', async () => {
    const inner = join(a, '.vscode', 'work');
    await fill(inner, 'x');
    await fill(a, ['way', '.vscode/work']);
    const both = [entry(a), entry(inner)];
    for (const list of [[entry(inner)], both]) expect(await writing(join(inner, 'x'), list, await lookAt(list))).toBe('allow');
    expect(await writing(join(a, 'way/x'), both, await lookAt(both))).toBe('allow');
    // Without its own authorization it is a protected name in the folder around it.
    expect(await writing(join(inner, 'x'), both, await lookAt(both), [entry(a)])).toBe(isProtected);
  });
});

const through = '要經過別的捷徑才到得了。改成直接指到真的位置，就能改了。';
const around = '是捷徑，中途會先進一個資料夾再退出來。改成直接指到真的位置，就能改了。';
const throughThere = '是捷徑，中途還經過別的捷徑才指到這裡。改成直接指到真的位置，就能改了。';
const missing = '指到的地方還不存在。先把那個位置建好，或拿掉這個捷徑，就能改了。';
const unclear = '是捷徑，這次沒辦法確認它指到哪裡。換成真的檔案或資料夾，就能改了。';

describe('a protected name that leads anywhere else: the folder is read only for this run', () => {
  it.each([
    ['a second link', '.claude', through, ['config/claude/', ['link2', 'config/claude'], ['.claude', 'link2']]],
    ['a link in the middle of the way', '.claude', through, ['config/claude/', ['cfg', 'config'], ['.claude', 'cfg/claude']]],
    ['.git itself is a link', 'sub/.git', unclear, ['sub/gitdata/hooks/', ['sub/.git', 'gitdata']]],
    ['nothing there yet', 'sub/.claude', missing, ['config/', ['sub/.claude', '../config/none']]],
    ['nothing there yet, nor the folder around it', '.claude', missing, [['.claude', 'none/deep/claude']]],
    ['a pattern in the place', '.claude', unclear, ['con[f]ig/claude/', ['.claude', 'con[f]ig/claude']]],
    ['a pattern in the folder of the link', 'app/[slug]/.claude', unclear, ['config/claude/', ['app/[slug]/.claude', '../../config/claude']]],
    ['a circle', '.claude', unclear, [['one', 'two'], ['two', 'one'], ['.claude', 'one']]],
    ['a way through a file', '.claude', unclear, ['file', ['.claude', 'file/x']]],
    ['into a folder and out of it again', '.claude', around, ['pkg/', 'config/claude/', ['.claude', 'pkg/../config/claude']]],
    ['back out of a place that is not there', '.claude', unclear, ['config/claude/', ['.claude', 'none/../config/claude']]],
  ] as const)('%s', async (_, at, reason, items) => {
    await fill(a, 'other.txt', ...items);
    await fill(b, 'other.txt');
    const list = [entry(a, 'read_write', '報告'), entry(b)];
    const links = await lookAt(list);
    expect(links.closed).toEqual([a]);
    expect(links.notices).toEqual([`資料夾「報告」這次只能看，不能改：裡面的 \`${at}\` ${reason}`]);
    expect(links.notes).toMatchObject([{ folder_id: list[0]?.id, action: 'blocked', file: at }]);
    expect(await writing(join(a, 'other.txt'), list)).toBe('allow');
    expect(await writing(join(a, 'other.txt'), list, links)).toBe(closedThisRun);
    // The folder next to it has nothing to do with it.
    expect(await writing(join(b, 'other.txt'), list, links)).toBe('allow');
  });

  it('a link that a Mac disk may take for .git closes the folder too', async () => {
    await fill(a, 'gitdata/hooks/', ['.g\u200Cit', 'gitdata']);
    const links = await lookAt([entry(a)]);
    expect(links.closed).toEqual([a]);
    // The sentence leaves out what nobody can see.
    expect(links.notices).toEqual([`資料夾「a」這次只能看，不能改：裡面的 \`.git/hooks\` ${through}`]);
  });

  it('the way goes by its own folder: nothing is closed', async () => {
    await fill(a, 'config/claude/', ['sub/.claude', '../sub/../config/claude']);
    expect(await lookAt([entry(a)])).toMatchObject({ places: [join(a, 'config/claude')], closed: [], notices: [] });
  });

  it('a pattern in a place that holds another folder: that folder too', async () => {
    const held = join(base, 'p[1]/held');
    await fill(held, 'other.txt');
    await fill(a, ['.claude', '../p[1]']);
    const list = [entry(a), entry(b), entry(held)];
    const links = await lookAt(list);
    expect([...links.closed].sort()).toEqual([a, held]);
    expect(await writing(join(held, 'other.txt'), list, links)).toBe(closedThisRun);
  });

  it.each([
    ['links', [['one/.claude', 'none'], ['two/.claude', 'none']]],
    ['reserved names in use', ['x', 'one/.brain-ripple-reserved', 'two/.brain-ripple-reserved', ['one/.mcp.json', '../x'], ['two/.mcp.json', '../x']]],
  ] as const)('two %s: one reason to read', async (_, items) => {
    await fill(a, ...items);
    const links = await lookAt([entry(a)]);
    expect(links.closed).toEqual([a]);
    expect(links.notices).toHaveLength(1);
  });

  it.each([
    ['through a second link', throughThere, async () => { await fill(c, 'claude/'); await fill(a, ['link2', join(c, 'claude')], ['.claude', 'link2']); }],
    ['to nothing yet', missing, async () => { await fill(a, ['.claude', join(c, 'none/claude')]); }],
  ] as const)('a place in another folder, %s: that folder too', async (_, reason, make) => {
    await make();
    await fill(c, 'other.txt');
    const list = [entry(a, 'read'), entry(b), entry(c)];
    const links = await lookAt(list);
    expect([...links.closed].sort()).toEqual([a, c]);
    // The first folder was read only before: nothing changed there.
    expect(links.notices).toEqual([`資料夾「c」這次只能看，不能改：資料夾「a」裡的 \`.claude\` ${reason}`]);
    expect(await writing(join(c, 'other.txt'), list, links)).toBe(closedThisRun);
    expect(await writing(join(b, 'other.txt'), list, links)).toBe('allow');
  });

  it('a place outside every folder that cannot be opened: the folder with the link', async () => {
    if (process.getuid?.() === 0) return; // root opens anything
    const outsideAll = join(base, 'elsewhere');
    await mkdir(outsideAll);
    await fill(a, ['.claude', outsideAll]);
    await chmod(outsideAll, 0);
    try {
      const links = await lookAt([entry(a, 'read_write', '報告'), entry(b)]);
      expect(links.closed).toEqual([a]);
      expect(links.notices).toEqual([`資料夾「報告」這次只能看，不能改：裡面的 \`.claude\` ${unclear}`]);
    } finally {
      await chmod(outsideAll, 0o700);
    }
  });

  it('a link in a place outside every folder that leads nowhere: the folder with the first link', async () => {
    const shared = join(base, 'shared');
    await fill(shared, ['loop', 'loop']);
    await fill(a, ['.claude', shared]);
    const links = await lookAt([entry(a, 'read_write', '報告'), entry(b)]);
    expect(links.closed).toEqual([a]);
    expect(links.notices).toEqual([`資料夾「報告」這次只能看，不能改：裡面的 \`.claude\` ${unclear}`]);
  });

  it('it stays so for the whole run, also when the settings change', async () => {
    const inner = join(a, 'inner');
    await fill(a, 'other.txt');
    await fill(inner, 'other.txt', ['.claude', 'none']);
    const readOnly = [entry(inner, 'read')];
    expect(await writing(join(inner, 'other.txt'), readOnly, await lookAt(readOnly), [entry(inner)])).toBe(closedThisRun);
    // The inner folder is taken away: the folder around it now covers it, and may be written.
    const both = [entry(a), entry(inner)];
    const links = await lookAt(both);
    expect(links.closed).toEqual([inner]);
    expect(await writing(join(inner, 'other.txt'), both, links, [entry(a)])).toBe(closedThisRun);
    expect(await writing(join(a, 'other.txt'), both, links)).toBe('allow');
  });

  it('commands get the same: a closed folder is not writable, a place and the folder of its link stay as they are', async () => {
    const inner = join(b, 'inner');
    await fill(a, ['.claude', 'none']);
    await fill(b, 'config/claude/', ['sub/.claude', '../config/claude']);
    await fill(inner, ['.claude', 'none']);
    const list = [entry(a), entry(b), entry(inner)];
    const settings = async (links?: LinkCheck) =>
      (await claudeOptions(runWith(list, links).input, new AbortController())).sandbox?.filesystem;
    expect((await settings())?.allowWrite).toEqual(expect.arrayContaining([a, b, inner]));
    const filesystem = await settings(await lookAt(list));
    expect(filesystem?.allowWrite).toContain(b);
    expect(filesystem?.allowWrite).not.toContain(a);
    expect(filesystem?.allowWrite).not.toContain(inner);
    expect(filesystem?.denyWrite).toEqual(expect.arrayContaining([inner, join(b, 'config/claude'), join(b, 'sub/.brain-ripple-reserved')]));
  });
});

describe('ordinary folders are left alone', () => {
  it('other links, node_modules, a git folder, and a name with a pattern in it', async () => {
    const wip = join(base, '[WIP] app');
    await fill(wip, '.git/hooks/', '.git/config', 'src/x');
    await fill(a, 'documents/', ['docs', 'documents'], ['more', 'docs'], ['gone', 'nowhere'],
      ['node_modules/x/.claude', 'nowhere'], ['.git/objects/.claude', 'nowhere'], ['.claude-notes', 'nowhere']);
    const list = [entry(a), entry(wip)];
    const links = await lookAt(list);
    expect({ ...links, git: [] }).toEqual({ places: [], git: [], pins: [], closed: [], notices: [], notes: [] });
    for (const file of [join(wip, 'src/x'), join(a, 'docs/x')]) expect(await writing(file, list, links), file).toBe('allow');
  });

  it('a link to a place where nothing can write is not in the list', async () => {
    await fill(a, ['.claude', '/dev/null']);
    expect(await lookAt([entry(a)])).toMatchObject({ places: [], closed: [], notices: [] });
  });
});

describe('the look did not reach everything: no authorized folder can be changed', () => {
  const allClosed = async (list: readonly StoredFolder[], links: LinkCheck, notice: string) => {
    expect(links.refusal).toBeUndefined();
    expect(links.notices).toEqual([notice]);
    for (const { path } of list) expect(await writing(join(path, 'other.txt'), list, links), path).toBe(closedThisRun);
  };

  it('the time is up', async () => {
    let time = 0;
    const list = [entry(a), entry(b), entry(c)];
    // The task folder and the first folder are looked at in time.
    const links = await lookAt(list, { now: () => time++, limitMs: 3 });
    await allClosed(list, links, '授權的資料夾這次沒檢查完，所以都只能看，不能改。撤銷用不到的授權後再交辦一次；還是一樣，請找公司的技術人員。');
  });

  it('the time is up at a link', async () => {
    let time = 0;
    await fill(a, 'x', ['.mcp.json', 'x']);
    const list = [entry(a)];
    // The task folder and the folder with the link are opened in time.
    const links = await lookAt(list, { now: () => time++, limitMs: 3 });
    await allClosed(list, links, '授權的資料夾這次沒檢查完，所以都只能看，不能改。撤銷用不到的授權後再交辦一次；還是一樣，請找公司的技術人員。');
  });

  it.each([['a folder in it', 'a/deep/locked', 'deep/locked'], ['the folder itself', 'a', '.']])('%s cannot be opened: it is named', async (_, name, at) => {
    if (process.getuid?.() === 0) return; // root opens anything
    const locked = join(a, at);
    await mkdir(locked, { recursive: true });
    await chmod(locked, 0);
    try {
      const list = [entry(b), entry(a, 'read')];
      const links = await lookAt(list);
      expect(links.notices).toEqual([`跑本機工作的 Mac 上，\`${name}\` 打不開，這次沒檢查完，所以授權的資料夾都只能看，不能改。`
        + '讓它打得開並看過裡面，或撤銷這個授權，再交辦一次。']);
      expect([...links.closed].sort()).toEqual([a, b]);
      expect(await writing(join(b, 'other.txt'), list, links)).toBe(closedThisRun);
    } finally {
      await chmod(locked, 0o700);
    }
  });

  it('the reserved name is in use, and no tool may make it', async () => {
    await fill(a, 'config/claude/', ['sub/.claude', '../config/claude']);
    const list = [entry(a), entry(b)];
    expect(await writing(join(a, 'sub/.brain-ripple-reserved'), list, await lookAt(list))).toBe(isProtected);
    await fill(a, 'sub/.brain-ripple-reserved');
    await allClosed(list, await lookAt(list), '跑本機工作的 Mac 上，`a/sub/.brain-ripple-reserved` 用了 Brain Ripple 保留的名稱，'
      + '所以授權的資料夾這次都只能看，不能改。先看過是不是你要的東西，再改名或移到別的地方，然後再交辦一次。');
  });

  it('a folder that is not there when the run starts stays closed', async () => {
    await rm(a, { recursive: true });
    const list = [entry(a), entry(b)];
    const links = await lookAt(list);
    expect(links).toMatchObject({ closed: [a], notices: [] });
    await fill(a, 'other.txt');
    expect(await writing(join(a, 'other.txt'), list, links)).toBe(closedThisRun);
  });
});

const outside = '是捷徑，中途會繞到授權資料夾以外的地方，所以本機工作沒有開始。拿掉這個捷徑，再交辦一次。';
const unsure = '是捷徑，沒辦法確認它指到哪裡，所以本機工作沒有開始。拿掉這個捷徑，再交辦一次。';

describe('the run does not start', () => {
  it.each(['/tmp/claude/x', '/private/tmp/claude-501/x', '/tmp/claude-bridge-test-not-there'])('a link by way of %s', async (target) => {
    await fill(a, ['sub/.claude', target]);
    expect((await lookAt([entry(a, 'read')])).refusal).toBe('跑本機工作的 Mac 上，`a/sub/.claude` ' + outside);
    await fill(cwd, ['.claude', target]);
    expect((await checkLinks({ cwd })).refusal).toBe('跑本機工作的 Mac 上，工作資料夾裡的 `.claude` ' + outside);
  });

  it.each(['/System/Volumes/Data/Users/x', '/system/volumes/data/Users/x', '/.nofollow/Users/x', '/.resolve/1/Users/x',
    '/.vol/1/2'])('a link to a place that is spelled %s', async (target) => {
    await fill(a, ['sub/.claude', target]);
    expect((await lookAt([entry(a, 'read')])).refusal).toBe('跑本機工作的 Mac 上，`a/sub/.claude` ' + unsure);
    await fill(cwd, ['.claude', target]);
    expect((await checkLinks({ cwd })).refusal).toBe('跑本機工作的 Mac 上，工作資料夾裡的 `.claude` ' + unsure);
  });

  it('a link of a folder that only gets there by way of a link in the task folder', async () => {
    await fill(cwd, 'config/', ['way', 'config']);
    await fill(a, ['.claude', join(cwd, 'way')]);
    expect((await lookAt([entry(a)])).refusal).toBe('跑本機工作的 Mac 上，`a/.claude` ' + outside);
  });

  it.each([
    ['a second link', ['config/', ['way', 'config'], ['sub/.claude', '../way']]],
    ['nothing there yet', [['sub/.claude', 'none']]],
  ] as const)('a link in the task folder: %s', async (_, items) => {
    await fill(cwd, ...items);
    expect((await checkLinks({ cwd })).refusal)
      .toBe('跑本機工作的 Mac 上，工作資料夾裡的 `sub/.claude` 是捷徑，沒辦法確認它指到哪裡，所以本機工作沒有開始。拿掉這個捷徑，再交辦一次。');
  });

  it('the reserved name is in use in the task folder', async () => {
    await fill(cwd, 'config/claude/', ['sub/.claude', '../config/claude'], 'sub/.brain-ripple-reserved');
    expect((await checkLinks({ cwd })).refusal).toBe('跑本機工作的 Mac 上，工作資料夾裡的 `sub/.brain-ripple-reserved` 用了 Brain Ripple 保留的名稱，'
      + '所以本機工作沒有開始。先看過是不是你要的東西，再改名或移到別的地方，然後再交辦一次。');
  });

  it('the task folder was not looked at to its end', async () => {
    expect((await checkLinks({ cwd, limitMs: 0 })).refusal)
      .toBe('跑本機工作的 Mac 上，工作資料夾這次沒檢查完，所以本機工作沒有開始。再交辦一次；還是一樣，請找公司的技術人員。');
  });

  it.each([['deep/locked', '工作資料夾裡的 `deep/locked` '], ['.', '工作資料夾']])('%s of the task folder cannot be opened', async (at, place) => {
    if (process.getuid?.() === 0) return; // root opens anything
    const locked = join(cwd, at);
    await mkdir(locked, { recursive: true });
    await chmod(locked, 0);
    try {
      expect((await checkLinks({ cwd })).refusal)
        .toBe(`跑本機工作的 Mac 上，${place}打不開，所以本機工作沒有開始。讓它打得開並看過裡面，或移到別的地方，再交辦一次。`);
    } finally {
      await chmod(locked, 0o700);
    }
  });
});

describe('names in the sentences', () => {
  it('a name cannot add a line or turn the text around, and the end of the sentence is always there', async () => {
    await fill(a, ['one\n\u202Etwo`」/.claude', 'none']);
    await fill(b, [`${'long'.repeat(50)}/${'name'.repeat(50)}/.claude`, 'none']); // one folder gives one reason
    const { notices } = await lookAt([a, b].map(folder => entry(folder, 'read_write', '很長的名稱'.repeat(30))));
    expect(notices).toHaveLength(2);
    for (const notice of notices) {
      expect(notice.length).toBeLessThanOrEqual(200);
      expect(notice.endsWith(missing)).toBe(true);
      expect(notice).not.toMatch(/[\p{C}\p{Zl}\p{Zp}]/u);
      expect(notice).toContain('.claude` ');
    }
    expect((await lookAt([entry(a)])).notices.join()).toContain("`onetwo''/.claude`");
  });
});

describe('a whole run', () => {
  const engine = async (seen: Record<string, unknown>[]) => {
    const bin = join(base, 'claude');
    await writeFile(bin, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.400 (Claude Code)"; exit 0; fi\n'
      + 'echo \'{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro"}\'\n');
    await chmod(bin, 0o755);
    const answer = (({ options }: { options: Record<string, unknown> }) => {
      seen.push(options);
      return (async function* () {
        await Promise.resolve();
        yield { type: 'system', subtype: 'init', model: 'sonnet', session_id: 'ses_1' } as unknown as SDKMessage;
        yield { type: 'result', subtype: 'success', result: '好', session_id: 'ses_1', num_turns: 1, total_cost_usd: 0,
          usage: { input_tokens: 1, output_tokens: 1 } } as unknown as SDKMessage;
      })();
    }) as unknown as Parameters<typeof claudeEngine>[1];
    return claudeEngine(bin, answer, { ...slowCli, requiredVersion: [2, 1, 329], log: () => undefined,
      sandbox: () => Promise.resolve({ available: true, reason: '' }) });
  };

  it('says why a folder is read only, writes it down, and starts', async () => {
    await fill(a, ['.claude', 'none']);
    const { input, notes } = runWith([entry(a), entry(b)]);
    const steps: unknown[] = [];
    const seen: Record<string, unknown>[] = [];
    const run = await engine(seen);
    await run.run({ ...input, task: task({ local: true }), tools: { ...input.tools, emit: events => { steps.push(...events); return Promise.resolve({ results: [] }); } } });
    expect(steps).toContainEqual({ type: 'step', label: `資料夾「a」這次只能看，不能改：裡面的 \`.claude\` ${missing}` });
    expect(notes).toMatchObject([{ action: 'blocked', file: '.claude' }]);
    const { filesystem } = seen[0]?.['sandbox'] as { filesystem: { allowWrite: string[] } };
    expect(filesystem.allowWrite).toContain(b);
    expect(filesystem.allowWrite).not.toContain(a);
    // Claude Code and the instructions get the same.
    expect(seen[0]?.['additionalDirectories']).toEqual([b]);
    expect(seen[0]?.['systemPrompt']).toContain(JSON.stringify({ path: a, access: '唯讀' }) + '\n' + JSON.stringify({ path: b, access: '可讀寫' }));
  });

  it('does not start for a link in its task folder, and the person reads which one', async () => {
    const roots = rootsIn(base);
    const scope = scopeOf('tnt_a:usr_links');
    // The first run makes the task folder.
    let folder = '';
    await executeWithEngines([engineDoing((input) => { folder = input.cwd; return Promise.resolve(); })], new Map(), { scopeOf: scope, roots, pairing })(task(), tools());
    await fill(folder, ['.claude', 'none']);
    const seen: Record<string, unknown>[] = [];
    const result = await executeWithEngines([await engine(seen)], new Map(), { scopeOf: scope, roots, pairing })(task(), tools());
    expect(result).toMatchObject({ status: 'failed', error_kind: 'blocked',
      text: '跑本機工作的 Mac 上，工作資料夾裡的 `.claude` 是捷徑，沒辦法確認它指到哪裡，所以本機工作沒有開始。拿掉這個捷徑，再交辦一次。' });
    expect(seen).toEqual([]);
  });
});
