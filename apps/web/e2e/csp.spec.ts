import { expect, test } from '@playwright/test';
import { cspProbePath, readReports, unexpected } from './csp-guard.ts';
import { category, fromMore, messageAdd, openWork, sidebar, signInHere } from './nav.ts';

const mode = process.env['WEB_CSP'] ?? 'enforce';
const policy = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; "
  + "connect-src 'self'; worker-src 'self'; manifest-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; "
  + "form-action 'self'; frame-ancestors 'none'; report-uri /__csp-report";

test('打包後的網頁帶 CSP：內嵌程式被擋下並回報，同網域的程式照常執行', async ({ page }) => {
  expect(mode, 'e2e 一定在強制的 CSP 下跑（WEB_CSP 不設或設成 enforce）').toBe('enforce');
  // cspProbePath: the one page whose violation csp-guard.ts expects (any path serves the app).
  const response = await page.goto(cspProbePath + '?as=alice');
  expect(response?.headers()['content-security-policy']).toBe(policy);
  expect(response?.headers()['content-security-policy-report-only']).toBeUndefined();
  // The app itself (same-origin scripts) runs: the sign-in page renders.
  await expect(page.getByRole('button', { name: '用 Google 帳號登入' })).toBeVisible();

  // Text that reached the page as an inline script: the browser reports it, and when enforced does not run it.
  const result = await page.evaluate(() => new Promise<{ directive: string; ran: boolean }>(resolve => {
    document.addEventListener('securitypolicyviolation', event => {
      resolve({ directive: event.effectiveDirective, ran: (window as { injected?: boolean }).injected === true });
    }, { once: true });
    const script = document.createElement('script');
    script.textContent = 'window.injected = true;';
    document.body.append(script);
  }));
  expect(result.directive).toBe('script-src-elem');
  expect(result.ran).toBe(false);

  await expect.poll(() => readReports(process.env['CSP_REPORT_FILE'] ?? '')
    .some(report => report.page?.includes(cspProbePath))).toBe(true);
  expect(unexpected([{ page: 'http://localhost/' + cspProbePath.slice(1) + '?as=alice' }])).toHaveLength(0);
  expect(unexpected([{ page: 'http://localhost/?as=alice' }, { page: 'not a url' }, { unreadable: true }])).toHaveLength(3);
});

// What the policy would break first: a style or script the pages need, a picture from a blob, an upload, the live
// connection. Any report on the way turns the run red (csp-guard.ts).
test('the main pages, a message and a picture work under the policy', async ({ page }) => {
  await page.goto('/?as=alice');
  await signInHere(page);
  await category(page, '首頁');
  await expect(page.getByRole('region', { name: /^要你處理/ })).toBeVisible();
  await category(page, 'Agent');
  await expect(sidebar(page).getByRole('heading', { name: 'Agent', exact: true, level: 2 })).toBeVisible();
  await openWork(page);
  await expect(page.getByRole('heading', { name: '我負責的工作項', exact: true, level: 1 })).toBeVisible();
  await fromMore(page, '知識庫');
  await expect(page.getByRole('heading', { name: '知識庫', exact: true, level: 1 })).toBeVisible();

  await category(page, '訊息');
  const channel = 'CSP ' + Math.random().toString(36).slice(2, 8);
  await (await messageAdd(page)).getByRole('button', { name: '建立頻道' }).click();
  await page.getByLabel('名稱').fill(channel);
  await page.getByRole('button', { name: '建立頻道', exact: true }).click();
  await expect(page.getByRole('heading', { name: '# ' + channel })).toBeVisible();
  // FAKE file: a 1×1 PNG.
  await page.getByLabel('附加檔案').setInputFiles(decodeURIComponent(new URL('./fixtures/s5t-files/截圖.png', import.meta.url).pathname));
  await expect(page.getByRole('list', { name: '要送出的附檔' }).locator('li.ready')).toBeVisible();
  await page.getByRole('textbox', { name: '訊息' }).fill('Hello from the policy check');
  await page.getByRole('button', { name: '送出' }).click();
  const sent = page.getByRole('list', { name: '訊息' }).locator('li.message').filter({ hasText: 'Hello from the policy check' });
  const picture = sent.getByRole('img', { name: '截圖.png' });
  await expect(picture).toBeVisible();
  await expect.poll(() => picture.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1);

  await category(page, '設定');
  await expect(page.getByRole('region', { name: '附檔保存期限' })).toBeVisible();
});

// Only for csp-firefox.yml: breaks the policy on an ordinary page, which must turn the run red although this test passes.
test('counter-example: a violation on an ordinary page', async ({ page }) => {
  test.skip(process.env['CSP_COUNTER_EXAMPLE'] !== '1', 'Makes the whole run red on purpose.');
  await page.goto('/?as=alice');
  await expect(page.getByRole('button', { name: '用 Google 帳號登入' })).toBeVisible();
  await page.evaluate(() => {
    const script = document.createElement('script');
    script.textContent = 'window.injected = true;';
    document.body.append(script);
  });
  await expect.poll(() => unexpected(readReports(process.env['CSP_REPORT_FILE'] ?? ''))).toHaveLength(1);
});
