import { expect, test } from '@playwright/test';

test('兩步驗收、改問原提問人、自動歸檔、成果總整理（預覽資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '派工卡的假資料只在本機預覽供應。');
  await page.goto('/?as=bob');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
  await page.goto(String(test.info().config.metadata['mockUrl']));
  const inbox = page.getByRole('region', { name: '派工卡' });

  const mine = inbox.getByRole('article', { name: '整理已過期限的訪談', exact: true });
  await expect(mine).toContainText('已逾期');
  await mine.getByRole('button', { name: '完成，請驗收' }).click();
  const submit = mine.getByRole('form', { name: '送出驗收' });
  await expect(submit.getByRole('button', { name: '送出驗收' })).toBeDisabled();
  await submit.getByLabel('成果摘要').fill('訪談重點整理好了');
  await submit.getByRole('button', { name: '送出驗收' }).click();
  await expect(mine).toContainText('待驗收');
  await expect(mine).toContainText('3 天沒有回覆會自動驗收');
  await expect(mine).toContainText('（台北時間）');
  await expect(mine).toContainText('等交付助理（專案主管）驗收');
  await expect(mine).not.toContainText('已逾期');

  const review = inbox.getByRole('article', { name: '等你驗收的訪談整理', exact: true });
  await expect(review).toContainText('沒有把握，改問你驗收');
  const agentReviews = inbox.getByRole('article', { name: '交付助理還在驗收的問卷', exact: true });
  await expect(agentReviews.getByRole('button', { name: '驗收', exact: true })).toHaveCount(0);
  await review.getByText('查看成果').click();
  await expect(review).toContainText('12 則訪談整理成 5 個主題');
  await review.getByRole('button', { name: '退回修改' }).click();
  const redo = review.getByRole('form', { name: '退回修改' });
  await expect(redo.getByLabel('要修改的地方')).toHaveAttribute('maxlength', '1000');
  await redo.getByLabel('要修改的地方').fill('請補上原話出處');
  await redo.getByRole('button', { name: '確認退回修改' }).click();
  await expect(review).toContainText('進行中');
  await expect(review).toContainText('第 1 次修改');

  const self = inbox.getByRole('article', { name: '自己交給自己的筆記', exact: true });
  await expect(self.getByRole('button', { name: '完成，請驗收' })).toHaveCount(0);
  await self.getByRole('button', { name: '完成', exact: true }).click();
  await self.getByLabel('成果摘要').fill('筆記整理完');
  await self.getByRole('button', { name: '確認完成' }).click();
  await expect(self).toContainText('成果已歸檔到「新版官網」專案知識空間');

  await expect(inbox.getByRole('article', { name: '過了三天的週報', exact: true })).toContainText('已自動驗收');

  const archived = inbox.getByRole('article', { name: '檢查試用成果', exact: true });
  await archived.getByText('查看上層工作').click();
  const rollup = archived.getByRole('region', { name: '成果總整理' });
  await expect(rollup.getByRole('list', { name: '子工作成果' })).toContainText('檢查試用成果');
  await expect(rollup).toContainText('你看不到的工作');
  // The viewer asked for 「整理使用者訪談」 (its 交辦人), so they write the 總整理 from their own card, not as an executor.
  await review.getByText('查看上層工作').click();
  const parentNote = review.getByRole('region', { name: '成果總整理' });
  await parentNote.getByRole('button', { name: '寫總整理' }).click();
  await parentNote.getByRole('textbox', { name: '總整理' }).fill('試用正常，訪談整理進行中。');
  await parentNote.getByRole('button', { name: '儲存總整理' }).click();
  await expect(parentNote).toContainText('試用正常，訪談整理進行中。');

  await page.screenshot({ path: test.info().outputPath('s5b1-f3.png'), fullPage: true });
});
