// The Agent's own browser on this Mac as the person sees it, in a fake desktop app (desktop-fake.ts): it stopped, the
// person took it over, or a waiting card offers it. Made-up data only; no real browser of the Agent runs.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import { asDesktopApp, desktopCalls } from './desktop-fake.ts';
import type { Fake } from './desktop-fake.ts';
import { questionAtBothWidths, rail, sidebar, signInHere } from './nav.ts';

/** Signed in as in a browser, then opened again inside the faked app. */
async function openInApp(page: Page, webUrl: unknown, fake: Fake) {
  await page.goto(String(webUrl));
  await signInHere(page);
  await asDesktopApp(page.context(), fake);
  await page.reload();
  await expect(sidebar(page)).toBeVisible();
}
const stopped = (page: Page) => page.getByRole('alert').filter({ hasText: 'Agent 的瀏覽器已停住' });
const yours = (page: Page) => page.getByRole('status').filter({ hasText: '現在由你操作 Agent 的瀏覽器' });
const account = (page: Page) => rail(page).getByRole('button', { name: /^帳號：/ });
const presses = async (page: Page) => (await desktopCalls(page))
  .filter(({ command }) => command === 'agent_browser_press').map(({ args }) => (args as { input: { op: string } }).input.op);

test('Agent 的瀏覽器停住：說原因，按「接手」換成由你操作，按「交還」就收起來', async ({ page }, info) => {
  await openInApp(page, info.config.metadata['webUrl'], { agentBrowser: 'stopped' });
  await expect(stopped(page)).toContainText('網頁上出現保管庫裡的密碼或驗證碼');
  await questionAtBothWidths(page, stopped(page), info, 'agent-browser-stopped');
  await stopped(page).getByRole('button', { name: '接手', exact: true }).click();

  await expect(yours(page)).toContainText('做完請按「交還」');
  await expect(stopped(page)).toHaveCount(0);
  await questionAtBothWidths(page, yours(page), info, 'agent-browser-yours');
  await yours(page).getByRole('button', { name: '交還', exact: true }).click();
  await expect(yours(page)).toHaveCount(0);
  expect(await presses(page)).toEqual(['take_over', 'hand_back']);
});

test('交還沒有完成：說原因，瀏覽器還是由你操作', async ({ page }, info) => {
  await openInApp(page, info.config.metadata['webUrl'], { agentBrowser: 'person', refusePress: 'refused' });
  await yours(page).getByRole('button', { name: '交還', exact: true }).click();
  await expect(yours(page).getByRole('alert')).toHaveText('這台 Mac 沒有完成，請重新整理頁面再試一次。');
  await expect(yours(page).getByRole('button', { name: '交還', exact: true })).toBeEnabled();
  await questionAtBothWidths(page, yours(page), info, 'agent-browser-refused');
});

test('窄版：Agent 瀏覽器的說明不蓋住頁首，帳號還按得到', async ({ page }, info) => {
  await openInApp(page, info.config.metadata['webUrl'], { agentBrowser: 'stopped' });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(stopped(page)).toBeVisible();
  const [notice, button] = [await stopped(page).boundingBox(), await account(page).boundingBox()];
  if (!notice || !button) throw new Error('the notice or the account button is not on the screen');
  const apart = notice.y >= button.y + button.height || button.y >= notice.y + notice.height
    || notice.x >= button.x + button.width || button.x >= notice.x + notice.width;
  expect(apart, 'the notice lies over the account button').toBe(true);
  // A trial click only checks that the button would get the click, not the notice over it.
  await account(page).click({ trial: true });
});

test('登出沒有完成和瀏覽器停住同時出現：兩個說明上下排，不互相蓋住', async ({ page }, info) => {
  await openInApp(page, info.config.metadata['webUrl'], { agentBrowser: 'stopped' });
  await page.route('**/api/auth/sign-out', route => route.fulfill({ status: 500, body: '' }));
  await account(page).click();
  await rail(page).getByRole('button', { name: '登出' }).click();
  const signOut = page.getByRole('alert').filter({ hasText: '登出沒有完成' });
  await expect(signOut).toBeVisible();
  await signOut.getByRole('button', { name: '再試一次' }).click({ trial: true });
  await stopped(page).getByRole('button', { name: '接手', exact: true }).click({ trial: true });
  await page.screenshot({ path: info.outputPath('agent-browser-and-sign-out.png') });
});

test('「請你接手」卡片：Agent 還在用瀏覽器時，卡片上就能接手', async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  const now = Date.now();
  const card = {
    id: 'tko_fake_browser', task_id: 'tsk_fake_browser', agent_name: '採購助理', reason: 'sign_in',
    site_origin: 'https://shop.example.test', note: '請在測試頁上完成登入。', state: 'waiting',
    created_at: new Date(now).toISOString(), expires_at: new Date(now + 15 * 60_000).toISOString(), resolved_at: null,
    reopened_at: null,
  };
  await page.route('**/api/takeovers', route => route.fulfill({ json: { items: [card] } }));
  await openInApp(page, info.config.metadata['webUrl'], { agentBrowser: 'agent' });
  const waiting = page.getByRole('region', { name: /^要你處理/ }).getByRole('article', { name: '請你接手：這個網站要登入' });
  const take = waiting.getByRole('button', { name: '接手 Agent 的瀏覽器' });
  await expect(take).toBeVisible();
  await expect(yours(page)).toHaveCount(0);
  await questionAtBothWidths(page, waiting, info, 'agent-browser-card');
  await take.click();
  await expect(yours(page)).toBeVisible();
  await expect(take).toHaveCount(0);
  expect(await presses(page)).toEqual(['take_over']);
});
