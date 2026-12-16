import { renderToStaticMarkup } from 'react-dom/server';
import { assert, expect, test, vi } from 'vitest';

import { ApiFailure } from './api.ts';
import { DispatchCard, dispatchActions, dispatchState } from './dispatch-card.tsx';
import { createMockDispatch } from './mock-dispatch.ts';

const me = { id: 'usr_demo_me', name: '示範用戶' };

test('the assignee stays assigned while a transfer waits, and withdrawal restores the accepted state', async () => {
  const api = createMockDispatch(me);
  const card = (await api.list()).find(row => row.title === '核對交付清單');
  assert.isDefined(card);
  const target = (await api.candidates(card.id)).at(0);
  assert.isDefined(target);
  const pending = await api.act(card, { type: 'transfer', to: target.party, reason: '同一份資料' });
  expect(pending.status).toBe('transfer_pending');
  expect(pending.assignee).toEqual(card.assignee);
  expect(pending.transfer_count).toBe(card.transfer_count);
  expect(dispatchActions(pending, me.id)).toMatchObject({ accept: false, transfer: false, withdraw: true, decide: false });
  await expect(api.act(card, { type: 'return', code: 'other', reason: '版本過時' }))
    .rejects.toMatchObject({ code: 'CARD_CHANGED' });
  const restored = await api.act(pending, { type: 'withdraw' });
  expect(restored).toMatchObject({ status: 'in_progress', assignee: card.assignee, pending_transfer: null });
});

test('approval moves the card and counts one transfer; rejection keeps the original assignee and reason', async () => {
  const api = createMockDispatch(me);
  const review = (await api.list()).find(row => row.title === '核准變更接手人');
  assert.isDefined(review);
  expect(dispatchActions(review, me.id)).toMatchObject({ decide: true, withdraw: false, return: false });
  await expect(api.act(review, { type: 'decide', approve: false, note: ' ' })).rejects.toBeInstanceOf(ApiFailure);
  const declined = await api.act(review, { type: 'decide', approve: false, note: '請由原接手人繼續' });
  expect(declined.assignee).toEqual(review.assignee);
  expect(declined.transfer_count).toBe(0);
  expect(declined.events.at(-1)?.note).toBe('請由原接手人繼續');

  const again = createMockDispatch(me);
  const pending = (await again.list()).find(row => row.id === review.id);
  assert.isDefined(pending);
  const approved = await again.act(pending, { type: 'decide', approve: true, note: '' });
  expect(approved).toMatchObject({ status: 'pending', assignee: pending.pending_transfer?.to, transfer_count: 1, pending_transfer: null });
});

test('cap and hidden upstream work are shown without exposing an id or offering a transfer', async () => {
  const api = createMockDispatch(me);
  const card = (await api.list()).find(row => row.transfer_count === 3);
  assert.isDefined(card);
  const html = renderToStaticMarkup(<DispatchCard card={card} me={me.id} now={Date.now()} api={api}
    name={() => '示範用戶'} onChanged={vi.fn()} onReload={vi.fn()} />);
  expect(html).toContain('你看不到的工作');
  expect(html).toContain('disabled="">申請轉交');
  expect(html).not.toContain('wi_demo');
  const displaced = (await api.list()).find(row => row.title === '已交給小林的紀錄');
  assert.isDefined(displaced);
  expect(dispatchState(displaced, me.id)).toBe('已轉交');
  expect(dispatchActions(displaced, me.id).accept).toBe(false);
});

test('S5b1-F2 QA-1: no 「退回工作」 while a transfer waits, as the server refuses it', async () => {
  const api = createMockDispatch(me);
  const waiting = (await api.list()).find(row => row.title === '更新專案資料');
  assert.isDefined(waiting);
  expect(dispatchActions(waiting, me.id)).toMatchObject({ return: false, withdraw: true, transfer: false });
  await expect(api.act(waiting, { type: 'return', code: 'other', reason: '不做了' })).rejects.toMatchObject({ status: 403 });
  const html = renderToStaticMarkup(<DispatchCard card={waiting} me={me.id} now={Date.now()} api={api}
    name={() => '示範用戶'} onChanged={vi.fn()} onReload={vi.fn()} />);
  expect(html).toContain('要退回，請先撤回轉交申請。');
  expect(html).not.toContain('退回工作');
});

test('S5b1-F2 QA-2: an asker who is also the executor decides on their own transfer', async () => {
  const api = createMockDispatch(me);
  const own = (await api.list()).find(row => row.title === '自己提問也自己接手的工作');
  assert.isDefined(own);
  const target = (await api.candidates(own.id)).at(0);
  assert.isDefined(target);
  const pending = await api.act(own, { type: 'transfer', to: target.party, reason: '小林比較熟' });
  expect(dispatchActions(pending, me.id)).toMatchObject({ withdraw: true, decide: true });
  const html = renderToStaticMarkup(<DispatchCard card={pending} me={me.id} now={Date.now()} api={api}
    name={() => '示範用戶'} onChanged={vi.fn()} onReload={vi.fn()} />);
  expect(html).toContain('同意轉交');
  const approved = await api.act(pending, { type: 'decide', approve: true, note: '' });
  expect(approved).toMatchObject({ status: 'pending', assignee: target.party, transfer_count: 1 });
});

test('S5b1-F2 QA-3: a bystander gets no button, and the asker of a person-dispatched card cannot decide or confirm it', async () => {
  const api = createMockDispatch(me);
  const card = (await api.list()).find(row => row.title === '同事之間的派工');
  assert.isDefined(card);
  const none = { accept: false, return: false, transfer: false, submit: false, withdraw: false, decide: false, confirm: false };
  expect(dispatchActions(card, me.id)).toMatchObject(none);
  const html = renderToStaticMarkup(<DispatchCard card={card} me={me.id} now={Date.now()} api={api}
    name={() => '示範用戶'} onChanged={vi.fn()} onReload={vi.fn()} />);
  expect(html).not.toContain('<button');

  const transfer = { id: 'dtr_demo_x', from: card.assignee, to: { kind: 'user' as const, id: 'usr_demo_other2' }, reason: '換人',
    status: 'pending' as const, decided_at: null, decided_by_kind: null, created_at: card.created_at };
  const askedByMe = { ...card, origin_user_id: me.id, status: 'transfer_pending' as const, pending_transfer: transfer };
  expect(dispatchActions(askedByMe, me.id).decide).toBe(false);
  expect(dispatchActions(askedByMe, 'usr_demo_peer').decide).toBe(true);
  expect(dispatchActions({ ...card, status: 'needs_confirm' }, me.id).confirm).toBe(false);
  expect(dispatchActions({ ...card, status: 'needs_confirm', origin_user_id: me.id }, me.id).confirm).toBe(true);
});

test('the decider cannot approve a transfer made to themselves', async () => {
  const card = (await createMockDispatch(me).list()).find(row => row.title === '同事之間的派工');
  assert.isDefined(card);
  const transfer = { id: 'dtr_demo_y', from: card.assignee, to: { kind: 'user' as const, id: 'usr_demo_peer' }, reason: '換人',
    status: 'pending' as const, decided_at: null, decided_by_kind: null, created_at: card.created_at };
  const toTheDecider = { ...card, status: 'transfer_pending' as const, pending_transfer: transfer };
  expect(dispatchActions(toTheDecider, 'usr_demo_peer').decide).toBe(false);
  const toSomeoneElse = { ...toTheDecider, pending_transfer: { ...transfer, to: { kind: 'user' as const, id: 'usr_demo_other2' } } };
  expect(dispatchActions(toSomeoneElse, 'usr_demo_peer').decide).toBe(true);
});

test('S5b1-F2 QA-4 (B9): the executor hands in work with a summary; the card waits for review with its auto-accept time', async () => {
  const api = createMockDispatch(me);
  const doing = (await api.list()).find(row => row.title === '核對交付清單');
  assert.isDefined(doing);
  expect(dispatchActions(doing, me.id).submit).toBe(true);
  await expect(api.act(doing, { type: 'submit', summary: ' ' })).rejects.toThrow();
  const sent = await api.act(doing, { type: 'submit', summary: '清單已核對，附在工作裡。' });
  expect(sent).toMatchObject({ status: 'submitted', overdue: false });
  expect(sent.auto_accept_at).not.toBeNull();
  expect(sent.events.at(-1)).toMatchObject({ type: 'submitted', note: '清單已核對，附在工作裡。' });
  expect(dispatchActions(sent, me.id)).toMatchObject({ submit: false, return: false, transfer: false });
});
