import assert from 'node:assert/strict';
import { test } from 'node:test';

import { folderOwner } from '../src/kb-folder-owner.ts';

const members = [
  { id: 'usr_ming', name: '王小明', email: 'ming.wang@example.test' },
  { id: 'usr_ann', name: 'Ann', email: 'a1@example.test' },
  { id: 'usr_amy', name: 'Amy Chen', email: 'amy@example.test' },
  { id: 'usr_amy2', name: 'Amy Chen', email: 'achen@example.test' },
  { id: 'usr_one', name: '林', email: 'li@example.test' },
];
const owner = (folder: string) => folderOwner(folder, members);

void test('a folder named after one member looks personal and names that member', () => {
  for (const folder of ['王小明', '王 小明的筆記', 'ＭＩＮＧ．ＷＡＮＧ', 'ming-wang notes', 'ming_wang']) {
    assert.deepEqual(owner(folder), { looksPersonal: true, ownerId: 'usr_ming' }, folder);
  }
  assert.deepEqual(owner('Ann 筆記'), { looksPersonal: true, ownerId: 'usr_ann' });
  assert.deepEqual(owner('amy'), { looksPersonal: true, ownerId: 'usr_amy' }, 'the mailbox tells two people of one name apart');
});

void test('a personal word or two members of one name look personal without naming anyone', () => {
  for (const folder of ['個人', '私 人', '我的日記', 'Private', 'PERSONAL-2026', 'my journal', 'Amy Chen']) {
    assert.deepEqual(owner(folder), { looksPersonal: true, ownerId: null }, folder);
  }
});

void test('company folders and names too short to tell do not look personal', () => {
  for (const folder of ['', '產品', 'Planning', '林口專案', 'li', 'Personality', '明日計畫']) {
    assert.deepEqual(owner(folder), { looksPersonal: false, ownerId: null }, folder);
  }
});
