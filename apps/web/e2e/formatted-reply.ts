import { expect } from '@playwright/test';
import type { Locator } from '@playwright/test';

/** The text shown for mockFormattedReply, including which address can be opened. */
export async function expectFormattedReply(reply: Locator) {
  await expect(reply.getByRole('heading', { name: '整理結果（假資料）' })).toBeVisible();
  await expect(reply.getByRole('listitem')).toHaveText(['核對清單', '留下紀錄']);
  await expect(reply.getByRole('cell', { name: '已核對' })).toBeVisible();
  await expect(reply.getByRole('region', { name: '程式碼，可左右捲動' })).toHaveText('const count = 12;');
  await expect(reply.getByRole('button', { name: '複製', exact: true })).toBeVisible();
  await expect(reply.getByRole('button', { name: '複製表格' })).toBeVisible();
  const link = reply.getByRole('link', { name: '參考說明' });
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute('href', 'https://github.com/example/reply');
  await expect(reply.locator('.reply-address')).toHaveText('（https://example.com/help）');
  await expect(reply.getByRole('link', { name: '外部參考' })).toHaveCount(0);
}
