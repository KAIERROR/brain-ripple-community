import { describe, expect, test } from 'vitest';

import { addedText, around, askText, changedText, innerFolderText, notSeenText, stoppingText, withdrawnText } from './folder-words.ts';
import type { Stopping } from './folder-words.ts';

// Written out and not imported: people have to read these very words.
const restartText = '如果工作在背景留下程式，重新開機可以確定停止。';
const restartBeforeText = '如果之前的工作在背景留下程式，重新開機可以確定停止。';
const restartNowText = '要確定停下來，請把這台 Mac 重新開機。';
const changes = ['revoked', 'staff_only', 'read_only'] as const;
const now = Date.parse('2026-12-05T08:00:00.000Z');
const ago = (seconds: number) => new Date(now - seconds * 1000).toISOString();
const stopping = (more: Partial<Stopping> = {}) =>
  stoppingText({ id: 'fld_fake1', name: '報告', change: 'revoked', since: ago(5), ...more, seenAt: now }, now);

describe('a change that was made', () => {
  test.each([
    ['revoked', '已撤銷，新的工作不能再用。'],
    ['staff_only', '已改成只給幕僚，個人 Agent 的新工作不能再用。'],
    ['read_only', '已改成唯讀，新的工作不能再寫入。'],
  ] as const)('%s: it says what new tasks can no longer do', (change, first) => {
    expect(changedText(change, 0, { inner: false })).toBe(first + restartBeforeText);
    expect(changedText(change, 2, { inner: false })).toBe(`${first}已要求 2 件正在使用的工作停下來。已寫出的檔案不會收回。${restartText}`);
  });

  test('a folder around it is authorized: its settings count now, so it is not said to be out of reach', () => {
    for (const asked of [0, 1]) {
      const text = changedText('revoked', asked, { outer: '專案', inner: false });
      expect(text).toContain('這個資料夾的單獨設定已經拿掉。它在「專案」裡面，會照「專案」的設定使用。');
      expect(text).not.toContain('不能再用');
      expect(text).toContain(asked > 0 ? restartText : restartBeforeText);
    }
  });

  test('a folder inside it is authorized on its own: every change says so, and none when there is no such folder', () => {
    for (const change of changes) for (const asked of [0, 1]) {
      expect(changedText(change, asked, { inner: true })).toContain(innerFolderText);
      expect(changedText(change, asked, { inner: false })).not.toContain(innerFolderText);
    }
  });
});

describe('a task that has not stopped', () => {
  test.each([
    ['revoked', '「報告」已經撤銷，新的工作不能再用。', '讀寫'],
    ['staff_only', '「報告」已經改成只給幕僚，個人 Agent 的新工作不能再用。', '讀寫'],
    ['read_only', '「報告」已經改成唯讀，新的工作不能再寫入。', '寫入'],
  ] as const)('%s: it says what the task may still be doing', (change, first, use) => {
    expect(stopping({ change })).toBe(`${first}但還有工作沒有停下來，現在可能還在${use}這個資料夾。這一頁開著時會自己重新檢查。${restartText}`);
  });

  test('the settings of the folder around it count now: it says both', () => {
    const text = stopping({ outer_name: '專案' });
    expect(text).toContain('會照「專案」的設定使用。但還有工作沒有停下來，現在可能還在讀寫這個資料夾。');
    expect(text).not.toContain('不能再用');
  });

  test('authorized again: that comes before the folder around it, and it still says what the task may be doing', () => {
    const text = stopping({ outer_name: '專案', authorized_again: true });
    expect(text).toContain('之前的工作還沒停下來，現在可能還在讀寫「報告」。這一頁開著時會自己重新檢查。');
    expect(text).not.toContain('專案');
    expect(text).not.toContain('不能再用');
  });

  test('a minute after the stop began, it asks for a restart', () => {
    const text = '「報告」已經撤銷，新的工作不能再用。但還有工作沒有停下來，現在可能還在讀寫這個資料夾。這一頁開著時會自己重新檢查。';
    expect(stopping({ since: ago(59) })).toBe(text + restartText);
    expect(stopping({ since: ago(60) })).toBe(text + restartNowText);
  });

  test.each([
    ['revoked', 'revoked', {}, '「報告」已經撤銷，新的工作不能再用。但', '可能還在讀寫這個資料夾。'],
    ['staff only', 'staff_only', {}, '「報告」已經改成只給幕僚，個人 Agent 的新工作不能再用。但', '可能還在讀寫這個資料夾。'],
    ['read only', 'read_only', {}, '「報告」已經改成唯讀，新的工作不能再寫入。但', '可能還在寫入這個資料夾。'],
    ['a folder around it', 'revoked', { outer_name: '專案' }, '這個資料夾的單獨設定已經拿掉。它在「專案」裡面，會照「專案」的設定使用。但', '可能還在讀寫這個資料夾。'],
    ['authorized again', 'revoked', { authorized_again: true }, '', '可能還在讀寫「報告」。'],
    ['read only, authorized again', 'read_only', { authorized_again: true }, '', '可能還在寫入「報告」。'],
  ] as const)('nobody can tell whether a task stopped, %s: it says that and asks for a restart, before and after a minute', (_when, change, more, first, use) => {
    for (const seconds of [5, 90]) {
      expect(stopping({ change, ...more, restart_needed: true, since: ago(seconds) })).toBe(`${first}無法確認之前的工作是否停下來了，${use}${restartNowText}`);
    }
  });

  test.each([
    ['revoked', 'revoked', {}, '「報告」已經撤銷，新的工作不能再用。', ''],
    ['staff only', 'staff_only', {}, '「報告」已經改成只給幕僚，個人 Agent 的新工作不能再用。', ''],
    ['read only', 'read_only', {}, '「報告」已經改成唯讀，新的工作不能再寫入。', ''],
    ['a folder around it', 'revoked', { outer_name: '專案' }, '這個資料夾的單獨設定已經拿掉。它在「專案」裡面，會照「專案」的設定使用。', ''],
    ['authorized again', 'revoked', { outer_name: '專案', authorized_again: true }, '', '使用「報告」'],
  ] as const)('Brain Ripple did not end as it should, %s: it says that and asks for a restart, and never that it goes on asking', (_when, change, more, first, use) => {
    const text = `${first}Brain Ripple 上次沒有正常結束，沒辦法確認之前${use}的工作都停了。請把這台 Mac 重新開機。`;
    for (const seconds of [5, 90]) {
      const how = { change, ...more, restart_needed: true, not_ended_cleanly: true, since: ago(seconds) };
      expect(stopping(how)).toBe(text);
      expect(stopping({ ...how, inner_granted: true })).toBe(text + innerFolderText);
    }
  });

  test('a folder inside it is authorized on its own: it says so for every change, also when the task is not seen any more', () => {
    for (const change of changes) {
      expect(stopping({ change, inner_granted: true })).toContain(innerFolderText);
      expect(stopping({ change, inner_granted: true, restart_needed: true })).toContain(innerFolderText);
      expect(stopping({ change })).not.toContain(innerFolderText);
    }
    expect(notSeenText({ name: '報告', inner_granted: true })).toContain(innerFolderText);
    expect(notSeenText({ name: '報告' })).not.toContain(innerFolderText);
  });
});

describe('the person may not use the folders of this Mac', () => {
  const cannot = '你現在的身分不能用這台 Mac 上的資料夾';
  const restart = '請把這台 Mac 重新開機。';
  const said = (right: Parameters<typeof withdrawnText>[0], seconds = 0) => withdrawnText(right, now - seconds * 1000, now);

  test('nothing is said to a person who may', () => {
    expect(said({})).toBeUndefined();
  });

  test('the work has ended: it says so, and what makes sure of what a command left behind', () => {
    expect(said({ withdrawn: 'stopped' })).toBe(`${cannot}，本機工作已經停止。已寫出的檔案不會收回。${restartText}`);
  });

  test('some work has not ended: it says that it may go on, and after a minute it asks for a restart', () => {
    const goesOn = `${cannot}，但還有本機工作沒有停下來，現在可能還在讀寫。我們會繼續停止它。`;
    expect(said({ withdrawn: 'stopping' }, 59)).toBe(goesOn);
    expect(said({ withdrawn: 'stopping' }, 60)).toBe(goesOn + restart);
  });

  test('nobody can tell whether it ended: it asks for a restart at once', () => {
    expect(said({ withdrawn: 'restart_needed' })).toBe(`${cannot}。沒辦法確認之前的本機工作都停了，${restart}`);
  });

  test('they may again: it does not say that they may not, and still tells of the earlier work', () => {
    expect(said({ withdrawn: 'stopping', given_back: true })).toBe('之前的本機工作還沒停下來，現在可能還在讀寫。我們會繼續停止它。');
    expect(said({ withdrawn: 'restart_needed', given_back: true })).toBe(`沒辦法確認之前的本機工作都停了，${restart}`);
  });
});

test('a stricter folder inside another one: the tasks that run keep what they have until they end', () => {
  expect(addedText('in_use')).toBe(`已授權。正在跑的工作還是照原來的設定，新的設定從下一件工作開始。${restartBeforeText}`);
  expect(addedText('unused')).toBe(`已授權。${restartBeforeText}`);
  expect(addedText(undefined)).toBe('已授權。');
});

test('nothing says that everything has ended or that it works at once, and everything says what makes sure of it', () => {
  const says = (text: string, restart: string) => {
    expect([restartText, restartBeforeText, restartNowText].filter(each => text.includes(each)), text).toEqual([restart]);
    expect(text).not.toMatch(/立即生效|立刻停止|已經?停止|停止了|都停|結束 Brain Ripple|重新打開/);
  };
  const nears = [{ inner: false }, { inner: true }, { outer: '專案', inner: false }, { outer: '專案', inner: true }];
  const hows: Partial<Stopping>[] = [{}, { outer_name: '專案' }, { authorized_again: true }, { inner_granted: true }];
  for (const change of changes) {
    says(askText(change, '報告'), restartText);
    says(askText(change), restartText);
    for (const near of nears) {
      says(changedText(change, 0, near), restartBeforeText);
      says(changedText(change, 3, near), restartText);
    }
    for (const how of hows) {
      says(stopping({ change, ...how, since: ago(59) }), restartText);
      says(stopping({ change, ...how, since: ago(60) }), restartNowText);
      says(stopping({ change, ...how, since: ago(59), restart_needed: true }), restartNowText);
      says(stopping({ change, ...how, since: ago(60), restart_needed: true }), restartNowText);
    }
  }
  says(notSeenText({ name: '報告' }), restartBeforeText);
  says(notSeenText({ name: '報告', inner_granted: true }), restartBeforeText);
  says(addedText('in_use'), restartBeforeText);
  says(addedText('unused'), restartBeforeText);
});

test('around: the closest authorized folder outside, and only real parts of a path', () => {
  const folder = (id: string, path: string) => ({ id, path, name: path.split('/').at(-1) ?? '' });
  const all = [folder('a', '/Users/fake/work'), folder('b', '/Users/fake/work/plan'), folder('c', '/Users/fake/work/plan/draft'), folder('d', '/Users/fake/work/planning')];
  expect(around('c', all)).toEqual({ outer: 'plan', inner: false });
  expect(around('a', all)).toEqual({ inner: true });
  expect(around('d', all)).toEqual({ outer: 'work', inner: false });
  expect(around('b', all)).toEqual({ outer: 'work', inner: true });
  expect(around('b', all.filter(each => each.id !== 'c'))).toEqual({ outer: 'work', inner: false });
  expect(around(undefined, all)).toEqual({ inner: false });
});
