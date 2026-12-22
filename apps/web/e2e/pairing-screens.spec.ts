import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Locator, Page, TestInfo } from '@playwright/test';
import { bridgeList, bridgePairAsked, bridgePairResult, bridgePaths } from '@brain-ripple/contracts/bridge';
import { sidebar, signInHere } from './nav.ts';
import { pairConfirmed } from './pair-confirmed.ts';

// Lena pairs only here, and the other specs that sign her in read no alerts: the notice of a new pairing gets in no
// other spec's way.
const who = 'lena';
const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

async function signedIn(browser: Browser, hash = '') {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`/?as=${who}`);
  await signInHere(page);
  if (hash) {
    await page.goto(`/?as=${who}${hash}`);
    await page.reload();
  }
  return page;
}

const unique = (label: string) => `Lena 的 MacBook（${label} ${String(Date.now())}）`;
const mine = async (page: Page, device: string) =>
  bridgeList.parse(await (await page.request.get(bridgePaths.pair)).json()).items.filter(bridge => bridge.device_name === device);

// Browser and phone; the desktop app shows the same pages in its window, 1120 × 760 when it opens and 720 × 540 at
// the least (tauri.conf.json).
const browserSizes = [[1280, 720, ''], [390, 844, '-phone']] as const;
const appSizes = [[1120, 760, '-app'], [720, 540, '-app-smallest']] as const;
type Size = readonly [number, number, string];

/** A picture at each size, with the part under test in view. */
async function pictures(page: Page, part: Locator, testInfo: TestInfo, name: string, sizes: readonly Size[]) {
  for (const [width, height, suffix] of sizes) {
    await page.setViewportSize({ width, height });
    // At phone width an open second column lies over the page.
    const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
    if (await close.isVisible()) await close.click();
    await part.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
    await expect(part).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath(name + suffix + '.png') });
  }
}

test('配對要到瀏覽器確認：設定頁說明要做什麼、可以取消；確認後才配對', async ({ browser }, testInfo) => {
  const page = await signedIn(browser, '#/settings');
  await expect(page.getByRole('heading', { name: '設定：Brain Bridge' })).toBeVisible();
  const device = unique('瀏覽器確認');
  await page.getByLabel('裝置名稱').fill(device);
  const askedNow = page.waitForResponse(response => response.url().endsWith(bridgePaths.confirmations) && response.request().method() === 'POST');
  await page.getByRole('button', { name: '配對這台電腦的 Brain Bridge' }).click();
  const asked = bridgePairAsked.parse(await (await askedNow).json());

  const waiting = page.getByRole('region', { name: '在瀏覽器確認配對' });
  await expect(waiting).toContainText('還沒有配對。請在瀏覽器打開下面的連結，用你登入的帳號再選一次，然後按「連接這台電腦」。這裡會自動接著完成。');
  await expect(waiting).toContainText('10 分鐘內沒有確認，這次配對就作廢。');
  const link = waiting.getByRole('link', { name: '在瀏覽器確認配對' });
  await expect(link).toHaveAttribute('href', new URL(asked.start_path, page.url()).href);
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(waiting.getByRole('button', { name: '取消配對' })).toBeEnabled();
  // Only the address to open: not the secret that finishes the pairing (nowhere in the page, not only not shown), no
  // token, and the form is gone until it is over.
  expect(await page.content()).not.toContain(asked.secret);
  await expect(page.getByTestId('bridge-token')).toHaveCount(0);
  await expect(page.getByRole('form', { name: '配對這台電腦的 Brain Bridge' })).toHaveCount(0);
  await pictures(page, waiting, testInfo, 'pairing-in-browser', [...browserSizes, ...appSizes]);

  await waiting.getByRole('button', { name: '取消配對' }).click();
  await expect(waiting).toHaveCount(0);
  await expect(page.getByRole('alert').filter({ hasText: '已取消，沒有配對。' })).toBeVisible();
  expect(await mine(page, device)).toHaveLength(0);

  // Again, and this time confirmed in the browser: the page then pairs on its own and shows the token once.
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByLabel('裝置名稱').fill(device);
  const againNow = page.waitForResponse(response => response.url().endsWith(bridgePaths.confirmations) && response.request().method() === 'POST');
  await page.getByRole('button', { name: '配對這台電腦的 Brain Bridge' }).click();
  const again = bridgePairAsked.parse(await (await againNow).json());
  const href = await waiting.getByRole('link', { name: '在瀏覽器確認配對' }).getAttribute('href');
  // Our page in the person's own browser, after they signed in there again: it names the device and the account.
  const tab = await page.context().newPage();
  await tab.goto(href ?? '');
  await expect(tab.getByRole('heading', { name: '連接這台電腦' })).toBeVisible();
  await expect(tab.locator('body')).toContainText(`要讓 ${device} 用 `);
  await expect(tab.locator('body')).toContainText('的身分執行你的 Agent 嗎？');
  await expect(tab.locator('body')).toContainText('如果你剛才沒有在 Brain Ripple 按「配對這台電腦的 Brain Bridge」，或不認得這個裝置名稱，請關掉這一頁，不要按下面的按鈕。');
  expect(await tab.content()).not.toContain(again.secret);
  const button = tab.getByRole('link', { name: '連接這台電腦' });
  for (const [width, height, suffix] of browserSizes) {
    await tab.setViewportSize({ width, height });
    await expect(button).toBeInViewport();
    await tab.screenshot({ path: testInfo.outputPath('pairing-confirm-page' + suffix + '.png') });
  }
  await button.click();
  await expect(tab.getByRole('heading', { name: '確認好了' })).toBeVisible();
  await tab.close();
  await expect(waiting).toHaveCount(0);
  await expect(page.getByTestId('bridge-token')).toBeVisible();
  const made = await mine(page, device);
  expect(made).toHaveLength(1);
  // Leave Lena as she was.
  if (made[0]) await page.request.delete(`${bridgePaths.pair}/${made[0].id}`);
});

test('新的電腦配對：每一頁都提醒，可以撤銷，或按「知道了」就不再出現', async ({ browser }, testInfo) => {
  const page = await signedIn(browser);
  const device = unique('通知');
  const paired = await pairConfirmed(page, { device_name: device }, { seen: false });
  expect(paired.status()).toBe(201);
  const { bridge, token } = bridgePairResult.parse(await paired.json());
  await page.reload();

  const notice = page.getByRole('alert', { name: '新的電腦配對' });
  await expect(notice).toContainText(`你的帳號剛配對了一台新電腦：「${device}」`);
  await expect(notice).toContainText('這台電腦可以用你的身分執行你的 Agent。如果不是你配對的，請馬上撤銷。');
  await expect(notice.getByRole('button', { name: '撤銷這台電腦' })).toBeEnabled();
  await expect(notice.getByRole('button', { name: '知道了，是我配對的' })).toBeEnabled();
  // The device's name and when, never its token or id: not even in the markup.
  expect(await page.content()).not.toContain(token);
  expect(await notice.innerHTML()).not.toContain(bridge.id);
  await pictures(page, notice, testInfo, 'new-pairing-notice', [...browserSizes, ...appSizes]);

  // The settings page shows it too; 「知道了」 there hides it everywhere, also after a reload.
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(`/?as=${who}#/settings`);
  await page.reload();
  await expect(notice).toContainText(device);
  await notice.getByRole('button', { name: '知道了，是我配對的' }).click();
  await expect(notice).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('heading', { name: '設定：Brain Bridge' })).toBeVisible();
  await expect(notice).toHaveCount(0);
  expect((await mine(page, device))[0]?.revoked_at).toBeNull();

  // Another pairing, revoked from the notice: the notice goes and so does the device.
  const other = unique('撤銷');
  const second = await pairConfirmed(page, { device_name: other }, { seen: false });
  expect(second.status()).toBe(201);
  await page.reload();
  await expect(notice).toContainText(other);
  await notice.getByRole('button', { name: '撤銷這台電腦' }).click();
  await expect(notice).toHaveCount(0);
  expect((await mine(page, other))[0]?.revoked_at).not.toBeNull();
  // Leave Lena as she was.
  await page.request.delete(`${bridgePaths.pair}/${bridge.id}`);
});
