// 「請你接手」 in the desktop app (a fake one, desktop-fake.ts), with a fake takeover response. Made-up data only.
import { expect, test } from '@playwright/test';

import { asDesktopApp, desktopCalls } from './desktop-fake.ts';
import { questionAtBothWidths, sidebar } from './nav.ts';

test('桌面 App 不簽接手卡的「完成了，繼續」就不送，卡片說原因、還在等你', async ({ page }, info) => {
  // Tall enough for the whole card with its message in one picture.
  await page.setViewportSize({ width: 1280, height: 1000 });
  const now = Date.now();
  const card = {
    id: 'tko_fake_unsigned', task_id: 'tsk_fake_unsigned', agent_name: '採購助理', reason: 'sign_in',
    site_origin: 'https://shop.example.test', note: '請在測試頁上完成登入。', state: 'waiting',
    created_at: new Date(now).toISOString(), expires_at: new Date(now + 15 * 60_000).toISOString(), resolved_at: null,
    reopened_at: null,
  };
  const sent: unknown[] = [];
  // The server says an approve needs the app's signature now, as it does while the person's Computer Use may run.
  await page.route('**/api/computer-use/proof-needed', route => route.fulfill({ json: { needed: true } }));
  await page.route('**/api/takeovers', route => route.fulfill({ json: { items: [card] } }));
  await page.route('**/api/takeovers/tko_fake_unsigned', async route => {
    sent.push(route.request().postDataJSON());
    await route.fulfill({ json: { ...card, state: 'done', resolved_at: new Date(now).toISOString() } });
  });
  await page.goto(String(info.config.metadata['webUrl']));
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(sidebar(page)).toBeVisible();
  // Signed in as in a browser; from here on the page is inside the faked app, which signs nothing and says so in English.
  await asDesktopApp(page.context(), {});
  await page.reload();
  await expect(sidebar(page)).toBeVisible();
  const waiting = page.getByRole('region', { name: /^要你處理/ }).getByRole('article', { name: '請你接手：這個網站要登入' });
  const done = waiting.getByRole('button', { name: '完成了，繼續' });
  await done.click();
  await expect(waiting.getByRole('alert')).toHaveText('這台 Mac 沒有簽名，沒有送出。請重新整理頁面，再試一次。');
  await expect(waiting).toContainText('等你');
  await expect(done).toBeEnabled();
  await questionAtBothWidths(page, waiting, info, 'not-signed-takeover');
  // Asked once, for this card and this answer; the old way is not tried after a refusal, and nothing is sent.
  const asked = (await desktopCalls(page)).filter(({ command }) => /^(?:desktop_confirm|confirm_)/.test(command));
  expect(asked).toMatchObject([{ command: 'desktop_confirm',
    args: { input: { fields: { kind: 'takeover', id: card.id, answer: 'done', scope: 'once', issued_at: card.created_at } } } }]);
  expect(sent).toEqual([]);
});
