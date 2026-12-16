import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { aiExcludeDefaults, kbMaxFileBytes } from '@brain-ripple/contracts/kb';

import { vaultDiff } from '../src/kb-sync.ts';
import { gitDeadline, gitTests } from './git-deadline.ts';

let vault = '';
let first = '';
const git = (...args: string[]) => execFileSync('git', args, { cwd: vault, stdio: 'pipe' }).toString().trim();

beforeAll(async () => {
  vault = await mkdtemp(join(tmpdir(), 'kb-exclude-'));
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'fixture@brain-ripple.test');
  git('config', 'user.name', 'S6p-01 fixture');
  await mkdir(join(vault, '內部'), { recursive: true });
  await mkdir(join(vault, '人資', '薪資'), { recursive: true });
  await writeFile(join(vault, '內部', '手冊.md'), '# 手冊\n\n假資料。');
  await writeFile(join(vault, '內部', '伺服器密碼.md'), '# 假的密碼頁\n\nnot-a-real-password');
  await writeFile(join(vault, '內部', 'api-secret.md'), '# 假的 secret');
  await writeFile(join(vault, '人資', '薪資', '2026.md'), '# 假薪資表');
  git('add', '-A');
  git('commit', '-q', '-m', 'fixture');
  first = git('rev-parse', 'HEAD');
});

afterAll(async () => { await rm(vault, { recursive: true, force: true }); });

describe('vaultDiff with an exclude list', gitTests, () => {
  it('never reads or sends a file matching a default pattern', async () => {
    const { changes } = await vaultDiff(vault, 'refs/heads/main', null, gitDeadline(), [...aiExcludeDefaults]);
    expect(changes.map((change) => change.path).sort()).toEqual(['人資/薪資/2026.md', '內部/手冊.md']);
    expect(JSON.stringify(changes)).not.toContain('not-a-real-password');
  });

  it('a file sent before an admin pattern existed goes out as a delete on the next sync', async () => {
    const { changes } = await vaultDiff(vault, 'refs/heads/main', first, gitDeadline(),
      [...aiExcludeDefaults, '人資/薪資/*']);
    expect(changes).toContainEqual({ op: 'delete', path: '人資/薪資/2026.md' });
    expect(changes.some((change) => change.op !== 'delete')).toBe(false);
  });

  it('after a pattern is removed, resendAll sends every remaining file again, unchanged or not', async () => {
    const quiet = await vaultDiff(vault, 'refs/heads/main', first, gitDeadline(), [...aiExcludeDefaults]);
    expect(quiet.changes.filter((change) => change.op !== 'delete')).toEqual([]);
    const { changes } = await vaultDiff(vault, 'refs/heads/main', first, gitDeadline(),
      [...aiExcludeDefaults], true);
    expect(changes.filter((change) => change.op !== 'delete').map((change) => change.op + ' ' + change.path).sort())
      .toEqual(['upsert 人資/薪資/2026.md', 'upsert 內部/手冊.md']);
    expect(JSON.stringify(changes)).not.toContain('not-a-real-password');
  });
});

it('keeps an indexed file when its replacement is skipped and deletes it when it disappears', async () => {
  const path = '內部/手冊.md';
  await writeFile(join(vault, path), 'x'.repeat(kbMaxFileBytes + 1));
  git('add', '-A');
  git('commit', '-q', '-m', 'file above the size limit');
  const skipped = await vaultDiff(vault, 'refs/heads/main', first, AbortSignal.timeout(10_000));
  expect(skipped.skipped).toEqual([path]);
  expect(skipped.changes).toEqual([]);

  // Nothing changed since, and the file is still too large: it still counts as skipped.
  const again = await vaultDiff(vault, 'refs/heads/main', skipped.head, AbortSignal.timeout(10_000));
  expect(again.skipped).toEqual([path]);
  expect(again.changes).toEqual([]);

  await rm(join(vault, path));
  git('add', '-A');
  git('commit', '-q', '-m', 'file deleted');
  const removed = await vaultDiff(vault, 'refs/heads/main', skipped.head, AbortSignal.timeout(10_000));
  expect(removed.skipped).toEqual([]);
  expect(removed.changes).toEqual([{ op: 'delete', path }]);
});