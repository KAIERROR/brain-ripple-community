import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import { desktopCalls, desktopHome } from './desktop-fake.ts';
import { closeContexts } from './close-contexts.ts';

const contexts: BrowserContext[] = [];
test.afterEach(() => closeContexts(contexts));

const server = 'https://brain.example.test';
const kept = ['/Users/fake/Library/Application Support/Brain Ripple/transcripts', '/Users/fake/.brain-ripple/work'];
const sent = async (page: Page, command: string) => (await desktopCalls(page)).filter(call => call.command === command);
const question = (page: Page, name: string) => page.getByRole('alertdialog', { name });

test('桌面版：離開後還有資料沒刪掉，按「中斷配對」先問，取消就不中斷', async ({ browser }, testInfo) => {
  const page = await desktopHome(browser, contexts, { phase: 'member_left_data_kept', server, kept });
  const asked = question(page, '確定要中斷配對嗎？');
  await page.getByRole('button', { name: '中斷配對', exact: true }).click();
  await expect(asked).toContainText('App 不會再自動刪除這些資料');
  await expect(asked.getByRole('listitem')).toHaveText(kept);
  await page.screenshot({ path: testInfo.outputPath('member-left-disconnect-question.png') });

  await asked.getByRole('button', { name: '取消' }).click();
  await expect(asked).toHaveCount(0);
  expect(await sent(page, 'bridge_disconnect')).toHaveLength(0);

  await page.getByRole('button', { name: '中斷配對', exact: true }).click();
  await asked.getByRole('button', { name: '仍要中斷配對' }).click();
  await expect(page.getByRole('heading', { name: '電腦連線' })).toHaveCount(0);
  await expect(asked).toHaveCount(0);
  expect(await sent(page, 'bridge_disconnect')).toHaveLength(1);
});

test('桌面版：離開後還有資料沒刪掉，換伺服器也先問，取消就不換', async ({ browser }, testInfo) => {
  const page = await desktopHome(browser, contexts, { phase: 'member_left_data_kept', server, kept });
  const asked = question(page, '確定要變更伺服器嗎？');
  const next = 'https://other.example.test';
  await page.getByRole('button', { name: '變更網址' }).click();
  await page.getByLabel('伺服器網址').fill(next);
  await page.getByRole('button', { name: '連線', exact: true }).click();
  await expect(asked.getByRole('listitem')).toHaveText(kept);
  await page.screenshot({ path: testInfo.outputPath('member-left-server-question.png') });

  await asked.getByRole('button', { name: '取消' }).click();
  await expect(asked).toHaveCount(0);
  expect(await sent(page, 'set_server_url')).toHaveLength(0);

  await page.getByRole('button', { name: '連線', exact: true }).click();
  await asked.getByRole('button', { name: '仍要變更伺服器' }).click();
  await expect(page.getByText('已連線到 other.example.test。')).toBeVisible();
  expect(await sent(page, 'set_server_url')).toEqual([{ command: 'set_server_url', args: { url: next } }]);
});

test('桌面版：平常中斷配對不多問', async ({ browser }, testInfo) => {
  const page = await desktopHome(browser, contexts, { phase: 'running', server, kept });
  const pairing = page.getByRole('region', { name: '電腦連線' });
  await expect(pairing).toContainText('之後重新連接，資料夾要再選一次。');
  await pairing.screenshot({ path: testInfo.outputPath('pairing-running-wide.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => pairing.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
  await pairing.screenshot({ path: testInfo.outputPath('pairing-running-narrow.png') });
  await page.getByRole('button', { name: '中斷配對', exact: true }).click();
  await expect(page.getByRole('heading', { name: '電腦連線' })).toHaveCount(0);
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  expect(await sent(page, 'bridge_disconnect')).toHaveLength(1);
  expect(await sent(page, 'bridge_kept')).toHaveLength(0);
});
