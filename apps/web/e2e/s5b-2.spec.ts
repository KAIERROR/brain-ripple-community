import { expect, test } from '@playwright/test';
import { category, messageAdd, rail, sidebar } from './nav.ts';
import type { Browser, BrowserContext, Page } from '@playwright/test';

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

async function signIn(browser: Browser, who: string) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`/?as=${who}`);
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(rail(page)).toBeVisible();
  // The shell opens on 首頁 now; DMs are listed under 對話.
  await category(page, '訊息');
  return page;
}

const messages = (page: Page) => page.getByRole('list', { name: '訊息' });
const live = { timeout: 5000 };
// Members are sorted by id, so the two other names can come in either order.
const either = (a: string, b: string) => new RegExp(`${a}、${b}|${b}、${a}`);

test('新私訊勾兩位同事開群組私訊：三人都看得到、外人打不開；同一組人回到同一則；最多勾 8 位', async ({ browser }) => {
  const suffix = String(Date.now());
  const [alice, bob, carol, dave] = await Promise.all([
    signIn(browser, 'alice'), signIn(browser, 'bob'), signIn(browser, 'carol'), signIn(browser, 'dave'),
  ]);

  await (await messageAdd(alice)).getByRole('button', { name: '新私訊' }).click();
  const open = alice.getByRole('button', { name: /^開群組私訊/ });
  await expect(alice.getByRole('status').filter({ hasText: '再勾 2 位就能開群組私訊。' })).toBeVisible();
  await expect(open).toBeDisabled();
  await alice.getByRole('checkbox', { name: '把 Bob 加進群組' }).check();
  await expect(open).toBeDisabled();
  await alice.getByRole('checkbox', { name: '把 Carol 加進群組' }).check();
  await expect(open).toHaveText('開群組私訊（3 人）');
  await expect(alice.getByRole('status').filter({ hasText: '已選 2 位同事。' })).toBeVisible();
  await alice.screenshot({ path: test.info().outputPath('s5b-2-pick.png'), fullPage: true });
  await open.click();

  await expect(alice).toHaveURL(/#\/dm\/dm_/);
  const groupHash = new URL(alice.url()).hash;
  await expect(alice.getByRole('heading', { level: 1 })).toHaveText(new RegExp(`^私訊：（3 人）(${either('Bob', 'Carol').source})$`));
  const aliceRow = sidebar(alice).getByRole('button', { name: new RegExp(`^（3 人）(?:${either('Bob', 'Carol').source})`) });
  await expect(aliceRow).toBeVisible();
  await alice.getByRole('textbox', { name: '訊息' }).fill('三個人對一下時程' + suffix);
  await alice.getByRole('textbox', { name: '訊息' }).press('Enter');
  await expect(messages(alice).getByText('三個人對一下時程' + suffix)).toBeVisible();
  await alice.screenshot({ path: test.info().outputPath('s5b-2-group.png'), fullPage: true });

  // Bob and Carol both get it in their sidebar, named by the two others.
  for (const [page, a, b] of [[bob, 'Alice', 'Carol'], [carol, 'Alice', 'Bob']] as const) {
    const row = sidebar(page).getByRole('button', { name: either(a, b) });
    await expect(row).toBeVisible(live);
    await row.click();
    await expect(page).toHaveURL(new RegExp(groupHash + '$'));
    await expect(messages(page).getByText('三個人對一下時程' + suffix)).toBeVisible(live);
  }
  await carol.getByRole('textbox', { name: '訊息' }).fill('我週四可以' + suffix);
  await carol.getByRole('textbox', { name: '訊息' }).press('Enter');
  await expect(messages(alice).getByText('我週四可以' + suffix)).toBeVisible(live);
  await expect(messages(bob).getByText('我週四可以' + suffix)).toBeVisible(live);

  // Dave is not in it: no row, and the link is refused.
  await expect(sidebar(dave).getByRole('button', { name: /（3 人）/ })).toHaveCount(0);
  await dave.goto('/' + groupHash);
  await expect(dave.getByText('找不到這個對話，或你沒有權限。')).toBeVisible();
  await expect(dave.getByText('三個人對一下時程' + suffix)).toHaveCount(0);

  // The same people, picked in another order, come back to the same group DM.
  await (await messageAdd(alice)).getByRole('button', { name: '新私訊' }).click();
  await alice.getByRole('checkbox', { name: '把 Carol 加進群組' }).check();
  await alice.getByRole('checkbox', { name: '把 Bob 加進群組' }).check();
  await alice.getByRole('button', { name: '開群組私訊（3 人）' }).click();
  await expect(alice).toHaveURL(new RegExp(groupHash + '$'));
  await expect(messages(alice).getByText('我週四可以' + suffix)).toBeVisible();

  // At most 8 others (9 with you): once full, the unticked boxes are disabled.
  await (await messageAdd(alice)).getByRole('button', { name: '新私訊' }).click();
  const boxes = alice.getByRole('checkbox', { name: /加進群組$/ });
  expect(await boxes.count()).toBeGreaterThan(8);
  for (let index = 0; index < 8; index += 1) await boxes.nth(index).check();
  await expect(alice.getByRole('status').filter({ hasText: '已選到上限：連你 9 人。' })).toBeVisible();
  await expect(alice.getByRole('button', { name: '開群組私訊（9 人）' })).toBeEnabled();
  await expect(boxes.nth(8)).toBeDisabled();
  await boxes.nth(0).uncheck();
  await expect(boxes.nth(8)).toBeEnabled();
  await alice.setViewportSize({ width: 390, height: 800 });
  await alice.screenshot({ path: test.info().outputPath('s5b-2-width-390.png'), fullPage: true });
});
