import { expect, test } from '@playwright/test';
import type { BrowserContext } from '@playwright/test';
import { bridgePaths } from '@brain-ripple/contracts/bridge';
import { asDesktopApp, desktopApp, everyBridge } from './desktop-fake.ts';
import { confirmShownPairing } from './pair-confirmed.ts';

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

const withoutWorkspaceText = '這個帳號還沒加入 Bell Tech 工作區。收到邀請的話，請在瀏覽器打開邀請連結，按「接受邀請」，再回來登入。';
const opened = '已在瀏覽器開啟 Google 登入。登入後按「登入桌面版」，就會回到這個視窗。';

test('桌面版：按「用 Google 帳號登入」由 App 在瀏覽器開登入頁，視窗不離開', async ({ browser }, testInfo) => {
  const context = await browser.newContext();
  contexts.push(context);
  await asDesktopApp(context, {});
  const page = await context.newPage();
  const leftFor: string[] = [];
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) leftFor.push(new URL(frame.url()).origin); });
  await page.goto('/');
  const origin = new URL(page.url()).origin;
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByRole('status')).toHaveText(opened);
  const calls = await page.evaluate(() => (window as unknown as { __desktopCalls: { command: string }[] }).__desktopCalls.map(call => call.command));
  expect(calls).toContain('desktop_login_start');
  expect(new Set(leftFor)).toEqual(new Set([origin]));
  await expect(page.getByRole('button', { name: '用 Google 帳號登入' })).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath('s6p-32b-signin-opened.png') });
});

test('桌面版：App 開不了瀏覽器登入時照原句說明', async ({ browser }) => {
  const context = await browser.newContext();
  contexts.push(context);
  await asDesktopApp(context, { login: '請先設定伺服器網址。' });
  const page = await context.newPage();
  await page.goto('/');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByRole('alert')).toHaveText('請先設定伺服器網址。');
  await expect(page.getByRole('status')).toHaveCount(0);
});

test('桌面版：App 拒收權杖、伺服器又撤銷不了剛建的裝置時，請人手動撤銷並附設定頁連結', async ({ browser }, testInfo) => {
  const refuse = '讀不到鑰匙圈，沒有配對。請確認鑰匙圈已解鎖，再試一次。';
  const page = await desktopApp(browser, contexts, { phase: 'not_paired', refuse });
  // The page's own revoke fails (the server cannot be reached); the test's cleanup below goes around this.
  await page.route('**' + bridgePaths.pair + '/*', route =>
    route.request().method() === 'DELETE' ? route.fulfill({ status: 503, json: { error: { code: 'UNAVAILABLE', message: '', retryable: true } } }) : route.continue());
  const device = `Bob 的 MacBook（撤銷失敗 ${String(Date.now())}）`;
  await page.getByLabel('裝置名稱').fill(device);
  await page.getByRole('button', { name: '配對這台電腦的 Brain Bridge' }).click();
  await confirmShownPairing(page);
  const alert = page.getByRole('alert').filter({ hasText: refuse });
  await expect(alert).toContainText(`剛建立的裝置「${device}」也沒能自動撤銷`);
  await expect(alert).toContainText('手動撤銷這台電腦');
  const link = page.getByRole('link', { name: '在瀏覽器開啟網頁版設定頁' });
  await expect(link).toHaveAttribute('href', new URL('/#/settings', page.url()).href);
  await expect(link).toHaveAttribute('target', '_blank');
  await page.screenshot({ path: testInfo.outputPath('s6p-32b-left-behind.png') });
  // The device really is still there; leave Bob as he was.
  const made = (await everyBridge(page)).filter(bridge => bridge.device_name === device);
  expect(made).toHaveLength(1);
  expect(made[0]?.revoked_at).toBeNull();
  await page.unroute('**' + bridgePaths.pair + '/*');
  if (made[0]) await page.request.delete(`${bridgePaths.pair}/${made[0].id}`);
});

test('登入了但還沒加入工作區：登入頁說明要先在瀏覽器接受邀請，按「登出」回到一般登入頁', async ({ browser }, testInfo) => {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  // A verified invitee who has not accepted: a session without a workspace (what the desktop sign-in gives them too).
  let session: object | null = {
    user: { id: 'usr_invitee', name: 'Ivy', email: 'ivy@example.test', image: null },
    session: { id: 'ses_invitee', activeOrganizationId: null, expiresAt: new Date(Date.now() + 86_400_000).toISOString() },
  };
  let signedOut = 0;
  await page.route('**/api/auth/get-session', route => route.fulfill({ json: session }));
  await page.route('**/api/auth/sign-out', async route => { signedOut += 1; session = null; await route.fulfill({ json: { success: true } }); });
  await page.goto('/#/search/q%3DFAKE');
  await expect(page.getByText(withoutWorkspaceText)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('s6p-32b-without-workspace.png') });
  await page.getByRole('button', { name: '登出' }).click();
  await expect(page.getByText(withoutWorkspaceText)).toHaveCount(0);
  await expect(page.getByRole('button', { name: '登出' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '用 Google 帳號登入' })).toBeEnabled();
  expect(signedOut).toBe(1);
  await expect(page).not.toHaveURL(/#/);
});
