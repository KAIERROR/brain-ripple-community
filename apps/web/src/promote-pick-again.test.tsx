import { beforeEach, expect, test, vi } from 'vitest';
import { defaultTierLabels } from '@brain-ripple/contracts/members';
import type { Tier } from '@brain-ripple/contracts/members';

import type { PromoteDraft, PromoteSource } from './promote-dialog.tsx';
import { openPage } from './test-page.ts';

// React looks for a page when it loads, so the test loads it after openPage.
beforeEach(() => { vi.resetModules(); });

const pickAgain = '你選的資料等級現在不能選了。請重新選擇資料等級，再送出。';
const open: PromoteSource = { kind: 'channel', level: 'public' };

test('a picked level that can no longer be picked locks 送出 until I pick again', async () => {
  const page = openPage('#/');
  const { createRoot } = await import('react-dom/client');
  const { PromoteForm } = await import('./promote-dialog.tsx');
  const onSubmit = vi.fn<(draft: PromoteDraft) => void>();
  const root = createRoot(page.root);
  const show = (source: PromoteSource, tier: Tier) => {
    root.render(<PromoteForm source={source} count={1} gone={0} peer="" tier={tier} busy={false} error="" tierName={item => defaultTierLabels[item]}
      onSubmit={onSubmit} onBack={vi.fn()} onCancel={vi.fn()} />);
  };
  const draft = { target_kind: 'work_item', title: '週會結論', note: '' };
  try {
    show(open, 'core');
    await vi.waitFor(() => { page.fill('標題', '週會結論'); });
    page.choose('secret');
    await vi.waitFor(() => { expect(page.shown()).toContain('資料等級是「極機密」'); });
    expect(page.canSend('升級訊息')).toBe(true);
    page.submit('升級訊息');
    expect(onSubmit).toHaveBeenLastCalledWith({ ...draft, data_level: 'secret' });

    // My tier changed: an inner member does not pick 極機密. No other level takes its place.
    show(open, 'inner');
    await vi.waitFor(() => { expect(page.shown()).toContain(pickAgain); });
    expect(page.shown()).not.toContain('資料等級是「');
    expect(page.canSend('升級訊息')).toBe(false);
    page.submit('升級訊息');
    expect(onSubmit).toHaveBeenCalledTimes(1);
    page.choose('public');
    await vi.waitFor(() => { expect(page.shown()).not.toContain(pickAgain); });
    page.submit('升級訊息');
    expect(onSubmit).toHaveBeenLastCalledWith({ ...draft, data_level: 'public' });

    // The channel's level changed and one level is left: it is not taken either until I pick it.
    show({ kind: 'channel', level: 'confidential' }, 'inner');
    await vi.waitFor(() => { expect(page.shown()).toContain(pickAgain); });
    expect(page.canSend('升級訊息')).toBe(false);
    page.submit('升級訊息');
    expect(onSubmit).toHaveBeenCalledTimes(2);
    page.choose('confidential');
    await vi.waitFor(() => { expect(page.shown()).toContain('複製成一筆工作項，資料等級是「機密」'); });
    page.submit('升級訊息');
    expect(onSubmit).toHaveBeenCalledTimes(3);
    expect(onSubmit).toHaveBeenLastCalledWith(draft);

    // I can promote nothing here any more: the form gives that reason alone and does not ask for a level.
    show({ kind: 'channel', level: 'internal' }, 'guest');
    await vi.waitFor(() => { expect(page.shown()).toContain('請找能讀的成員代升。'); });
    expect(page.shown()).not.toContain(pickAgain);
    expect(page.shown()).not.toContain('請重新選擇');
    expect(page.canSend('升級訊息')).toBe(false);
    page.submit('升級訊息');
    expect(onSubmit).toHaveBeenCalledTimes(3);
  } finally {
    root.unmount();
  }
});
