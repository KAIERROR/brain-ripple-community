// Write and Edit leave git's own data alone, in the task folder and in an authorized folder. Every name is written out
// here. No test runs git: the folders are made by hand.
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { permissionHook } from '../src/claude.ts';
import type { FolderLogNote } from '../src/folders.ts';
import { inGitData } from '../src/git-data.ts';
import { sessionStore, unlimited } from '../src/local-scope.ts';

type Run = Parameters<typeof permissionHook>[0];

let dir = '';
let base = '';
let notes: FolderLogNote[] = [];
beforeAll(async () => { dir = await realpath(await mkdtemp(join(tmpdir(), 'bridge-git-data-'))); });
beforeEach(async () => {
  base = await mkdtemp(join(dir, 'run-'));
  for (const folder of ['task', 'folder']) await mkdir(join(base, folder));
  notes = [];
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

const run = (): Run => ({
  model: '', cwd: join(base, 'task'), sandbox: { available: true, reason: '' },
  task: { task_id: 'tsk_1', agent: { id: 'agt_mine', name: '助理', system_prompt: '你是助理。', model: { engine: 'claude', model: '' } },
    prompt: '整理', context: [], action_level: 'A3', data_level: 'internal', allowed_accounts: ['personal'] },
  // Nobody is asked: a file tool is answered by the rule alone.
  tools: { signal: new AbortController().signal, emit: () => Promise.resolve({ results: [] }),
    requestAction: () => Promise.reject(new Error('asked')) },
  local: { key: 'k', conversationId: 'msg_1', sessions: sessionStore(join(base, 's.json')), limits: unlimited, projectsRoot: join(base, 'p'),
    folders: { agent: 'personal', versions: join(base, 'versions'),
      list: [{ id: 'fld_work', path: join(base, 'folder'), name: 'x', access: 'read_write', max_data_level: 'public',
        agents: 'staff_and_personal', last_used: null, created_at: '2026-12-11T02:00:00.000Z' }],
      log: note => Promise.resolve(void notes.push(note)) } },
});

async function answer(tool: string, file_path: string) {
  const input = tool === 'Write' ? { file_path, content: 'X' }
    : tool === 'Edit' ? { file_path, old_string: 'A', new_string: 'X' } : { file_path };
  const given = await permissionHook(run())({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input } as never,
    undefined, { signal: new AbortController().signal }) as { hookSpecificOutput: { permissionDecision: string } };
  return given.hookSpecificOutput.permissionDecision;
}

/** What Write and Edit are told for each file: `deny` or `allow` for both. */
async function expectAll(place: string, files: readonly string[], expected: 'deny' | 'allow') {
  for (const file of files) {
    for (const tool of ['Write', 'Edit']) expect(await answer(tool, join(base, place, file)), `${tool} ${place}/${file}`).toBe(expected);
  }
}

async function put(place: string, files: Record<string, string>) {
  for (const [file, text] of Object.entries(files)) {
    await mkdir(dirname(join(base, place, file)), { recursive: true });
    await writeFile(join(base, place, file), text);
  }
}

/** A repository's data in a folder of any name. */
const repository = (folder: string) => ({ [folder + '/HEAD']: 'ref: refs/heads/main', [folder + '/config']: '[core]',
  [folder + '/objects/info/a']: '', [folder + '/refs/heads/main']: '' });

const inDotGit = ['.git', '.git/HEAD', '.git/index', '.git/commondir', '.git/config.worktree', '.git/modules/lib/config',
  '.git/modules/vendor/lib/hooks/a', '.git/worktrees/w/gitdir', 'app/.git', 'app/deep/.git/commondir'];

describe('file tools and git data', () => {
  it('Write and Edit change nothing named .git in the task folder, there already or new', async () => {
    await expectAll('task', inDotGit, 'deny');
    await put('task', { ...repository('.git'), 'app/.git': 'gitdir: ../.git/modules/app' });
    await expectAll('task', inDotGit, 'deny');
    // By a path from the task folder too, and in a run without authorized folders.
    expect(await answer('Write', '.git/commondir')).toBe('deny');
    const alone = await permissionHook({ ...run(), local: undefined })({ hook_event_name: 'PreToolUse', tool_name: 'Write',
      tool_input: { file_path: '.git/commondir', content: 'X' } } as never, undefined,
    { signal: new AbortController().signal }) as { hookSpecificOutput: { permissionDecision: string } };
    expect(alone.hookSpecificOutput.permissionDecision).toBe('deny');
  });

  it('Write and Edit change nothing named .git in an authorized folder, and each refusal is logged', async () => {
    await expectAll('folder', inDotGit, 'deny');
    await put('folder', { ...repository('.git'), 'app/.git': 'gitdir: ../.git/modules/app' });
    await expectAll('folder', inDotGit, 'deny');
    expect(notes).toHaveLength(inDotGit.length * 4);
    expect(notes.every(note => note.action === 'blocked' && note.reason === 'protected metadata')).toBe(true);
  });

  it('a name that is .git in another letter case counts as .git', async () => {
    for (const place of ['task', 'folder']) await expectAll(place, ['.GIT', '.Git/commondir', 'app/.giT/index'], 'deny');
  });

  it('a name that a Mac disk may take for .git counts as .git', async () => {
    const names = ['.g\u200Cit', '\uFEFF.git/HEAD', '.gi\u200Dt/commondir', 'app/.git\u200E/index'];
    for (const place of ['task', 'folder']) await expectAll(place, names, 'deny');
  });

  it('a link that leads into .git counts as .git', async () => {
    for (const place of ['task', 'folder']) {
      await put(place, { '.git/logs/a': 'A' });
      await symlink(join(base, place, '.git', 'logs'), join(base, place, 'notes'));
      await expectAll(place, ['notes/a.md'], 'deny');
    }
  });

  it('a link named .git counts as .git, wherever it leads', async () => {
    for (const place of ['task', 'folder']) {
      await put(place, { 'plain/a.md': 'A', 'app/a.md': 'A' });
      await symlink(join(base, place, 'plain'), join(base, place, 'app', '.git'));
      await expectAll(place, ['app/.git/a.md'], 'deny');
      await expectAll(place, ['plain/a.md'], 'allow');
      // A file tool also reads the names on its way (protected-links.ts), so this rule is asked by itself too.
      expect(await inGitData(join(base, place), join(base, place, 'app/.git/a.md'), join(base, place, 'plain/a.md'))).toBe(true);
    }
  });

  it("a repository's data counts in a folder of any name", async () => {
    for (const place of ['task', 'folder']) {
      await put(place, { ...repository('store'), 'app/.git': 'gitdir: ../store' });
      await expectAll(place, ['store/HEAD', 'store/config', 'store/commondir', 'store/new'], 'deny');
      await expectAll(place, ['app/a.md', 'a.md'], 'allow');
    }
  });

  it("the folders below a repository's data count, there already or new", async () => {
    for (const place of ['task', 'folder']) {
      await put(place, { ...repository('lib/store'), 'app/.git': 'gitdir: ../lib/store' });
      await expectAll(place, ['lib/store/hooks/a', 'lib/store/refs/heads/main', 'lib/store/modules/a/hooks/b'], 'deny');
      await expectAll(place, ['lib/a.md'], 'allow');
    }
  });

  it("an authorized folder that holds a repository's data itself counts from its top", async () => {
    await put('folder', repository('.'));
    await expectAll('folder', ['HEAD', 'config', 'new', 'hooks/a', 'refs/heads/main'], 'deny');
    expect(notes.every(note => note.action === 'blocked' && note.reason === 'protected metadata')).toBe(true);
    expect(await answer('Read', join(base, 'folder', 'config'))).toBe('allow');
  });

  it("a .git put into a repository's folder does not open it", async () => {
    for (const place of ['task', 'folder']) {
      await put(place, { ...repository('store'), 'store/.git': 'A' });
      await expectAll(place, ['store/config', 'store/hooks/a'], 'deny');
    }
  });

  it('a folder whose commondir names the shared data counts too', async () => {
    for (const place of ['task', 'folder']) {
      await put(place, { 'tree/HEAD': 'ref: refs/heads/a', 'tree/commondir': '../store', 'app/.git': 'gitdir: ../tree' });
      await expectAll(place, ['tree/commondir', 'tree/config.worktree', 'tree/hooks/a'], 'deny');
      await expectAll(place, ['app/a.md'], 'allow');
    }
  });

  it("a work tree inside a repository's folder stays writable", async () => {
    for (const place of ['task', 'folder']) {
      await put(place, { ...repository('all'), 'all/main/.git': 'gitdir: ../worktrees/main' });
      await expectAll(place, ['all/main/a.md', 'all/main/src/a.ts'], 'allow');
      await expectAll(place, ['all/main/.git', 'all/hooks/a', 'all/worktrees/main/commondir'], 'deny');
    }
  });

  it('files whose names only look like git data stay writable, and .git stays readable', async () => {
    for (const place of ['task', 'folder']) {
      await put(place, repository('.git'));
      await expectAll(place, ['.gitignore', '.gitattributes', '.github/a.yml', 'git/a.md', 'notes.git/a.md', '.git-notes/a.md', 'src/a.ts'], 'allow');
      expect(await answer('Read', join(base, place, '.git', 'HEAD'))).toBe('allow');
      expect(await answer('Read', join(base, place, '.git', 'config'))).toBe('allow');
    }
  });

  it("a folder with only some of a repository's files stays writable", async () => {
    for (const place of ['task', 'folder']) {
      await put(place, { 'one/HEAD': 'A', 'two/HEAD': 'A', 'two/objects/a': 'A', 'three/HEAD': 'A', 'three/refs/a': 'A' });
      await expectAll(place, ['one/HEAD', 'one/a.md', 'two/objects/a', 'three/refs/a'], 'allow');
    }
  });

  it('a folder without HEAD is no repository and stays writable', async () => {
    for (const place of ['task', 'folder']) {
      await put(place, { 'one/objects/a': 'A', 'one/refs/a': 'A', 'two/commondir': 'A' });
      await expectAll(place, ['one/objects/a', 'one/a.md', 'two/commondir'], 'allow');
    }
  });
});
