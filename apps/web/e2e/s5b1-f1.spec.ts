import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';

import { archivedChannels, category, sidebar, signInHere } from './nav.ts';

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

async function signIn(browser: Browser, who: string) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`/?as=${who}`);
  await signInHere(page);
  return page;
}
const shot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(`s5b1-f1-${name}.png`), fullPage: true });
const run = Date.now().toString(36).slice(-5);

/** Fills and sends the create form of `kind`, ticking the members by name; returns on the new unit's page. */
async function createUnit(page: Page, kind: '部門' | '專案', name: string, members: readonly string[]) {
  await category(page, '設定');
  await sidebar(page).getByRole('button', { name: `＋建立${kind}` }).click();
  const form = page.getByRole('form', { name: `建立${kind}` });
  await form.getByLabel('名稱').fill(name);
  await form.getByLabel('說明').fill(`E2E ${kind}（假資料）`);
  for (const member of members) await form.getByRole('checkbox', { name: member, exact: true }).check();
  const created = page.waitForResponse(response => new URL(response.url()).pathname === '/api/org-units' && response.request().method() === 'POST');
  await form.getByRole('button', { name: `建立${kind}` }).click();
  expect((await created).status()).toBe(201);
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
  return page.url().split('/').pop() ?? '';
}

test('核心圈建部門和專案；內圈只在自己的單位、沒有封存和加 Agent；外圈不能建；看不到的專案顯示找不到', async ({ browser }) => {
  test.setTimeout(90_000); // Three people sign in and three units are made.
  const department = `E2E業務${run}`;
  const project = `E2E官網${run}`;
  const hidden = `E2E祕密${run}`;
  const alice = await signIn(browser, 'alice');
  await category(alice, '設定');
  await expect(sidebar(alice).getByRole('button', { name: '＋建立部門' })).toBeVisible();
  await expect(sidebar(alice).getByRole('button', { name: '＋建立專案' })).toBeVisible();

  await createUnit(alice, '部門', department, ['Bob']);
  // Core sees every control: add agents, assign a lead, archive.
  await expect(alice.getByRole('button', { name: '封存部門' })).toBeVisible();
  await expect(alice.getByLabel('角色')).toBeVisible();
  await expect(alice.getByText('知識空間')).toHaveCount(0);
  await shot(alice, 'core-department');
  await createUnit(alice, '專案', project, ['Bob']);
  await expect(alice.getByRole('button', { name: '結案並封存' })).toBeVisible();
  const hiddenId = await createUnit(alice, '專案', hidden, []);

  // Their channels are in the one channel list, like any other.
  await category(alice, '訊息');
  const nav = sidebar(alice);
  await expect(nav.getByRole('heading', { level: 2 })).toHaveText(['訊息', '頻道', '私訊']);
  await expect(nav.getByRole('button', { name: '# ' + project, exact: true })).toBeVisible();
  await expect(nav.getByRole('button', { name: '# ' + department, exact: true })).toBeVisible();
  await shot(alice, 'core-sidebar');
  // A group folds; the channel I am on stays. 「訊息」 opened one of my channels, so pick which one first.
  await nav.getByRole('button', { name: '# ' + department, exact: true }).click();
  await expect(nav.getByRole('button', { name: '# ' + department, exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(alice.getByRole('heading', { level: 1, name: department })).toBeVisible();
  await nav.getByRole('button', { name: '頻道', exact: true }).click();
  await expect(nav.getByRole('button', { name: '# ' + project, exact: true })).toHaveCount(0);
  await expect(nav.getByRole('button', { name: '# ' + department, exact: true })).toBeVisible();
  await nav.getByRole('button', { name: '頻道', exact: true }).click();
  await expect(nav.getByRole('button', { name: '# ' + project, exact: true })).toBeVisible();

  // Bob (inner, a member): the unit's channel is in his list; no archive, no lead choice, no agents; projects only.
  const bob = await signIn(browser, 'bob');
  await category(bob, '設定');
  await expect(sidebar(bob).getByRole('button', { name: '＋建立部門' })).toHaveCount(0);
  await expect(sidebar(bob).getByRole('button', { name: '＋建立專案' })).toBeVisible();
  await category(bob, '訊息');
  await sidebar(bob).getByRole('button', { name: '# ' + department, exact: true }).click();
  await bob.getByRole('button', { name: '部門頁' }).click();
  await expect(bob.getByRole('heading', { level: 1, name: department })).toBeVisible();
  await expect(bob.locator('.unit-members').getByText('Bob')).toBeVisible();
  await expect(bob.getByRole('button', { name: /封存/ })).toHaveCount(0);
  await expect(bob.getByRole('form', { name: '加入成員' })).toHaveCount(0);
  await expect(bob.getByRole('button', { name: /移出/ })).toHaveCount(0);
  await shot(bob, 'inner-member-page');
  // A project he is not in: the same words as one that does not exist.
  await bob.goto(`/#/org-unit/${hiddenId}`);
  await expect(bob.getByRole('heading', { level: 1, name: '找不到這個專案' })).toBeVisible();
  await expect(bob.getByText(hidden)).toHaveCount(0);
  await shot(bob, 'inner-hidden-project');

  // Carol (outer): no create buttons; the API refuses anyway.
  const carol = await signIn(browser, 'carol');
  await category(carol, '設定');
  await expect(sidebar(carol).getByRole('button', { name: '＋建立部門' })).toHaveCount(0);
  await expect(sidebar(carol).getByRole('button', { name: '＋建立專案' })).toHaveCount(0);
  expect((await carol.request.post('/api/org-units', { data: { kind: 'project', name: `E2E外圈${run}` } })).status()).toBe(403);
  await shot(carol, 'outer-sidebar');
});

test('結案的專案：側欄灰色、標已封存、收在清單最下面，頻道不能再發訊息', async ({ browser }) => {
  const project = `E2E結案${run}`;
  const alice = await signIn(browser, 'alice');
  await createUnit(alice, '專案', project, []);
  const archived = alice.waitForResponse(response => response.request().method() === 'PATCH'
    && new URL(response.url()).pathname.startsWith('/api/org-units/'));
  await alice.getByRole('button', { name: '結案並封存' }).click();
  expect((await archived).status()).toBe(200);
  await expect(alice.getByText('已封存').first()).toBeVisible();
  await expect(alice.getByRole('button', { name: '解除封存' })).toBeVisible();
  await expect(alice.getByRole('form', { name: '加入成員' })).toHaveCount(0);
  await alice.getByRole('button', { name: '進入頻道' }).click();
  await expect(alice.getByText('這個專案已封存，不能再發訊息。')).toBeVisible();
  await expect(alice.getByText('沒有留下訊息。')).toBeVisible();
  await expect(alice.getByRole('form', { name: '發送訊息' })).toHaveCount(0);
  await category(alice, '訊息');
  const row = (await archivedChannels(alice)).locator('.archived').filter({ hasText: project });
  await expect(row).toBeVisible();
  await expect(row).toContainText('已封存');
  await shot(alice, 'archived-project');
  // Back open: the message box returns.
  await alice.getByRole('button', { name: '專案頁' }).click();
  await alice.getByRole('button', { name: '解除封存' }).click();
  await expect(alice.getByRole('button', { name: '結案並封存' })).toBeVisible();
});

test('手機寬度：單位頁開全頁', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const project = `E2E手機${run}`;
  await createUnit(alice, '專案', project, []);
  await alice.setViewportSize({ width: 390, height: 844 });
  await expect(alice.getByRole('heading', { level: 1, name: project })).toBeVisible();
  const box = await alice.locator('.org-unit-page').boundingBox();
  expect(box?.width ?? 0).toBeGreaterThan(340);
  await shot(alice, 'mobile-project');
});
