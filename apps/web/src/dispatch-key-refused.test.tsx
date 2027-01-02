// Words the server refuses because they hold what looks like a key or a password: the page says what did not happen and keeps
// what was written. FAKE data from mock-dispatch.ts.
import { assert, beforeEach, expect, test, vi } from 'vitest';

import { keyRefusalMessages } from '@brain-ripple/contracts/chat';
import type { DispatchApi } from './dispatch-api.ts';
import { createMockDispatch } from './mock-dispatch.ts';
import { openPage } from './test-page.ts';

// React looks for a page when it loads, so each test loads it after openPage.
beforeEach(() => { vi.resetModules(); });

const me = { id: 'usr_demo_me', name: '示範用戶' };

/** The refusal as the page's own client gives it: the class has to be the one this page loaded. */
async function refuse(message: string) {
  const { apiFailure, refusalMessages } = await import('./api.ts');
  const error = { code: 'KEY_IN_TEXT', message, retryable: false };
  return Promise.reject(apiFailure(400, await refusalMessages(Response.json({ error }, { status: 400 })), 'KEY_IN_TEXT', { error }));
}

test('a card whose words are refused for a key shows the sentence of the server, and offers no second try of the same words', async () => {
  const api = createMockDispatch(me);
  const card = (await api.list()).find(row => row.title === '確認待派出的工作');
  assert.isDefined(card);
  const page = openPage('#/');
  const { createRoot } = await import('react-dom/client');
  const { DispatchCard } = await import('./dispatch-card.tsx');
  const act = vi.fn<DispatchApi['act']>(() => refuse(keyRefusalMessages.cardStop));
  const root = createRoot(page.root);
  root.render(<DispatchCard card={card} me={me.id} now={Date.now()} api={{ ...api, act }} name={() => '小林'}
    onChanged={vi.fn()} onReload={vi.fn()} />);
  try {
    await vi.waitFor(() => { page.press('確認派工'); });
    await vi.waitFor(() => { expect(page.shown()).toContain('請先刪掉那一段。'); });
    expect(page.shown()).toContain(keyRefusalMessages.cardStop);
    expect(page.shown()).not.toContain('再試一次');
    expect(act).toHaveBeenCalledOnce();
  } finally {
    root.unmount();
  }
});

test('what was written to send work back stays in the form when it is refused for a key: it can be changed and sent again', async () => {
  const api = createMockDispatch(me);
  const card = (await api.list()).find(row => row.title === '等你驗收的訪談整理');
  assert.isDefined(card);
  const page = openPage('#/');
  const { createRoot } = await import('react-dom/client');
  const { DispatchCard } = await import('./dispatch-card.tsx');
  const act = vi.fn<DispatchApi['act']>(() => refuse(keyRefusalMessages.sent));
  const root = createRoot(page.root);
  root.render(<DispatchCard card={card} me={me.id} now={Date.now()} api={{ ...api, act }} name={() => '小林'}
    onChanged={vi.fn()} onReload={vi.fn()} />);
  try {
    await vi.waitFor(() => { page.press('退回修改'); });
    await vi.waitFor(() => { page.fill('要修改的地方', '請補上原話出處'); });
    await vi.waitFor(() => { expect(page.canSend('退回修改')).toBe(true); });
    page.submit('退回修改');
    await vi.waitFor(() => { expect(page.shown()).toContain(keyRefusalMessages.sent); });
    await vi.waitFor(() => { expect(page.canSend('退回修改')).toBe(true); });
    // The form sends what is in it, and an empty one sends nothing.
    page.submit('退回修改');
    const sent = [card, { type: 'review', accept: false, note: '請補上原話出處' }];
    await vi.waitFor(() => { expect(act.mock.calls).toEqual([sent, sent]); });
  } finally {
    root.unmount();
  }
});

test('a note on a parent work item refused for a key says that it is not saved and why, and stays open to be changed', async () => {
  const api = createMockDispatch(me);
  const page = openPage('#/');
  const { createRoot } = await import('react-dom/client');
  const { RollupPanel } = await import('./dispatch-rollup.tsx');
  const saveRollupNote = vi.fn<NonNullable<DispatchApi['saveRollupNote']>>(() => refuse(keyRefusalMessages.edited));
  const root = createRoot(page.root);
  root.render(<RollupPanel api={{ ...api, saveRollupNote }} workItemId="wi_demo_parent" />);
  try {
    await vi.waitFor(() => { page.press('寫總整理'); });
    await vi.waitFor(() => { expect(page.canSend('編輯總整理')).toBe(true); });
    page.submit('編輯總整理');
    await vi.waitFor(() => { expect(page.shown()).toContain('請先刪掉那一段。'); });
    expect(page.shown()).toContain(keyRefusalMessages.edited);
    expect(page.canSend('編輯總整理')).toBe(true);
    expect(saveRollupNote).toHaveBeenCalledOnce();
  } finally {
    root.unmount();
  }
});
