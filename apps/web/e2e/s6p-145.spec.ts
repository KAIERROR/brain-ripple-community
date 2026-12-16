import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext } from '@playwright/test';

import { rail } from './nav.ts';


const shots = process.env['S6P145_SHOTS'];
const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

async function open(browser: Browser, who: string, viewport = { width: 1280, height: 800 }) {
  const context = await browser.newContext({ viewport });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`/?as=${who}`);
  return page;
}

test('someone on the allow list signs in with GitHub; Drive linking tells them it needs a Google sign-in', async ({ browser }) => {
  const page = await open(browser, 'nora');
  await expect(page.getByRole('button', { name: '用 Google 帳號登入' })).toBeVisible();
  const github = page.getByRole('button', { name: '用 GitHub 帳號登入' });
  await expect(github).toBeVisible();
  if (shots) await page.screenshot({ path: shots + '/1-signin.png' });
  await github.click();
  await expect(rail(page)).toBeVisible();
  const session = (await (await page.request.get('/api/auth/get-session')).json()) as { user: { email: string } };
  expect(session.user.email).toBe('nora@example.test');
  if (shots) await page.screenshot({ path: shots + '/2-github-signed-in.png' });

  // Security A-2: Drive is added to a Google sign-in; Nora has none, so linking is refused and no Google sign-in is made.
  await page.getByRole('button', { name: '設定', exact: true }).click();
  const drive = page.getByRole('region', { name: '連結 Google Drive' });
  await drive.getByRole('button', { name: '連結 Google Drive' }).click();
  await expect(page.getByText('你是用 GitHub 登入的；Google Drive 只能連結到用 Google 登入的帳號。')).toBeVisible();
  await expect(page).toHaveURL(/#\/settings$/);
  expect(await (await page.request.get('/api/drive')).json()).toEqual({ available: true, linked: false });
  if (shots) await page.screenshot({ path: shots + '/3-drive-refused.png' });
});

test('a GitHub sign-in with the email of someone who uses Google is refused, saying what to check', async ({ browser }) => {
  const page = await open(browser, 'alice');
  await page.getByRole('button', { name: '用 GitHub 帳號登入' }).click();
  // Back on the sign-in page, not in Alice's workspace.
  await expect(page.getByRole('alert')).toContainText('GitHub 的公開 email');
  await expect(page.getByRole('button', { name: '用 GitHub 帳號登入' })).toBeVisible();
  await expect(rail(page)).toBeHidden();
  if (shots) await page.screenshot({ path: shots + '/4-same-email-refused.png' });
});

test('the sign-in page on a phone shows both buttons', async ({ browser }) => {
  const page = await open(browser, 'nora', { width: 390, height: 844 });
  for (const name of ['用 Google 帳號登入', '用 GitHub 帳號登入']) await expect(page.getByRole('button', { name })).toBeInViewport();
  if (shots) await page.screenshot({ path: shots + '/5-mobile.png' });
});
