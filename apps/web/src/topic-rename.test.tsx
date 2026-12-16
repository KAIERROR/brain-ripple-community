import { expect, test } from 'vitest';

import { lateChanges, merge } from './message-merge.ts';
import { holdsOpening, renamedFrom, renameLines } from './topic-rename.ts';

const renamed = '已由管理員移除 · 0a1b2c';
const lines = [
  { id: 'msg_a', topic: 'other' },
  { id: 'msg_b', topic: 'FAKE secret topic' },
  { id: 'msg_c', topic: 'FAKE secret topic' },
  { id: 'msg_d', topic: null },
];

test('the opening message is loaded: its topic is the old name', () => {
  expect(holdsOpening(lines, 'msg_b')).toBe(true);
  expect(renamedFrom(lines, 'msg_b', renamed)).toBe('FAKE secret topic');
});

test('a line already renamed, or without a topic, is nothing to rename', () => {
  expect(renamedFrom([{ id: 'msg_b', topic: renamed }], 'msg_b', renamed)).toBeUndefined();
  expect(renamedFrom(lines, 'msg_d', renamed)).toBeUndefined();
});

test('review the opening message is further back; a loaded line of the topic newest page gives the old name', () => {
  expect(holdsOpening(lines, 'msg_old')).toBe(false);
  expect(renamedFrom(lines, 'msg_old', renamed)).toBeUndefined();
  expect(renamedFrom(lines, 'msg_old', renamed, new Set(['msg_x', 'msg_c']))).toBe('FAKE secret topic');
  // None of the renamed topic is loaded here: nothing changes.
  expect(renamedFrom(lines, 'msg_old', renamed, new Set(['msg_x', 'msg_y']))).toBeUndefined();
});

test('renames only the lines of the old topic', () => {
  expect(renameLines(lines, 'FAKE secret topic', renamed).map(line => line.topic))
    .toEqual(['other', renamed, renamed, null]);
});

interface Row {
  id: string; body: string; created_at: string; edited_at: string | null; topic: string | null;
  deleted_at?: string | null; deleted_by?: 'author' | 'admin' | null;
}
const at = (minute: number) => new Date(Date.UTC(2026, 11, 9, 3, minute)).toISOString();
const row = (id: string, body: string, more: Partial<Row> = {}): Row =>
  ({ id, body, created_at: at(Number(id.slice(-1))), edited_at: null, topic: 'FAKE 報價', deleted_at: null, deleted_by: null, ...more });
const tombstone = (id: string, more: Partial<Row> = {}) => row(id, '', { deleted_at: at(30), deleted_by: 'admin', ...more });
const bodies = (rows: readonly Row[]) => rows.map(item => item.body);

test('a removal that renamed its topic during the read renames the page before its tombstone goes on', () => {
  const late = lateChanges<Row>();
  const over = late.reading();
  // The order the server sends them in: the rename, then the tombstone (which already has the new name).
  late.renamed({ message_id: 'msg_1', topic: renamed });
  late.changed(tombstone('msg_1', { topic: renamed }));
  const page = [
    row('msg_1', 'FAKE 密碼 hunter2', { topic: 'FAKE hunter2 怎麼設' }),
    row('msg_2', '同一個主題的回覆', { topic: 'FAKE hunter2 怎麼設' }),
    row('msg_3', '別的主題', { topic: '一般' }),
  ];
  const landing = late.landing();
  const shown = landing.settle(merge([], page));
  expect(landing.renames).toEqual([{ message_id: 'msg_1', topic: renamed }]);
  expect(shown.map(item => item.topic)).toEqual([renamed, renamed, '一般']);
  expect(bodies(shown)).toEqual(['', '同一個主題的回覆', '別的主題']);
  expect(JSON.stringify(shown)).not.toContain('hunter2');
  over();
});

test('an old name the view already found is put on an older page read before the rename', () => {
  const late = lateChanges<Row>();
  const over = late.reading();
  late.renamed({ message_id: 'msg_0', topic: renamed }); // the opening message is further back than this page
  late.named('FAKE hunter2 怎麼設', renamed);
  const older = [row('msg_1', '較早的回覆', { topic: 'FAKE hunter2 怎麼設' }), row('msg_2', '別的主題', { topic: '一般' })];
  expect(late.landing().settle(older).map(item => item.topic)).toEqual([renamed, '一般']);
  over();
  expect(late.landing().settle(older).map(item => item.topic)).toEqual(['FAKE hunter2 怎麼設', '一般']);
});

test('a reply edited or removed just before its topic was renamed does not bring the old name back', () => {
  const old = 'FAKE hunter2 怎麼設';
  const replies = [row('msg_2', '回覆新文', { topic: old, edited_at: at(20) }), tombstone('msg_2', { topic: old })];
  const before = [row('msg_1', 'FAKE 密碼 hunter2', { topic: old }), row('msg_2', '回覆舊文', { topic: old })];
  const after = [tombstone('msg_1', { topic: renamed }), row('msg_2', '回覆舊文', { topic: renamed })];
  for (const reply of replies) {
    for (const page of [before, after]) {
      const late = lateChanges<Row>();
      const over = late.reading();
      late.changed(reply);
      late.renamed({ message_id: 'msg_1', topic: renamed });
      late.changed(tombstone('msg_1', { topic: renamed }));
      const shown = late.landing().settle(merge([], page));
      expect(shown.map(item => item.topic)).toEqual([renamed, renamed]);
      expect(bodies(shown)).toEqual(['', reply.body]);
      expect(JSON.stringify(shown)).not.toContain('hunter2');
      over();
    }
  }
});
