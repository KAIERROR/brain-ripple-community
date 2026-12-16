import { renderToStaticMarkup } from 'react-dom/server';
import { assert, expect, test, vi } from 'vitest';

import { ApiFailure } from './api.ts';
import { changedUnderYou, maxRedoNote } from './dispatch-api.ts';
import { DispatchCard, dispatchActions } from './dispatch-card.tsx';
import { createMockDispatch } from './mock-dispatch.ts';

const me = { id: 'usr_demo_me', name: '示範用戶' };

async function find(api: ReturnType<typeof createMockDispatch>, title: string) {
  const card = (await api.list()).find(row => row.title === title);
  assert.isDefined(card);
  return card;
}

function render(api: ReturnType<typeof createMockDispatch>, card: Awaited<ReturnType<typeof find>>) {
  return renderToStaticMarkup(<DispatchCard card={card} me={me.id} now={Date.now()} api={api}
    name={party => api.partyName?.(party) ?? '成員'} onChanged={vi.fn()} onReload={vi.fn()} />);
}

test('dispatched work goes to 待驗收 with a 72-hour auto-accept time, and the executor cannot accept it', async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '整理已過期限的訪談');
  expect(dispatchActions(card, me.id)).toMatchObject({ submit: true, complete: false, review: false });
  await expect(api.act(card, { type: 'complete', summary: '略過驗收' })).rejects.toMatchObject({ status: 403 });
  await expect(api.act(card, { type: 'submit', summary: ' ' })).rejects.toThrow();
  const sent = await api.act(card, { type: 'submit', summary: '整理好了' });
  expect(sent).toMatchObject({ status: 'submitted', overdue: false });
  assert.isNotNull(sent.submitted_at);
  assert.isNotNull(sent.auto_accept_at);
  expect(Date.parse(sent.auto_accept_at) - Date.parse(sent.submitted_at)).toBe(72 * 3_600_000);
  expect(dispatchActions(sent, me.id)).toMatchObject({ review: false, submit: false, return: false, transfer: false });
  await expect(api.act(sent, { type: 'review', accept: true, note: '' })).rejects.toMatchObject({ status: 403 });
  const html = render(api, sent);
  expect(html).toContain('已送驗收，等交付助理（專案主管）驗收');
  expect(html).toContain('（台北時間）');
  expect(html).not.toContain('>驗收</button>');
});

test('the asker reviews: 退回修改 needs a note and goes back to 進行中; 驗收 finishes and archives', async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '等你驗收的訪談整理');
  expect(dispatchActions(card, me.id, api.outcome?.(card.id))).toMatchObject({ review: true, submit: false });
  const html = render(api, card);
  expect(html).toContain('交付助理（專案主管）沒有把握，改問你驗收');
  expect(html).toContain('>驗收</button>');
  expect(html).toContain('>退回修改</button>');
  expect(html).toContain('3 天沒有回覆會自動驗收');
  expect(html).toContain('12 則訪談整理成 5 個主題');
  await expect(api.act(card, { type: 'review', accept: false, note: ' ' })).rejects.toMatchObject({ status: 422 });
  const redo = await api.act(card, { type: 'review', accept: false, note: '請補上原話出處' });
  expect(redo).toMatchObject({ status: 'in_progress', submitted_at: null, auto_accept_at: null });
  expect(api.outcome?.(redo.id)).toMatchObject({ redoNote: '請補上原話出處', redoCount: 1, askedOrigin: false });
  expect(render(api, redo)).toContain('第 1 次修改。驗收退回修改：請補上原話出處');

  const again = createMockDispatch(me);
  const accepted = await again.act(await find(again, '等你驗收的訪談整理'), { type: 'review', accept: true, note: '' });
  expect(accepted.status).toBe('done');
  expect(again.outcome?.(accepted.id)).toMatchObject({ archivedTo: '「新版官網」專案知識空間' });
  expect(render(again, accepted)).toContain('成果已歸檔到「新版官網」專案知識空間');
});

test('work you dispatched to yourself finishes in one step, with no 待驗收', async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '自己交給自己的筆記');
  expect(dispatchActions(card, me.id)).toMatchObject({ complete: true, submit: false, review: false });
  expect(render(api, card)).toContain('>完成</button>');
  expect(render(api, card)).not.toContain('完成，請驗收');
  await expect(api.act(card, { type: 'submit', summary: '好了' })).rejects.toMatchObject({ status: 403 });
  const done = await api.act(card, { type: 'complete', summary: '好了' });
  expect(done.status).toBe('done');
  expect(api.outcome?.(done.id)?.archivedTo).toBeDefined();
});

test('three days without an answer accepts automatically and says so', async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '過了三天的週報');
  expect(card.status).toBe('done');
  expect(api.outcome?.(card.id)).toMatchObject({ autoAccepted: true });
  const html = render(api, card);
  expect(html).toContain('>已自動驗收</span>');
  expect(html).toContain('3 天沒有回覆，系統代為驗收');
});

test('B12 reaches the original asker only after the dispatching Agent asks; until then the Agent reviews', async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '交付助理還在驗收的問卷');
  expect(dispatchActions(card, me.id, api.outcome?.(card.id))).toMatchObject({ review: false });
  await expect(api.act(card, { type: 'review', accept: true, note: '' })).rejects.toMatchObject({ status: 403 });
  const html = render(api, card);
  expect(html).toContain('已送驗收，等交付助理（專案主管）驗收');
  expect(html).not.toContain('>驗收</button>');
});

test('the executor never reviews their own work, even as the dispatcher or the asked asker', async () => {
  const api = createMockDispatch(me);
  const asked = await find(api, '等你驗收的訪談整理');
  const outcome = api.outcome?.(asked.id);
  expect(dispatchActions(asked, me.id, outcome)).toMatchObject({ review: true });
  const executor = { kind: 'user' as const, id: me.id };
  expect(dispatchActions({ ...asked, assignee: executor }, me.id, outcome)).toMatchObject({ review: false });
  const byMe = { ...asked, dispatcher: executor };
  expect(dispatchActions(byMe, me.id)).toMatchObject({ review: true });
  expect(dispatchActions({ ...byMe, assignee: executor }, me.id)).toMatchObject({ review: false, complete: false });
});

test('F3-1: an Agent split the asker\'s work back to them; that 自派卡 also finishes in one step', async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '自己提問也自己接手的工作');
  expect(card.dispatcher.kind).toBe('agent');
  expect(dispatchActions(card, me.id)).toMatchObject({ complete: true, submit: false });
  await expect(api.act(card, { type: 'submit', summary: '整理好了' })).rejects.toMatchObject({ status: 403 });
  expect(await api.act(card, { type: 'complete', summary: '整理好了' })).toMatchObject({ status: 'done' });
  const handedOver = { ...card, origin_user_id: 'usr_demo_origin' };
  expect(dispatchActions(handedOver, me.id)).toMatchObject({ complete: false, submit: true });
});

test('F3-2/3: 退回修改 notes stop at 1000 characters, and NOT_SUBMITTED reloads like CARD_CHANGED', async () => {
  const api = createMockDispatch(me);
  const card = await find(api, '等你驗收的訪談整理');
  expect(maxRedoNote).toBe(1000);
  await expect(api.act(card, { type: 'review', accept: false, note: '改'.repeat(1001) })).rejects.toMatchObject({ status: 400 });
  const done = await api.act(card, { type: 'review', accept: true, note: '' });
  const late = api.act(done, { type: 'review', accept: true, note: '' });
  await expect(late).rejects.toMatchObject({ status: 409, code: 'NOT_SUBMITTED' });
  expect(changedUnderYou(await late.catch((failure: unknown) => failure))).toBe(true);
  expect(changedUnderYou(new ApiFailure(409, undefined, 'CARD_CHANGED'))).toBe(true);
  expect(changedUnderYou(new ApiFailure(403))).toBe(false);
});

test("F3-5: only the parent's 交辦人 may write 成果總整理; anyone else reads it and gets 403 on save", async () => {
  const api = createMockDispatch(me, 'usr_demo_origin');
  const rollup = api.rollup ? await api.rollup('wi_demo_parent') : undefined;
  expect(rollup?.can_edit).toBe(false);
  await expect(api.saveRollupNote?.('wi_demo_parent', rollup?.version ?? 1, '不該寫進去')).rejects.toMatchObject({ status: 403 });
  expect((await createMockDispatch(me).rollup?.('wi_demo_parent'))?.can_edit).toBe(true);
});

test('成果總整理 links the children\'s results, hides what you cannot read, and keeps one note by version', async () => {
  const api = createMockDispatch(me);
  const rollup = (id: string) => api.rollup ? api.rollup(id) : Promise.reject(new Error('no rollup'));
  const save = (version: number, note: string) => api.saveRollupNote
    ? api.saveRollupNote('wi_demo_parent', version, note) : Promise.reject(new Error('no rollup'));
  await expect(rollup('wi_demo_other')).rejects.toMatchObject({ status: 404 });
  const first = await rollup('wi_demo_parent');
  expect(first.note).toBeNull();
  expect(first.links).toEqual([expect.objectContaining({ visible: true, title: '檢查試用成果' }), { visible: false }]);
  const hidden = first.links.find(link => !link.visible);
  expect(hidden && Object.keys(hidden)).toEqual(['visible']);
  await api.act(await find(api, '等你驗收的訪談整理'), { type: 'review', accept: true, note: '' });
  const grown = await rollup('wi_demo_parent');
  expect(grown.links.filter(link => link.visible)).toHaveLength(2);
  const saved = await save(grown.version, '訪談整理完成，重點見兩個子成果。');
  expect(saved).toMatchObject({ note: '訪談整理完成，重點見兩個子成果。', version: grown.version + 1 });
  await expect(save(grown.version, '舊版本')).rejects.toMatchObject({ status: 409 });
});
