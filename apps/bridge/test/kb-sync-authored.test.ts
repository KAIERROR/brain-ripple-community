import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { vaultDiff } from '../src/kb-sync.ts';
import { gitDeadline, gitTests } from './git-deadline.ts';

let vault = '';
const git = (env: Record<string, string>, ...args: string[]) =>
  execFileSync('git', args, { cwd: vault, stdio: 'pipe', env: { ...process.env, ...env } }).toString().trim();
const as = (name: string, at: string) => ({
  GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: 'fake-' + String(name.length) + '@brain-ripple.test', GIT_AUTHOR_DATE: at,
  GIT_COMMITTER_NAME: 'fixture committer', GIT_COMMITTER_EMAIL: 'committer@brain-ripple.test', GIT_COMMITTER_DATE: at,
});

beforeAll(async () => {
  vault = await mkdtemp(join(tmpdir(), 'kb-authored-'));
  git({}, 'init', '-q', '-b', 'main');
  await mkdir(join(vault, '工程', '設計'), { recursive: true });
  await writeFile(join(vault, '工程', '設計', '架構.md'), '# 架構\n\n假資料 v1。');
  await writeFile(join(vault, '工程', '手冊.md'), '# 手冊\n\n假資料。');
  git({}, 'add', '-A');
  git(as('王小明', '2026-11-02T09:30:00+08:00'), 'commit', '-q', '-m', 'first');
  await writeFile(join(vault, '工程', '設計', '架構.md'), '# 架構\n\n假資料 v2。');
  git({}, 'add', '-A');
  git(as('林美華', '2026-11-20T14:05:00+08:00'), 'commit', '-q', '-m', 'second');
});
afterAll(async () => { await rm(vault, { recursive: true, force: true }); });

describe('vaultDiff authorship', gitTests, () => {
  it('each sent file carries the author name and time of its own last commit', async () => {
    const { changes } = await vaultDiff(vault, 'refs/heads/main', null, gitDeadline());
    const byPath = new Map(changes.map((change) => [change.path, change]));
    expect(byPath.get('工程/設計/架構.md')).toMatchObject({
      op: 'upsert', author: '林美華', authored_at: '2026-11-20T06:05:00.000Z' });
    expect(byPath.get('工程/手冊.md')).toMatchObject({
      op: 'upsert', author: '王小明', authored_at: '2026-11-02T01:30:00.000Z' });
  });

  it('never sends the author e-mail', async () => {
    const { changes } = await vaultDiff(vault, 'refs/heads/main', null, gitDeadline());
    expect(JSON.stringify(changes)).not.toContain('@brain-ripple.test');
  });
});

describe('vaultDiff symlinks', gitTests, () => {
  it('never sends a Markdown symlink, and lists it so an import counts it as missing', async () => {
    await writeFile(join(vault, '工程', '外部.txt'), 'FAKE outside file');
    await symlink('外部.txt', join(vault, '工程', '捷徑.md'));
    await symlink('外部.txt', join(vault, '工程', '捷徑.txt'));
    git({}, 'add', '-A');
    git(as('王小明', '2026-11-21T09:00:00+08:00'), 'commit', '-q', '-m', 'link');
    const { changes, linked } = await vaultDiff(vault, 'refs/heads/main', null, gitDeadline());
    expect(changes.map((change) => change.path)).not.toContain('工程/捷徑.md');
    expect(linked).toEqual(['工程/捷徑.md']);
    // On the 「不給 AI 用」 list: not counted either.
    expect((await vaultDiff(vault, 'refs/heads/main', null, gitDeadline(), ['工程/捷徑.md'])).linked)
      .toEqual([]);
  });
});
