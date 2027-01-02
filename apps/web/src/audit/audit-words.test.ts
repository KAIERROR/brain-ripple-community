import { readFileSync } from 'node:fs';

import { auditObjectKind } from '@brain-ripple/contracts/audit-records';
import { changeDraftRefusal } from '@brain-ripple/contracts/change-drafts';
import { expect, test } from 'vitest';

import { auditEventGroups, auditEventsWithoutFilter, eventWord, objectWord, reasonWord } from './audit-words.ts';

/** Every event that the server can write down, read from its own list. */
function writtenEvents(): string[] {
  const source = readFileSync(new URL('../../../../packages/audit/src/schema.ts', import.meta.url), 'utf8');
  const list = /export const auditActions = \[([\s\S]*?)\] as const/.exec(source)?.[1] ?? '';
  return [...list.matchAll(/'([a-z0-9_]+\.[a-z0-9_]+)'/g)].map(match => match[1] ?? '');
}

/** Every reason that the server can write down for a search that was refused, read from the same file. */
function searchRefusals(): string[] {
  const source = readFileSync(new URL('../../../../packages/audit/src/schema.ts', import.meta.url), 'utf8');
  const list = /service: z\.enum\([^)]*\),[^}]*?refused: z\.enum\(\[([^\]]*)\]\)/.exec(source)?.[1] ?? '';
  return [...list.matchAll(/'([a-z0-9_]+)'/g)].map(match => match[1] ?? '');
}
const refusedSearch = 'task.external_service_refused';
const otherEvent = 'task.external_service_unexpected';

test('every event that the server can write has words here, in one place only', () => {
  const written = writtenEvents();
  expect(written.length).toBeGreaterThan(200);
  const worded = [...auditEventGroups.flatMap(group => Object.keys(group.words)), ...Object.keys(auditEventsWithoutFilter)];
  expect(new Set(worded).size).toBe(worded.length);
  expect(written.filter(name => !worded.includes(name))).toEqual([]);
  expect(worded.filter(name => !written.includes(name))).toEqual([]);
});

test('a group of events fits in one question, which takes at most 50 names', () => {
  for (const { id, words } of auditEventGroups) expect(Object.keys(words).length, id).toBeLessThanOrEqual(50);
});

test('a code this page does not know gets general words, never the code itself', () => {
  expect(eventWord('robot.arrived')).toBe('其他事件');
  expect(objectWord('robot')).toBe('其他');
  for (const action of [refusedSearch, otherEvent]) expect(reasonWord('robot_tired', action), action).toBe('其他原因');
  for (const kind of auditObjectKind.options) expect(objectWord(kind), kind).not.toBe('其他');
  for (const code of changeDraftRefusal.options) expect(reasonWord(code, 'change_draft.refused'), code).not.toBe('其他原因');
});

test('every reason for a refused search has words of its own', () => {
  const words: Record<string, string> = {
    email: '搜尋字含有像 email 地址的內容',
    phone: '搜尋字含有像電話號碼的內容',
    national_id: '搜尋字含有像身分證或居留證號碼的內容',
    secret: '搜尋字含有像密碼或金鑰的內容',
    memory: '搜尋字有一段和記憶內容相同',
    invalid: '搜尋字是空的、太長，或不是文字',
  };
  expect(searchRefusals().sort()).toEqual(Object.keys(words).sort());
  for (const [code, word] of Object.entries(words)) expect(reasonWord(code, refusedSearch), code).toBe(word);
});

test('the words for a refused search are for that event only', () => {
  expect(reasonWord('secret', otherEvent)).toBe('機密資料');
  expect(reasonWord('email', otherEvent)).toBe('其他原因');
});

test('an event with words of its own still has the shared ones', () => {
  expect(reasonWord('timeout', refusedSearch)).toBe('等太久');
});

test('a code or an event named like a part of every object gets general words', () => {
  for (const name of ['constructor', 'toString']) {
    expect(reasonWord(name, refusedSearch), name).toBe('其他原因');
    expect(reasonWord(name, name), name).toBe('其他原因');
  }
});
