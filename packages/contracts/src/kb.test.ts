import { expect, test } from 'vitest';

import { kbApiPaths, kbChange, kbChangesRequest, kbDocMoved, kbPath, kbSearchQuery, kbSpaceUpdate } from './kb.ts';

test('kb paths stay inside the vault and are Markdown', () => {
  for (const ok of ['README.md', '產品/路線圖.md', 'a/b/c.MD', '.obsidian-free/x.md']) expect(kbPath.safeParse(ok).success, ok).toBe(true);
  for (const bad of ['/etc/x.md', '../x.md', 'a/../../x.md', 'a\\b.md', 'a/b.txt', 'a/..']) expect(kbPath.safeParse(bad).success, bad).toBe(false);
});

test('changes carry a commit and at most 200 files; renames name both paths', () => {
  const head = 'a'.repeat(40);
  expect(kbChangesRequest.safeParse({ head_commit: head, changes: [] }).success).toBe(true);
  expect(kbChangesRequest.safeParse({ head_commit: 'HEAD', changes: [] }).success).toBe(false);
  expect(kbChange.safeParse({ op: 'rename', from: 'a.md', path: 'b.md', content: '# b' }).success).toBe(true);
  expect(kbChange.safeParse({ op: 'rename', path: 'b.md', content: '' }).success).toBe(false);
  const many = Array.from({ length: 201 }, (_, i) => ({ op: 'delete', path: `${String(i)}.md` }));
  expect(kbChangesRequest.safeParse({ head_commit: head, changes: many }).success).toBe(false);
});

test('space settings and search defaults', () => {
  expect(kbSpaceUpdate.parse({ kind: 'tenant' })).toEqual({ kind: 'tenant', classification: null });
  expect(kbSpaceUpdate.safeParse({ kind: 'personal' }).success).toBe(false);
  expect(kbSearchQuery.parse({ q: ' 權限 ' })).toEqual({ q: '權限', limit: 20 });
  expect(kbApiPaths.sourceSpace('kbs_1', '')).toBe('/api/kb/sources/kbs_1/spaces/%2F');
  expect(kbApiPaths.sourceSpace('kbs_1', '產品 規劃')).toBe('/api/kb/sources/kbs_1/spaces/' + encodeURIComponent('產品 規劃'));
});

test('a move under a new file name answers like a rename; under the same name, as a save', () => {
  const renamed = { rev: 3, changed: true, updated: ['kbd_a'], not_updated: [{ doc_id: 'kbd_b', path: '專案/唯讀.md' }] };
  expect(kbDocMoved.parse(renamed)).toEqual(renamed);
  expect(kbDocMoved.parse({ rev: 3, changed: true })).toEqual({ rev: 3, changed: true });
  expect(kbDocMoved.safeParse({ rev: -1, changed: true }).success).toBe(false);
});
