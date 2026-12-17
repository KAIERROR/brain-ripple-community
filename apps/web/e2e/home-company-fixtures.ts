import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page, Route } from '@playwright/test';
import { meView } from '@brain-ripple/contracts/auth';
import { kbApiPaths, kbSourceList } from '@brain-ripple/contracts/kb';
import type { KbSource } from '@brain-ripple/contracts/kb';
import { invitationCreated, memberApiPaths } from '@brain-ripple/contracts/members';

import { rail } from './nav.ts';
import { readSynced } from './synced-read.ts';

// Shared by home-company.spec.ts and members-home.spec.ts: the company's cards on the home page.
// Which folders wait is set by the test (FAKE: a made-up source answers GET /api/kb/sources), so the other tests'
// folders cannot change what is counted; who may read that list at all is tested against the real API in kb.spec.ts.

const contexts: BrowserContext[] = [];
/** Closes the people signed in by the test that just ended (test.afterEach). */
export async function signOutAll() {
  await Promise.all(contexts.splice(0).map(context => context.close()));
}

export async function signIn(browser: Browser, who: 'alice' | 'bob' | 'carol') {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`/?as=${who}`);
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
  return page;
}

const suffix = () => Math.random().toString(36).slice(2, 10);
export const column = (page: Page, label: '要你處理' | '進行中' | '等待中') => page.getByRole('region', { name: new RegExp('^' + label) });
export const folderCard = (page: Page) => page.getByRole('article', { name: '公司：新資料夾' });
export const homeNumber = async (page: Page) => {
  // The count is read out from hidden text inside the button (nav/rail.tsx Count); the button has no aria-label.
  const name = await rail(page).getByRole('button', { name: /^首頁/ }).textContent() ?? '';
  return Number(/（(\d+) 件）/.exec(name)?.[1] ?? 0);
};

/** Answers GET /api/kb/sources with one made-up source whose folders wait; change `folders` to change the answer. */
export async function waitingFolders(page: Page, state: { folders: string[]; fail?: boolean }) {
  const me = meView.parse(await readSynced(page, '/api/me'));
  const asked: string[] = [];
  await page.route('**' + kbApiPaths.sources, async (route: Route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    asked.push(me.user_id);
    if (state.fail) return route.fulfill({ status: 500, json: { error: { code: 'INTERNAL' } } });
    const source: KbSource = {
      id: 'kbs_home_company', name: '公司知識庫（假資料）', repo: 'example/handbook', branch: 'main', sync_user_id: me.user_id,
      interval_minutes: 60, status: 'idle', head_commit: null, last_synced_at: null, last_error: null,
      web_url: 'https://example.invalid/handbook', created_at: '2026-12-01T00:00:00.000Z', awaiting_setup_folders: state.folders,
      unresolved_shares: [], canonical: 'github', imported_at: null, imported_commit: null, import_error: null,
    };
    return route.fulfill({ json: kbSourceList.parse({ items: [source] }) });
  });
  return asked;
}

export async function invite(page: Page) {
  const email = `home-card-${suffix()}@example.test`;
  const made = await page.request.post(memberApiPaths.invitations, { data: { email, tier: 'outer' } });
  expect(made.status()).toBe(201);
  return { email, id: invitationCreated.parse(await made.json()).id };
}

export async function revoke(page: Page, id: string) {
  expect([204, 404, 409]).toContain((await page.request.delete(memberApiPaths.invitation(id))).status());
}

export async function home(page: Page) {
  await page.goto('/');
  await expect(column(page, '要你處理')).toBeVisible();
}

export async function picture(page: Page, name: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 'the page is wider than the window')
    .toBeLessThanOrEqual(0);
  await page.screenshot({ path: test.info().outputPath(name + '.png') });
}

export async function phone(page: Page, show: '要你處理' | '等待中') {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('navigation', { name: '首頁的三欄' }).getByRole('button', { name: new RegExp('^' + show) }).click();
}
