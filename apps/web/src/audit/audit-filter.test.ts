import { auditRecordQuery } from '@brain-ripple/contracts/audit-records';
import { expect, test } from 'vitest';

import { auditAddress } from './audit-api.ts';
import { localTime, readRange, searchOf, since, viewOf, withView } from './audit-filter.ts';
import type { AuditFilter } from './audit-filter.ts';
import { auditEventGroups } from './audit-words.ts';

// The server's own list. A plain import would check that package with the stricter type settings of this one.
const [server] = Object.values(import.meta.glob<{ shownAuditActions: readonly string[] }>(
  '../../../../packages/audit/src/visibility.ts', { eager: true }));

const computer = Object.keys(auditEventGroups.find(group => group.id === 'computer')?.words ?? {});

test('a view sets the events and the outcome, and leaves who and when as they are', () => {
  const kept: AuditFilter = { person: 'usr_bob', from: '2026-12-20T00:00:00.000Z' };
  expect(withView({ ...kept, events: 'members' }, 'computer')).toEqual({ ...kept, events: 'computer' });
  expect(withView({ ...kept, events: 'computer' }, 'blocked')).toEqual({ ...kept, blocked: true });
  expect(withView({ ...kept, blocked: true }, 'all')).toEqual(kept);
});

test('the pressed view is the one the conditions make; other conditions press none', () => {
  expect(viewOf({ person: 'usr_bob' })).toBe('all');
  expect(viewOf({ events: 'computer' })).toBe('computer');
  expect(viewOf({ blocked: true })).toBe('blocked');
  expect(viewOf({ events: 'members' })).toBeUndefined();
  expect(viewOf({ events: 'computer', blocked: true })).toBeUndefined();
});

test('what is asked of the server holds each condition and nothing else, and the contract takes it', () => {
  expect(searchOf({})).toEqual({});
  const search = searchOf({ events: 'computer', blocked: true, person: 'usr_bob',
    from: '2026-12-20T00:00:00.000Z', to: '2026-12-21T00:00:00.000Z' });
  expect(search).toEqual({ action: computer, result: 'blocked', actor_id: 'usr_bob',
    from: '2026-12-20T00:00:00.000Z', to: '2026-12-21T00:00:00.000Z' });
  expect(auditRecordQuery.safeParse(search).success).toBe(true);
});

test('the kinds of event ask for every event that the server lists, once, and for no other; it refuses a question that names another', () => {
  const asked = auditEventGroups.map(group => searchOf({ events: group.id }));
  expect(asked.flatMap(search => search.action ?? []).sort()).toEqual([...server?.shownAuditActions ?? []].sort());
  for (const search of asked) expect(auditRecordQuery.safeParse(search).success, search.action?.[0]).toBe(true);
});

test('the address repeats the name of a condition with several values', () => {
  expect(auditAddress({})).toBe('/api/audit-records');
  const address = new URL(auditAddress({ ...searchOf({ events: 'computer', person: 'usr_bob' }), cursor: 'aud_1' }), 'http://localhost');
  expect(address.pathname).toBe('/api/audit-records');
  expect(address.searchParams.getAll('action')).toEqual(computer);
  expect(address.searchParams.get('actor_id')).toBe('usr_bob');
  expect(address.searchParams.get('cursor')).toBe('aud_1');
});

test('the time fields give back the moment they were filled with; an empty field is no limit', () => {
  const from = '2026-12-20T03:15:00.000Z';
  expect(readRange(localTime(from), '')).toEqual({ from });
  expect(readRange('', localTime(from))).toEqual({ to: from });
  expect(readRange('', '')).toEqual({});
});

test('a range that ends before it starts, or cannot be read, is told and not asked', () => {
  expect(readRange('2026-12-21T10:00', '2026-12-20T10:00')).toBe('「從」要早於「早於」的時間。');
  expect(readRange('2026-12-21T10:00', '2026-12-21T10:00')).toBe('「從」要早於「早於」的時間。');
  expect(readRange('soon', '')).toBe('時間看不懂，請重新選一次。');
});

test('a ready range starts that long ago and has no end', () => {
  const now = Date.parse('2026-12-24T00:00:00.000Z');
  expect(since({ person: 'usr_bob', to: '2026-12-01T00:00:00.000Z' }, 24 * 3_600_000, now))
    .toEqual({ person: 'usr_bob', from: '2026-12-23T00:00:00.000Z' });
});
