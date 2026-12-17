import { expect, test } from '@playwright/test';
import type { Browser } from '@playwright/test';
import { category, sidebar, signInHere } from './nav.ts';

async function signIn(browser: Browser, who: string) {
  const page = await (await browser.newContext()).newPage();
  await page.goto('/?as=' + who);
  await signInHere(page);
  await category(page, '訊息');
  return page;
}

test('頻道標題旁的人數：別人加入後，再打開頻道看到新的人數', async ({ browser }) => {
  const name = '人數 ' + Math.random().toString(36).slice(2, 8);
  const alice = await signIn(browser, 'alice');
  await sidebar(alice).getByRole('button', { name: '＋建立頻道' }).click();
  await alice.getByLabel('名稱').fill(name);
  await alice.getByRole('button', { name: '建立頻道', exact: true }).click();
  await expect(alice.getByRole('heading', { name: '# ' + name })).toBeVisible();
  await expect(alice.getByText('成員 1 人', { exact: true })).toBeVisible();

  const bob = await signIn(browser, 'bob');
  await sidebar(bob).getByRole('button', { name: '瀏覽公開頻道' }).click();
  await bob.getByRole('button', { name: '加入 ' + name }).click();
  await expect(bob.getByText('成員 2 人', { exact: true })).toBeVisible();

  // 首頁 does not read the channel list, so only opening the channel again can bring the new count.
  await category(alice, '首頁');
  await expect(alice.getByRole('heading', { name: '# ' + name })).toHaveCount(0);
  await category(alice, '訊息');
  await sidebar(alice).getByRole('button', { name: '# ' + name }).click();
  await expect(alice.getByText('成員 2 人', { exact: true })).toBeVisible();
  await alice.context().close();
  await bob.context().close();
});
