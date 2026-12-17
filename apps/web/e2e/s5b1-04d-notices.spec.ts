import { expect, test } from '@playwright/test';
import { category, signInHere } from './nav.ts';
import type { Page } from '@playwright/test';

const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);

async function openStaff(page: Page) {
  await page.goto(configUrl('webUrl') + '/');
  await signInHere(page);
  await page.goto(configUrl('mockUrl'));
  await category(page, 'Agent');
  await page.getByRole('button', { name: /^我的幕僚/ }).click();
  return page.getByRole('list', { name: '幕僚對話' });
}

test('幕僚對話裡的通知只有固定句和「打開」，看不到的寫明，每日摘要只列筆數', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '通知的假資料只在本機預覽供應。');
  const chat = await openStaff(page);
  const notices = chat.getByRole('group', { name: '通知' });
  await expect(notices.filter({ hasText: '有一張派工卡要你驗收。' })).toContainText('需要你決定');
  await expect(notices.filter({ hasText: '有一件工作同一步卡住兩次了，請看一下。' })).toBeVisible();
  await expect(notices.filter({ hasText: '你交辦的一件工作已由別人接手。' })).toBeVisible();
  await expect(chat).toContainText('這一項你已經看不到。');
  // Never the card's title: the reader may lose access to it later.
  await expect(chat).not.toContainText('交付助理還在驗收的問卷');

  const digest = chat.getByRole('region', { name: '每日摘要' });
  await expect(digest).toContainText('轉交申請有結果：1 筆');
  await expect(digest).toContainText('派工卡逾期：2 筆');
  await expect(digest).toContainText('還有 2 筆，明天的摘要再列。');
  // 「看全部」 reads my records a page at a time, newest first.
  await digest.getByRole('button', { name: '看全部' }).click();
  const all = digest.getByRole('list', { name: '全部通知' }).getByRole('group', { name: '通知' });
  await expect(all).toHaveCount(5);
  await expect(all.first()).toContainText('你交辦的一張派工卡逾期了。');
  await digest.getByRole('button', { name: '載入更多' }).click();
  await expect(all).toHaveCount(6);
  await expect(digest.getByRole('button', { name: '載入更多' })).toHaveCount(0);

  // 卡住的工作也開得到（首頁），不會停在原地。
  // 「全部通知」 now lists the same one again: the first is the notice in the conversation.
  await notices.filter({ hasText: '有一件工作同一步卡住兩次了，請看一下。' }).first().getByRole('button', { name: '打開' }).click();
  await expect(page.getByRole('textbox', { name: '給幕僚的訊息' })).toHaveCount(0);
});

/** Hands @產品經理 a task (A1 is what 「自動」 allows) that needs A2: the fake Agent then asks to be widened. */
async function askWide(page: Page) {
  const composer = page.getByRole('textbox', { name: '給幕僚的訊息' });
  await composer.fill('@產品經理');
  await page.getByRole('option', { name: /^產品經理/ }).click();
  await composer.pressSequentially(' [放寬] 把摘要發到產品頻道');
  await page.getByRole('button', { name: '送出', exact: true }).click();
}

test('幕僚交辦的工作要放寬上限時跳出和私訊一樣的卡，只有提問人能決定，同意後工作完成', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '提升上限卡的假資料只在本機預覽供應。');
  const chat = await openStaff(page);
  await askWide(page);

  const card = chat.getByRole('region', { name: '放寬卡：從 A1 放寬到 A2' });
  await expect(card).toContainText('只放寬這件工作。放寬後可以：在頻道發文', { timeout: 15_000 });
  // 離開再回來（畫面重新建立，沒有新的即時事件）：還沒決定的卡要還在。
  await page.getByRole('button', { name: /^產品經理/ }).first().click();
  await expect(chat).toHaveCount(0);
  await page.getByRole('button', { name: /^我的幕僚/ }).click();
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: '只放寬這件工作' }).click();
  await expect(chat.getByRole('status', { name: '放寬卡：從 A1 放寬到 A2' })).toContainText('已同意');
  await expect(card).toHaveCount(0);
  await expect(chat).toContainText('產品經理 完成了', { timeout: 15_000 });
});

test('首頁「要你處理」也有放寬卡，寫出是哪個 Agent 的哪件工作，不必開對話就能決定：從 API 交辦的工作沒有對話可開', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '提升上限卡的假資料只在本機預覽供應。');
  const chat = await openStaff(page);
  await askWide(page);
  await expect(chat.getByRole('region', { name: '放寬卡：從 A1 放寬到 A2' })).toBeVisible({ timeout: 15_000 });

  await category(page, '首頁');
  const needsMe = page.getByRole('region', { name: /^要你處理/ });
  const card = needsMe.getByRole('region', { name: '放寬卡：從 A1 放寬到 A2' });
  await expect(card).toHaveCount(1);
  await expect(needsMe.getByText(/^產品經理・工作：/)).toBeVisible();
  await expect(card).toContainText('只放寬這件工作。放寬後可以：在頻道發文');
  await card.getByRole('button', { name: '不放寬' }).click();
  await expect(card).toHaveCount(0);
});
