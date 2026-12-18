import { expect, test } from 'vitest';

import { asFarAs, later, lateChanges, merge, missing, newestOnly, reachesBack, removedByAdmin, wentTo } from './message-merge.ts';

interface Row {
  id: string; body: string; created_at: string; edited_at: string | null; topic: string | null;
  deleted_at?: string | null; deleted_by?: 'author' | 'admin' | null;
}
const at = (minute: number) => new Date(Date.UTC(2026, 11, 9, 3, minute)).toISOString();
const row = (id: string, body: string, more: Partial<Row> = {}): Row =>
  ({ id, body, created_at: at(Number(id.slice(-1))), edited_at: null, topic: 'FAKE 報價', deleted_at: null, deleted_by: null, ...more });
const tombstone = (id: string, more: Partial<Row> = {}) => row(id, '', { deleted_at: at(30), deleted_by: 'admin', ...more });
const bodies = (rows: readonly Row[]) => rows.map(item => item.body);

test('a tombstone stays, whichever copy comes last', () => {
  const original = row('msg_1', 'FAKE 密碼 hunter2');
  const removed = tombstone('msg_1');
  expect(later(removed, original)).toBe(removed);
  expect(later(original, removed)).toBe(removed);
  expect(later(removed, row('msg_1', 'FAKE 密碼 hunter2（改）', { edited_at: at(40) }))).toBe(removed);
  // The core member's own view marks the line before the server's tombstone comes (deleted_by alone).
  const marked = row('msg_1', '', { deleted_by: 'admin' });
  expect(later(marked, original)).toBe(marked);
  // Two tombstones: the one that came last (the server's, with deleted_at).
  expect(later(marked, removed)).toBe(removed);
});

test('the remover at once sees nothing of the message: no text, files or @ objects', () => {
  const line = { ...row('msg_1', 'FAKE 密碼 hunter2'), mentions: ['usr_a'], files: [{ id: 'att_1', name: 'FAKE 薪資.xlsx' }],
    refs: [{ visible: true, id: 'wi_1', title: 'FAKE 工作' }] };
  const marked = removedByAdmin(line);
  expect(marked).toMatchObject({ id: 'msg_1', body: '', mentions: [], files: [], refs: [], deleted_by: 'admin' });
  expect(JSON.stringify(marked)).not.toMatch(/hunter2|薪資|工作/);
  // The old copy does not bring them back.
  expect(later(marked, removedByAdmin(line))).toMatchObject({ files: [], refs: [] });
  expect(later<{ id: string; created_at: string; edited_at: string | null; topic: string | null }>(marked, line)).toBe(marked);
});

test('of two copies that are not tombstones, the one edited later stays; otherwise the one that came last', () => {
  const first = row('msg_1', '舊內容');
  const edited = row('msg_1', '新內容', { edited_at: at(20) });
  const again = row('msg_1', '更新的內容', { edited_at: at(21) });
  expect(later(edited, first)).toBe(edited);
  expect(later(first, edited)).toBe(edited);
  expect(later(again, edited)).toBe(again);
  expect(later(edited, again)).toBe(again);
  const status = row('msg_1', '處理中');
  const done = row('msg_1', '已完成');
  expect(later(status, done)).toBe(done);
  expect(later(edited, { ...edited, body: '同一個時間' }).body).toBe('同一個時間');
  // Offsets are compared as times, not as text.
  const plusEight = row('msg_1', '台北時間', { edited_at: '2026-12-09T11:19:00.000+08:00' });
  expect(later(edited, plusEight)).toBe(edited);
});

test('merge: a page answered before the change does not put the old text back; new lines join in time order', () => {
  const list = [row('msg_1', '新內容', { edited_at: at(20) }), tombstone('msg_2'), row('msg_4', '即時收到的')];
  const stalePage = [row('msg_1', '舊內容'), row('msg_2', 'FAKE 密碼 hunter2'), row('msg_3', '沒變的')];
  expect(bodies(merge(list, stalePage))).toEqual(['新內容', '', '沒變的', '即時收到的']);
  // The catch-up after a reconnect goes through the same rule, in the other direction too.
  const freshPage = [row('msg_1', '再改一次', { edited_at: at(25) }), tombstone('msg_3')];
  expect(bodies(merge(merge(list, stalePage), freshPage))).toEqual(['再改一次', '', '', '即時收到的']);
});

test('changes that arrive while the first page is on its way go on the page when it lands', () => {
  const late = lateChanges<Row>();
  const over = late.reading();
  // The view has no lines yet: an edit, a removal by core members and a deletion by the author arrive.
  late.changed(row('msg_1', '新內容', { edited_at: at(20) }));
  late.changed(tombstone('msg_2'));
  late.changed(tombstone('msg_3', { deleted_by: 'author' }));
  // One for a message older than the page: it adds no line.
  late.changed(row('msg_9', '很久以前那則改了', { edited_at: at(22) }));
  const page = [row('msg_1', '舊內容'), row('msg_2', 'FAKE 密碼 hunter2'), row('msg_3', '作者自己刪的'), row('msg_4', '沒變的')];
  const shown = late.landing().settle(merge([], page));
  expect(bodies(shown)).toEqual(['新內容', '', '', '沒變的']);
  expect(shown.map(item => item.deleted_by)).toEqual([null, 'admin', 'author', null]);
  over();
});

test('a page newer than a kept change keeps its own copy; a tie goes to the change', () => {
  const late = lateChanges<Row>();
  const over = late.reading();
  late.changed(row('msg_1', '第一次編輯', { edited_at: at(20) }));
  late.changed(row('msg_2', '已完成'));
  late.changed(row('msg_3', '編輯過', { edited_at: at(20) }));
  const page = [
    row('msg_1', '第二次編輯', { edited_at: at(21) }), // answered after a second edit whose event is still to come
    row('msg_2', '處理中'), // an Agent task's status line: rewritten without an edit time
    tombstone('msg_3'), // removed after that edit
  ];
  expect(bodies(late.landing().settle(merge([], page)))).toEqual(['第二次編輯', '已完成', '']);
  over();
});

test('two changes to one message during a read: the later one is kept, in either order of arrival', () => {
  for (const order of [[0, 1], [1, 0]] as const) {
    const late = lateChanges<Row>();
    const over = late.reading();
    const changes = [row('msg_1', '第一次編輯', { edited_at: at(20) }), tombstone('msg_1')];
    for (const index of order) late.changed(changes[index] ?? tombstone('msg_1'));
    expect(bodies(late.landing().settle([row('msg_1', '舊內容')]))).toEqual(['']);
    over();
  }
});

test('nothing is kept outside a read, and what was kept goes when every read is over', () => {
  const late = lateChanges<Row>();
  late.changed(tombstone('msg_1'));
  late.renamed({ message_id: 'msg_1', topic: '已由管理員移除 · 0a1b2c' });
  const page = [row('msg_1', '沒在讀的時候收到的事件')];
  expect(late.landing().settle(page)).toEqual(page);
  expect(late.landing().renames).toEqual([]);

  const first = late.reading();
  const second = late.reading();
  late.changed(tombstone('msg_1'));
  first();
  first(); // counted once
  // The other read is still on its way: its page gets the change.
  expect(bodies(late.landing().settle(page))).toEqual(['']);
  second();
  expect(late.landing().settle(page)).toEqual(page);
});

test('a landing is a copy: a list put together later does not lose it when the read ends', () => {
  const late = lateChanges<Row>();
  const over = late.reading();
  late.changed(tombstone('msg_1'));
  const { settle } = late.landing();
  over();
  expect(bodies(settle([row('msg_1', 'FAKE 密碼 hunter2')]))).toEqual(['']);
});

test('reconnect: a removal and an edit made while away go on the lines already shown', () => {
  const held = [row('msg_1', 'FAKE 密碼 hunter2'), row('msg_2', '舊內容'), row('msg_3', '沒有改的')];
  const page = [tombstone('msg_1'), row('msg_2', '新內容', { edited_at: at(20) }), row('msg_3', '沒有改的')];
  expect(bodies(merge(held, page))).toEqual(['', '新內容', '沒有改的']);
  expect(missing(held, page, false)).toEqual([]);
});

test('reconnect, one topic: lines its newest page should have and does not have went to another topic', () => {
  const secretTopic = 'FAKE 誤貼金鑰 sk-test';
  const held = [1, 2, 3, 4].map(n => row('msg_' + String(n), n === 1 ? 'FAKE 密碼 hunter2' : '回覆 ' + String(n), { topic: secretTopic }));
  const ids = (rows: readonly Row[]) => rows.map(item => item.id);
  // The topic was renamed: nothing is left under the old name.
  expect(ids(missing(held, [], false))).toEqual(['msg_1', 'msg_2', 'msg_3', 'msg_4']);
  // Someone used the old name again since: the page has that new line only, and it is all there is.
  expect(missing(held, [row('msg_9', '新的', { topic: secretTopic })], false)).toHaveLength(4);
  // Nothing changed: no line is missing, whether the page is the whole topic or its newest part.
  expect(missing(held, held, false)).toEqual([]);
  expect(missing(held, held.slice(2), true)).toEqual([]);
  // A page with more before it says nothing about older lines, only about those after its oldest line.
  expect(ids(missing(held, held.slice(2, 3), true))).toEqual(['msg_4']);
  // Written in the same instant as the page's oldest line: maybe just before the page, so not missing.
  const twin = row('msg_0', '同一刻', { topic: secretTopic, created_at: at(3) });
  expect(ids(missing([twin, ...held], held.slice(2, 3), true))).toEqual(['msg_4']);
});

// msg_2 was stored before msg_3 but begun after it, and the topic's newest page starts at msg_3.
const crossed = [row('msg_1', '更早的'), row('msg_2', '同時送出的另一則', { created_at: at(4) }), row('msg_3', '這頁的第一則'), row('msg_5', '最新')];
const crossedPage = { items: crossed.slice(2), has_more: true };

test('reconnect, one topic: a line just before the page, begun after the oldest line of the page, has not left the topic', async () => {
  expect(missing(crossed, crossedPage.items, true).map(line => line.id)).toEqual(['msg_2']);
  const asked: string[] = [];
  const before = (id: string) => { asked.push(id); return Promise.resolve(crossed.slice(0, 2)); };
  // The channel's newest page is full of other topics.
  expect(await wentTo(crossed, crossedPage, 'FAKE 報價', () => Promise.resolve([{ id: 'msg_9', topic: '別的' }]), before)).toBeUndefined();
  expect(asked).toEqual(['msg_3']);
});

test('reconnect, one topic: lines that did leave it take the view along, and nothing more is read without a doubt', async () => {
  const none = () => Promise.reject(new Error('not asked'));
  const away = () => Promise.resolve([{ id: 'msg_9', topic: '別的' }]);
  // Nothing is missing: no read at all.
  expect(await wentTo(crossed, { items: crossed, has_more: false }, 'FAKE 報價', none, none)).toBeUndefined();
  // Found on the channel's newest page: under the new name, or still under this one.
  expect(await wentTo(crossed, crossedPage, 'FAKE 報價', () => Promise.resolve([{ id: 'msg_2', topic: '新名稱' }]), none)).toEqual({ to: '新名稱' });
  expect(await wentTo(crossed, crossedPage, 'FAKE 報價', () => Promise.resolve([{ id: 'msg_2', topic: 'FAKE 報價' }]), none)).toBeUndefined();
  // The old name was used again since, for more than a page: the page before has new lines only.
  const again = { items: [row('msg_7', '新的'), row('msg_8', '新的')], has_more: true };
  const held = [...crossed, row('msg_9', '改名前的最後一則')];
  expect(await wentTo(held, again, 'FAKE 報價', () => Promise.resolve([]), () => Promise.resolve([row('msg_6', '新的')]))).toEqual({ to: undefined });
  // One line is on the page before, another is not: it did leave.
  expect(await wentTo([...crossed, row('msg_4', '改到別的主題')], crossedPage, 'FAKE 報價', away, () => Promise.resolve(crossed.slice(0, 2))))
    .toEqual({ to: undefined });
  // Nothing is left under the name, and there is no page before.
  expect(await wentTo(crossed, { items: [], has_more: false }, 'FAKE 報價', away, none)).toEqual({ to: undefined });
});

test('reconnect: the view keeps the newest page, what came after it and nothing older', () => {
  const held = [row('msg_1', 'FAKE 密碼 hunter2'), row('msg_2', '舊的'), row('msg_3', '舊內容'), row('msg_4', '沒有改的')];
  const page = [row('msg_3', '新內容', { edited_at: at(20) }), row('msg_4', '沒有改的')];
  expect(bodies(newestOnly(held, page))).toEqual(['新內容', '沒有改的']);
  // A message that came by its event while the page was on its way is newer than the page: it stays.
  expect(bodies(newestOnly([...held, row('msg_5', '剛到的')], page))).toEqual(['新內容', '沒有改的', '剛到的']);
  // A line the view marked as removed before the page was read (the page still has the text): the rule of `later`.
  const marked = row('msg_4', '', { deleted_by: 'admin' });
  expect(bodies(newestOnly([...held.slice(0, 3), marked], [page[0] ?? marked, row('msg_4', 'FAKE 密碼 hunter2')]))).toEqual(['新內容', '']);
  // Nothing was written yet: what the view has came by events.
  expect(bodies(newestOnly([row('msg_5', '剛到的')], []))).toEqual(['剛到的']);
});

test('the first connection: read back to the oldest line on screen, and nothing comes in above it', () => {
  const held = [row('msg_3', '搜尋結果'), row('msg_4', '目前最新')];
  const newest = [row('msg_4', '目前最新'), row('msg_5', '連線前送出')];
  expect(reachesBack(newest, held)).toBe(false);
  const back = merge([row('msg_2', '更早的'), row('msg_3', '搜尋結果')], newest);
  expect(reachesBack(back, held)).toBe(true);
  expect(bodies(newestOnly(held, asFarAs(back, held)))).toEqual(['搜尋結果', '目前最新', '連線前送出']);
  expect(reachesBack([], held)).toBe(false);
});
