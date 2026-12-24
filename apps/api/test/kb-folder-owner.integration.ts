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

void test('a Chinese name that may be part of a longer one looks personal and names nobody', () => {
  const two = [{ id: 'usr_short', name: '王明', email: 'w1@example.test' }, { id: 'usr_other', name: '林核心', email: 'w2@example.test' }];
  // 王明哲, 王明和 and 歐王明 are other people; so may be what follows a name with no word between.
  for (const folder of ['王明哲日記', '王 明 哲', '王明-哲', '王明和日記', '王明之', '歐王明的筆記', '王明企劃', '王明的和王明哲的', '小組-王明']) {
    assert.deepEqual(folderOwner(folder, two), { looksPersonal: true, ownerId: null }, folder);
  }
  for (const folder of ['王明', '王明日記', '王明的產品', '王明-2026', '2026 王明', '個人-王明', 'notes 王明 v2', '王明筆記', '私密（王明）']) {
    assert.deepEqual(folderOwner(folder, two), { looksPersonal: true, ownerId: 'usr_short' }, folder);
  }
  // Two names in one folder stay undecided, also when only one of them stands alone.
  assert.deepEqual(folderOwner('王明的筆記給林核心', two), { looksPersonal: true, ownerId: null });
  // The mailbox still tells whose it is when the name does not.
  assert.deepEqual(folderOwner('王明企劃 ming', [{ ...two[0], email: 'ming@example.test' }]), { looksPersonal: true, ownerId: 'usr_short' });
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
