import { meView } from '@brain-ripple/contracts/auth';
import { channelCreate, channelRecord } from '@brain-ripple/contracts/chat';
import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import { defaultTierLabels } from '@brain-ripple/contracts/members';
import { promotionApiPaths, promotionMade } from '@brain-ripple/contracts/promotions';
import { graphViewPage } from '@brain-ripple/contracts/work-graph';

import { rail, signInHere } from './nav.ts';
import { readSynced } from './synced-read.ts';

const signInButton = (page: Page) => page.getByRole('button', { name: '用 Google 帳號登入' });
const form = (page: Page) => page.getByRole('form', { name: '升級訊息' });
const bar = (page: Page) => page.getByRole('group', { name: '選取要升級的訊息' });
const decision = (page: Page) => form(page).getByRole('radio', { name: '決策' });
const workItem = (page: Page) => form(page).getByRole('radio', { name: '工作項' });
const guestReason = `從這個頻道升級的工作項，資料等級是「內部」，你的身分「${defaultTierLabels.guest}」讀不到。請找能讀的成員代升。`;
const unknownReason = '還在確認你的身分，暫時不能選決策。可以先升級成工作項。';

/** Dave signs in on `page`; Alice, in her own browser, makes a 公開 channel with him in it (更外圈 may not make one). */
async function channelWithDave(page: Page, browser: Browser, name: string) {
  await page.goto('/?as=dave');
  await signInHere(page);
  const me = meView.parse(await readSynced(page, '/api/me'));
  expect(me.tier).toBe('guest');
  const context = await browser.newContext();
  try {
    const alice = await context.newPage();
    await alice.goto('/?as=alice');
    await signInHere(alice);
    const created = await alice.request.post('/api/channels', { data: channelCreate.parse({
      name, visibility: 'public', data_level: 'public', member_ids: [me.user_id],
    }) });
    expect(created.status()).toBe(201);
    return '#/channel/' + channelRecord.parse(await created.json()).id;
  } finally {
    await context.close();
  }
}

async function say(page: Page, text: string) {
  await page.getByRole('textbox', { name: '訊息' }).fill(text);
  await page.getByRole('button', { name: '送出' }).click();
}

async function openForm(page: Page, text: string) {
  const line = page.getByRole('list', { name: '訊息' }).locator('li.message', { hasText: text });
  await line.hover();
  await line.getByRole('button', { name: /^更多：/ }).click();
  await page.getByRole('menuitem', { name: '升級成工作項／決策' }).click();
  await bar(page).getByRole('button', { name: '下一步' }).click();
}

test(' 更外圈不能升級頻道訊息，表單請他找能讀的成員代升；升級表單填到一半登出馬上消失，換人登入也看不到', async ({ page, browser }) => {
  test.setTimeout(90_000); // Two people's browsers.
  const id = crypto.randomUUID().slice(0, 8);
  const title = '填到一半的標題（假資料）' + id;
  const note = '填到一半的補充（假資料）' + id;
  const text = '週五一起吃麵（假資料）' + id;

  const hash = await channelWithDave(page, browser, '升級登出驗收 ' + id);
  await page.goto('/?as=dave' + hash);
  await page.reload();
  await say(page, text);
  await openForm(page, text);

  await expect(decision(page)).toBeDisabled();
  await expect(workItem(page)).toBeDisabled();
  await expect(form(page)).toContainText(guestReason);
  await form(page).getByRole('textbox', { name: '標題' }).fill(title);
  await form(page).getByRole('textbox', { name: /^補充/ }).fill(note);
  await expect(form(page).getByRole('button', { name: '建立工作項' })).toBeDisabled();
  await page.screenshot({ path: test.info().outputPath('s5k-01d-guest-form.png') });
  const size = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 780 });
  await expect(form(page)).toContainText(guestReason);
  await page.screenshot({ path: test.info().outputPath('s5k-01d-guest-form-phone.png') });
  if (size) await page.setViewportSize(size);

  // Signing out, without reading the page again (the mark stays), takes the form and the message off the page.
  await page.evaluate(() => { document.documentElement.dataset['samePage'] = 'yes'; });
  await rail(page).getByRole('button', { name: /^帳號：/ }).click();
  await rail(page).getByRole('button', { name: '登出' }).click();
  await expect(signInButton(page)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.dataset['samePage'])).toBe('yes');
  await expect(form(page)).toHaveCount(0);
  await expect(page.getByText(text)).toHaveCount(0);
  const kept = await page.evaluate(() => JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]));
  expect(kept).not.toContain(id);

  await page.goto('/?as=alice');
  await signInHere(page);
  await page.goto('/?as=alice' + hash);
  await expect(page.getByRole('heading', { name: '# 升級登出驗收 ' + id })).toBeVisible();
  await expect(form(page)).toHaveCount(0);
  await expect(bar(page)).toHaveCount(0);
  await expect(page.getByText(title)).toHaveCount(0);
  await expect(page.getByText(note)).toHaveCount(0);
});

test(' 身分還沒讀到時決策不能選；Agent 清單讀取失敗時，更外圈照樣不能升級', async ({ page, browser }) => {
  test.setTimeout(90_000); // Two people's browsers.
  const id = crypto.randomUUID().slice(0, 8);
  const text = '週五一起吃麵（假資料）' + id;
  const hash = await channelWithDave(page, browser, '升級身分驗收 ' + id);

  // The Agent list fails on every read; who I am is held back until the form has been looked at.
  let failed = 0;
  let release: () => void = () => { /* replaced below */ };
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(url => url.pathname === '/api/agents', async route => {
    failed += 1;
    await route.fulfill({ status: 503, json: { message: '假的故障' } });
  });
  await page.route(url => url.pathname === '/api/me', async route => { await held; await route.continue(); });
  await page.goto('/?as=dave' + hash);
  await page.reload();
  await say(page, text);
  await openForm(page, text);

  await expect(decision(page)).toBeDisabled();
  await expect(form(page)).toContainText(unknownReason);
  await expect(workItem(page)).toBeEnabled();
  expect(failed).toBeGreaterThan(0);
  release();
  await expect(form(page)).toContainText(guestReason);
  await expect(decision(page)).toBeDisabled();
  await expect(workItem(page)).toBeDisabled();
});

test('核心圈選「機密」，建立的工作項就是「機密」，不是公開頻道的預設「內部」', async ({ page }) => {
  const id = crypto.randomUUID().slice(0, 8);
  const text = '週五一起吃麵（假資料）' + id;
  await page.goto('/?as=alice');
  await signInHere(page);
  const created = await page.request.post('/api/channels', { data: channelCreate.parse({
    name: '升級等級驗收 ' + id, visibility: 'public', data_level: 'public',
  }) });
  expect(created.status()).toBe(201);
  await page.goto('/?as=alice#/channel/' + channelRecord.parse(await created.json()).id);
  await page.reload();
  await say(page, text);
  await openForm(page, text);

  const level = form(page).getByRole('combobox', { name: '資料等級' });
  await expect(level).toHaveValue('internal');
  await level.selectOption({ label: '機密' });
  await form(page).getByRole('textbox', { name: '標題' }).fill('等級驗收（假資料）' + id);
  const [answer] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'POST'
      && new URL(response.url()).pathname === promotionApiPaths.create),
    form(page).getByRole('button', { name: '建立工作項' }).click(),
  ]);
  expect(answer.status()).toBe(201);
  const made = promotionMade.parse(await answer.json());
  // The overview names each work item's level, newest first.
  const rows = graphViewPage.parse(await readSynced(page, '/api/graph?type=work_item&limit=50')).items;
  expect(rows.find(row => row.id === made.object_id)?.data_level).toBe('confidential');
});
