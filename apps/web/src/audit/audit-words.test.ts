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
  expect(reasonWord('robot_tired')).toBe('其他原因');
  for (const kind of auditObjectKind.options) expect(objectWord(kind), kind).not.toBe('其他');
  for (const code of changeDraftRefusal.options) expect(reasonWord(code), code).not.toBe('其他原因');
});
