import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { invitationCreated, memberApiPaths } from '@brain-ripple/contracts/members';
import { sidebarApiPaths, sidebarPrefs } from '@brain-ripple/contracts/sidebar';
import { rail } from './nav.ts';

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

async function newPage(browser: Browser) {
  const context = await browser.newContext();
  contexts.push(context);
  return context.newPage();
}

/** A new member (outer tier), invited by Alice; signed in on a computer whose own pins are `local` (localStorage).
 *  `prepare` runs on that computer's context first (to route its requests). */
async function newMember(browser: Browser, local: string[], prepare?: (context: BrowserContext) => Promise<unknown>) {
  const id = Math.random().toString(36).slice(2, 10);
  const alice = await newPage(browser);
  await alice.goto('/?as=alice');
  await alice.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(alice.getByText('Bell Tech', { exact: true })).toBeVisible();
  const created = await alice.request.post(memberApiPaths.invitations, { data: { email: `invitee-${id}@example.test`, tier: 'outer' } });
  expect(created.status()).toBe(201);
  const link = invitationCreated.parse(await created.json()).invite_url;
  await alice.context().close();

  const context = await browser.newContext();
  contexts.push(context);
  await prepare?.(context);
  const page = await context.newPage();
  await page.goto(new URL(link).pathname + '?as=invitee-' + id);
  await page.evaluate((pins) => { localStorage.setItem('br-nav-pins', JSON.stringify(pins)); }, local);
  const card = page.getByRole('region', { name: '接受邀請' });
  await card.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await card.getByRole('button', { name: '接受邀請' }).click();
  await page.getByRole('button', { name: '我已了解' }).click();
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
  return { id, page };
}

/** The same person on another computer that has its own pins. */
async function anotherComputer(browser: Browser, id: string, local: string[]) {
  const page = await newPage(browser);
  await page.goto('/?as=invitee-' + id);
  await page.evaluate((pins) => { localStorage.setItem('br-nav-pins', JSON.stringify(pins)); }, local);
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
  return page;
}

const pinned = (page: Page) => rail(page).locator('.rail-pins > button .rail-label');
const localCopy = (page: Page) => page.evaluate(() => localStorage.getItem('br-nav-pins'));
const onServer = async (page: Page) => sidebarPrefs.parse(await (await page.request.get(sidebarApiPaths.prefs)).json());
const shot = async (page: Page, name: string) => { await page.screenshot({ path: test.info().outputPath(name + '.png') }); };

test('釘選存在伺服器：第一台的本機釘選搬上去一次，換電腦帶過去，後到那台不覆蓋；登出只清本機', async ({ browser }) => {
  const { id, page: first } = await newMember(browser, ['files', 'chat']);
  await expect(pinned(first)).toHaveText(['檔案', '對話', '更多']);
  await expect.poll(() => localCopy(first)).toBeNull();
  expect((await onServer(first)).pinned).toEqual(['files', 'chat']);
  await shot(first, '1-computer-a-moved');

  // Computer B had its own pins (工作): the server already has a list, so B shows the server's and drops its own.
  const second = await anotherComputer(browser, id, ['work']);
  await expect(pinned(second)).toHaveText(['檔案', '對話', '更多']);
  await expect.poll(() => localCopy(second)).toBeNull();
  expect((await onServer(second)).pinned).toEqual(['files', 'chat']);
  await shot(second, '2-computer-b-takes-server');

  // A change on B is saved on the server; A shows it when it comes back to the front (here: reload).
  await rail(second).getByRole('button', { name: /^更多/ }).click();
  const more = second.getByRole('list', { name: '全部大類' });
  await more.getByRole('button', { name: '釘選到左側：排程' }).click();
  await more.getByRole('button', { name: '上移：排程' }).click();
  await expect(pinned(second)).toHaveText(['檔案', '排程', '對話', '更多']);
  await expect(second.getByText('換瀏覽器或電腦也會帶過去')).toBeVisible();
  await expect.poll(async () => (await onServer(second)).pinned).toEqual(['files', 'schedules', 'chat']);
  await shot(second, '3-computer-b-changed');
  await first.reload();
  await expect(pinned(first)).toHaveText(['檔案', '排程', '對話', '更多']);
  expect(await localCopy(first)).toBeNull();

  await rail(first).getByRole('button', { name: /^帳號：/ }).click();
  await rail(first).getByRole('button', { name: '登出' }).click();
  await expect(first.getByRole('button', { name: '用 Google 帳號登入' })).toBeVisible();
  expect(await localCopy(first)).toBeNull();
  await first.goto('/?as=invitee-' + id);
  await first.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(pinned(first)).toHaveText(['檔案', '排程', '對話', '更多']);
});

test('搬移失敗：本機釘選留著繼續用、不顯示錯誤，下次開啟再搬；存檔失敗時退回並說原因', async ({ browser }) => {
  // The server refuses the move (503): this computer keeps and uses its own pins, with no error.
  const refused: string[] = [];
  const { page } = await newMember(browser, ['work', 'files'], context => context.route('**' + sidebarApiPaths.prefs, async (route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    refused.push(route.request().postData() ?? '');
    return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":{"code":"UNAVAILABLE"}}' });
  }));
  await expect(pinned(page)).toHaveText(['工作', '檔案', '更多']);
  await expect.poll(() => refused.length).toBeGreaterThan(0);
  expect(JSON.parse(refused[0] ?? '{}')).toEqual({ pinned: ['work', 'files'], only_if_unsaved: true });
  expect(await localCopy(page)).toBe('["work","files"]');
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect((await onServer(page)).updated_at).toBeNull();
  await shot(page, '4-move-failed-keeps-local');

  // The server is back: the next open moves them and the browser's copy goes.
  await page.context().unroute('**' + sidebarApiPaths.prefs);
  await page.reload();
  await expect(pinned(page)).toHaveText(['工作', '檔案', '更多']);
  await expect.poll(() => localCopy(page)).toBeNull();
  expect((await onServer(page)).pinned).toEqual(['work', 'files']);

  // A change the server does not take: the previous list comes back, with the reason.
  await page.context().route('**' + sidebarApiPaths.prefs, route => route.request().method() === 'PUT'
    ? route.fulfill({ status: 503, contentType: 'application/json', body: '{}' }) : route.fallback());
  await rail(page).getByRole('button', { name: /^更多/ }).click();
  await page.getByRole('list', { name: '全部大類' }).getByRole('button', { name: '取消釘選：工作' }).click();
  await expect(page.getByRole('alert')).toHaveText('釘選沒有存到：系統忙碌，請稍後再試。');
  await expect(pinned(page)).toHaveText(['工作', '檔案', '更多']);
  expect((await onServer(page)).pinned).toEqual(['work', 'files']);
  await shot(page, '5-save-failed-reverted');
});

test('舊預設的六個換成四個；之後自己釘成六個就保留', async ({ browser }) => {
  const { page } = await newMember(browser, ['home', 'agents', 'chat', 'work', 'schedules', 'files']);
  await expect(pinned(page)).toHaveText(['首頁', 'Agent', '對話', '工作', '更多']);
  expect((await onServer(page)).updated_at).toBeNull();

  await rail(page).getByRole('button', { name: /^更多/ }).click();
  const more = page.getByRole('list', { name: '全部大類' });
  await more.getByRole('button', { name: '釘選到左側：排程' }).click();
  await more.getByRole('button', { name: '釘選到左側：檔案' }).click();
  await expect.poll(async () => (await onServer(page)).pinned.length).toBe(6);
  await page.reload();
  await expect(pinned(page)).toHaveText(['首頁', 'Agent', '對話', '工作', '排程', '檔案', '更多']);
});
