import { assert, beforeEach, expect, test, vi } from 'vitest';

import { openPage } from './test-page.ts';

// React looks for a page when it loads, so the test loads it after openPage.
beforeEach(() => { vi.resetModules(); });

const me = { id: 'usr_demo_me', name: '示範用戶' };
const stopped = '這張卡已停止，不能再確認。需要的話請重新派一張。';

test('confirming a stopped card says that it is stopped and reloads it', async () => {
  const page = openPage('#/');
  const { createRoot } = await import('react-dom/client');
  const { ApiFailure } = await import('./api.ts');
  const { DispatchCard } = await import('./dispatch-card.tsx');
  const { createMockDispatch } = await import('./mock-dispatch.ts');
  const api = createMockDispatch(me);
  const card = (await api.list()).find(row => row.title === '確認待派出的工作');
  assert.isDefined(card);
  // What the server answers to 確認 once a stop ended the card.
  const act = vi.fn(() => Promise.reject(new ApiFailure(409, undefined, 'NOT_ALLOWED_NOW',
    { error: { code: 'NOT_ALLOWED_NOW', message: stopped, retryable: false } })));
  const onReload = vi.fn(() => Promise.resolve());
  const onChanged = vi.fn();
  const root = createRoot(page.root);
  try {
    root.render(<DispatchCard card={card} me={me.id} now={Date.now()} api={{ ...api, act }}
      name={() => '示範用戶'} onChanged={onChanged} onReload={onReload} />);
    await vi.waitFor(() => { page.press('確認派工'); });
    await vi.waitFor(() => { expect(page.shown()).toContain(stopped); });
    expect(act).toHaveBeenCalledOnce();
    expect(onReload).toHaveBeenCalledOnce();
    expect(onChanged).not.toHaveBeenCalled();
    expect(page.shown()).not.toContain('操作沒有成功。');
  } finally {
    root.unmount();
  }
});

test('another refusal of 確認 shows no server sentence of its own', async () => {
  const page = openPage('#/');
  const { createRoot } = await import('react-dom/client');
  const { ApiFailure } = await import('./api.ts');
  const { DispatchCard } = await import('./dispatch-card.tsx');
  const { createMockDispatch } = await import('./mock-dispatch.ts');
  const api = createMockDispatch(me);
  const card = (await api.list()).find(row => row.title === '確認待派出的工作');
  assert.isDefined(card);
  const act = vi.fn(() => Promise.reject(new ApiFailure(409, undefined, 'NOT_ALLOWED_NOW',
    { error: { code: 'NOT_ALLOWED_NOW', message: '<b>其他文字</b>', retryable: false } })));
  const onReload = vi.fn(() => Promise.resolve());
  const root = createRoot(page.root);
  try {
    root.render(<DispatchCard card={card} me={me.id} now={Date.now()} api={{ ...api, act }}
      name={() => '示範用戶'} onChanged={vi.fn()} onReload={onReload} />);
    await vi.waitFor(() => { page.press('確認派工'); });
    await vi.waitFor(() => { expect(page.shown()).toContain('這項工作已經變了。請確認最新狀態再試一次。'); });
    expect(page.shown()).not.toContain('其他文字');
    expect(page.shown()).not.toContain(stopped);
    expect(onReload).toHaveBeenCalledOnce();
  } finally {
    root.unmount();
  }
});
