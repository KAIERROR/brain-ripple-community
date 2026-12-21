import { meView } from '@brain-ripple/contracts/auth';
import { dmMessageRecord, dmRecord } from '@brain-ripple/contracts/chat';
import { promotionApiPaths, promotionCreate, promotionResult } from '@brain-ripple/contracts/promotions';
import { workItemPage } from '@brain-ripple/contracts/work-graph';
import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';

import { category, rail, signInHere } from './nav.ts';
import { readSynced } from './synced-read.ts';

const signInButton = (page: Page) => page.getByRole('button', { name: '用 Google 帳號登入' });
const needsMe = (page: Page) => page.getByRole('region', { name: /^要你處理/ });
const ask = (page: Page, dmId: string) => needsMe(page).locator(`a[href="#/dm/${dmId}"]`);
const card = (page: Page, title: string) => page.getByRole('article', { name: '同意卡：' + title });

/** Bob, in his own browser, writes to Alice and asks to promote that message. */
async function bobAsks(browser: Browser, aliceId: string, text: string, title: string) {
  const context = await browser.newContext();
  try {
    const bob = await context.newPage();
    await bob.goto('/?as=bob');
    await signInHere(bob);
    const dm = dmRecord.parse(await (await bob.request.post('/api/dms', { data: { user_id: aliceId } })).json());
    const said = dmMessageRecord.parse(await (await bob.request.post(`/api/dms/${dm.id}/messages`, { data: { body: text } })).json());
    const asked = await bob.request.post(promotionApiPaths.create, { data: promotionCreate.parse({
      source_kind: 'dm', dm_id: dm.id, message_ids: [said.id], target_kind: 'work_item', title,
    }) });
    expect(asked.status()).toBe(201);
    expect(promotionResult.parse(await asked.json()).promotion.status).toBe('pending');
    return dm.id;
  } finally {
    await context.close();
  }
}

test(' 同意卡只給被問的人：登出馬上消失，提問的人在同一個網址登入也看不到；拒絕後什麼都沒建立', async ({ page, browser }) => {
  test.setTimeout(90_000); // Two people's browsers.
  const id = crypto.randomUUID().slice(0, 8);
  const text = '報價先給你看（假資料）' + id;
  const title = '整理報價（假資料）' + id;

  await page.goto('/?as=alice');
  await signInHere(page);
  const me = meView.parse(await readSynced(page, '/api/me'));
  // The line arrives live, with no reload: who and how many, not the title or the text.
  const dmId = await bobAsks(browser, me.user_id, text, title);
  await category(page, '首頁');
  await expect(ask(page, dmId).first()).toBeVisible();
  await expect(needsMe(page)).not.toContainText(id);
  await ask(page, dmId).first().click();
  await expect(card(page, title)).toContainText(text);
  await expect(card(page, title).getByRole('button', { name: '同意' })).toBeEnabled();
  await page.screenshot({ path: test.info().outputPath('s5k-01e-real-card.png') });

  // Signing out, without reading the page again (the mark stays), takes the card and the message off the page.
  await page.evaluate(() => { document.documentElement.dataset['samePage'] = 'yes'; });
  await rail(page).getByRole('button', { name: /^帳號：/ }).click();
  await rail(page).getByRole('button', { name: '登出' }).click();
  await expect(signInButton(page)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.dataset['samePage'])).toBe('yes');
  await expect(card(page, title)).toHaveCount(0);
  await expect(page.getByText(id)).toHaveCount(0);
  const kept = await page.evaluate(() => JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]));
  expect(kept).not.toContain(id);

  // Bob asked: he reads his own message there, and gets no line and no card.
  await page.goto('/?as=bob');
  await signInHere(page);
  await category(page, '首頁');
  await expect(needsMe(page)).toBeVisible();
  await expect(ask(page, dmId)).toHaveCount(0);
  await page.goto('/?as=bob#/dm/' + dmId);
  await expect(page.getByRole('list', { name: '訊息' }).getByText(text)).toBeVisible();
  await expect(card(page, title)).toHaveCount(0);
  await rail(page).getByRole('button', { name: /^帳號：/ }).click();
  await rail(page).getByRole('button', { name: '登出' }).click();
  await expect(signInButton(page)).toBeVisible();

  await page.goto('/?as=alice#/dm/' + dmId);
  await signInHere(page);
  await page.goto('/?as=alice#/dm/' + dmId);
  await card(page, title).getByRole('button', { name: '拒絕' }).click();
  await expect(page.getByRole('status').filter({ hasText: '已拒絕。什麼都沒有建立，訊息仍然只在這個私訊裡。' })).toBeVisible();
  await expect(card(page, title)).toHaveCount(0);
  const items = workItemPage.parse(await (await page.request.get('/api/work-items?limit=100')).json()).items;
  expect(items.filter(item => item.title === title)).toEqual([]);
});
