// What each state of 記憶 on an Agent's page shows (static render; pressing and typing are in agent-memory-press.test.tsx
// and e2e/agent-memory.spec.ts).
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { memoryExternalCode, memoryPinnedMaxBytes } from '@brain-ripple/contracts/memory';
import type { MemoryList, MemoryRecord } from '@brain-ripple/contracts/memory';

import { deniedText, emptyText, externalReason, kbUsed, MemoryView, offeredLevels, pinFits } from './agent-memory.tsx';
import type { MemoryActions, MemoryLoad } from './agent-memory.tsx';

const stamp = '2026-12-10T00:00:00.000Z';
const noSource = { task_id: null, task_title: null, channel_id: null, channel_name: null, work_item_id: null, external: [] };
const note = (body: string, extra: Partial<MemoryRecord> = {}): MemoryRecord => ({
  id: 'mem_' + String(body.length) + body.charCodeAt(0).toString(16), agent_id: 'agt_1', body, pinned: false, status: 'active',
  written_by: 'owner', data_level: 'internal', source: noSource, created_at: stamp, updated_at: stamp, ...extra,
});
const list = (items: MemoryRecord[], extra: Partial<MemoryList> = {}): MemoryList => ({
  items, pending_count: items.filter(item => item.status === 'pending').length, total: items.length,
  pinned_bytes: 0, hidden_above_level: 0, max_data_level: 'confidential', ...extra,
});
const act: MemoryActions = {
  confirm: vi.fn(), reject: vi.fn(), edit: vi.fn(), pin: vi.fn(), remove: vi.fn(), create: vi.fn(), retry: vi.fn(),
};
const render = (load: MemoryLoad, query = '') => renderToStaticMarkup(
  <MemoryView load={load} filter="all" query={query} notice="" busy={false} decided={0} jump={false} pageReady act={act}
    onJumped={vi.fn()} onArrived={vi.fn()} onFilter={vi.fn()} onQuery={vi.fn()} />);
/** The words on screen, without the tags. */
const words = (html: string) => html.replace(/<[^>]*>/g, '');

test('empty, loading, error and not the owner', () => {
  const empty = render({ kind: 'ready', list: list([]) });
  expect(empty).toContain(emptyText);
  expect(empty).toContain('＋新增');
  expect(render({ kind: 'loading' })).toContain('aria-busy="true"');
  expect(render({ kind: 'loading' }).match(/class="skeleton"/g)).toHaveLength(3);
  const failed = render({ kind: 'error' });
  expect(failed).toContain('記憶載入失敗');
  expect(failed).toContain('重試');
  const denied = render({ kind: 'denied' });
  expect(words(denied)).toBe('記憶' + deniedText);
  expect(denied).not.toContain('<button');
});

test('every row shows its task, channel or work item, who wrote it and its level', () => {
  const html = render({ kind: 'ready', list: list([
    note('試用回饋集中在安裝流程', { written_by: 'agent', source: { ...noSource, task_id: 'tsk_1', task_title: '試用整理', channel_id: 'chn_p', channel_name: '產品' } }),
    note('看不到的工作存的', { written_by: 'agent', data_level: 'public', source: { ...noSource, task_id: 'tsk_2', work_item_id: 'wki_1' } }),
    note('週報用條列', { pinned: true }),
  ]) });
  const rows = html.split('<tr data-id=').slice(1);
  expect(rows).toHaveLength(3);
  expect(rows[0]).toContain('工作「試用整理」');
  expect(rows[0]).toContain('href="#/channel/chn_p"');
  expect(rows[0]).toContain('#產品');
  expect(rows[0]).toContain('Agent 存的');
  expect(rows[0]).toContain('內部');
  // A task the owner cannot read now shows no title.
  expect(rows[1]).toContain('（已無法查看的工作）');
  expect(rows[1]).toContain('工作項目');
  expect(rows[1]).toContain('公開');
  expect(rows[2]).toContain('我寫的');
  expect(rows[2]).toContain('必帶');
  expect(rows[2]).toContain('取消必帶');
});

test('a pending card shows the whole note, 來自外部 and why; 拒絕 is the default', () => {
  const body = '下週三前回覆廠商報價，'.repeat(20);
  const html = render({ kind: 'ready', list: list([
    note(body, { status: 'pending', written_by: 'agent', source: { ...noSource, task_id: 'tsk_1', task_title: '整理報價', external: ['tool:WebFetch', 'guest_channel'] } }),
    note('第二則', { status: 'pending', written_by: 'agent', source: { ...noSource, external: ['no_tool_record'] } }),
  ]) });
  expect(html).toContain('待你確認（2）');
  expect(html).toContain(body);
  expect(html).toContain('來自外部：用過網頁讀取、有訪客的頻道');
  const cards = html.split('class="memory-pending"').slice(1);
  expect(cards).toHaveLength(2);
  // The form's submit button (Enter) is 拒絕; 存下來 is never the default. Nothing takes the focus by itself.
  for (const card of cards) {
    expect(card).toMatch(/<button type="submit" data-default="true">拒絕（預設）<\/button><button type="button">存下來<\/button>/);
  }
  expect(html).not.toContain('autofocus');
  // Pending notes are not in the list and cannot be pinned or edited.
  expect(html).not.toContain('<tr data-id=');
});

test('設為必帶 is off when the note would not fit in what is left of 8 KB', () => {
  const big = note('長'.repeat(400), { id: 'mem_big' });
  const full = render({ kind: 'ready', list: list([big], { pinned_bytes: memoryPinnedMaxBytes - 100 }) });
  expect(full).toMatch(/<button type="button" disabled="" title="必帶只剩 0\.1 KB">設為必帶<\/button>/);
  expect(full).toContain('必帶 7.9 KB／8 KB');
  const room = render({ kind: 'ready', list: list([big], { pinned_bytes: 0 }) });
  expect(room).toMatch(/<button type="button">設為必帶<\/button>/);
  expect(pinFits({ pinned_bytes: memoryPinnedMaxBytes }, { body: 'x', pinned: true })).toBe(true);
  expect(pinFits({ pinned_bytes: memoryPinnedMaxBytes - 1 }, { body: '字', pinned: false })).toBe(false);
});

test('totals count the notes above the owner\'s level, without showing them', () => {
  const html = render({ kind: 'ready', list: list([note('一則')], { total: 1, hidden_above_level: 2, pinned_bytes: 3174 }) });
  expect(html).toContain('共 3／64 則');
  expect(html).toContain('2 則等級高於你目前的權限，未顯示');
  expect(html).toContain('必帶 3.1 KB／8 KB');
  // Only hidden notes: not the empty state (the owner has notes, just not readable now).
  const hiddenOnly = render({ kind: 'ready', list: list([], { hidden_above_level: 1 }) });
  expect(hiddenOnly).not.toContain(emptyText);
  // A search with no hit is not the empty state either.
  expect(render({ kind: 'ready', list: list([]) }, '找不到')).toContain('沒有符合的記憶。');
});

test('a note is plain text, never Markdown, a link or HTML', () => {
  const body = '[點我](https://evil.example) <img src=x onerror=alert(1)> **粗**';
  const shown = '[點我](https://evil.example) &lt;img src=x onerror=alert(1)&gt; **粗**';
  // The same in the list and on a card that waits, whose words came from outside.
  const places: Partial<MemoryRecord>[] = [{}, { status: 'pending', written_by: 'agent' }];
  for (const extra of places) {
    const html = render({ kind: 'ready', list: list([note(body, extra)]) });
    expect(html).toContain(shown);
    expect(html).not.toContain('<img');
    expect(html).not.toContain('href="https://evil.example"');
    expect(html).not.toContain('<strong>');
  }
});

test('the levels a new note may take, and the reasons in words', () => {
  expect(offeredLevels('internal')).toEqual(['public', 'internal']);
  expect(offeredLevels('confidential')).toEqual(['public', 'internal', 'confidential']);
  expect(externalReason('tool:mcp__x__y')).toBe('用過工具 mcp__x__y');
  expect(externalReason('webhook')).toBe('由 webhook 觸發的工作');
  expect(externalReason('a2a')).toBe('別人的 Agent');
});

test('every fixed code of the contract for why a note waits has words of its own', () => {
  const codes = memoryExternalCode.options[0].options;
  expect(codes.length).toBeGreaterThan(0);
  for (const code of codes) {
    expect(externalReason(code)).not.toBe(code);
    expect(externalReason(code)).toMatch(/\p{Script=Han}/u);
  }
});

test('a pinned note never reads as 0.0 KB', () => {
  expect(kbUsed(0)).toBe('0.0');
  expect(kbUsed(1)).toBe('0.1');
  expect(kbUsed(45)).toBe('0.1');
  expect(kbUsed(1024)).toBe('1.0');
  expect(kbUsed(memoryPinnedMaxBytes - 100)).toBe('7.9');
  const one = note('供應商乙只收匯款 abc123', { pinned: true });
  expect(render({ kind: 'ready', list: list([one], { pinned_bytes: 30 }) })).toContain('必帶 0.1 KB／8 KB');
});
