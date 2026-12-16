import { expect, test } from '@playwright/test';
import { cspProbePath, readReports, unexpected } from './csp-guard.ts';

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
