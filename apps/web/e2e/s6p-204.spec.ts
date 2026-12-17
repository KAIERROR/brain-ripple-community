import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { category, sidebar, signInHere } from './nav.ts';

async function createAgent(page: Page, name: string) {
  const headers = { origin: new URL(page.url()).origin };
  const data = {
    kind: 'personal', name, system_prompt: '假資料', runtime: 'bridge', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '假資料', skills: [], examples: [] },
  };
  for (let waited = 0; ; waited += 2000) {
    const response = await page.request.post('/api/agents', { headers, data });
    if (response.status() !== 429 || waited > 70_000) {
      expect(response.ok(), 'POST /api/agents ' + String(response.status())).toBe(true);
      return (await response.json() as { id: string }).id;
    }
    if (waited === 0) test.info().setTimeout(test.info().timeout + 75_000);
    await page.waitForTimeout(2000);
  }
}

test('Agent 欄分組只用鍵盤：新增、改名、移入、移出、刪除；置頂放到幕僚旁邊', async ({ page }) => {
  await page.goto('/?as=erin');
  await signInHere(page);
  const tag = crypto.randomUUID().slice(0, 6);
  const kitName = 'Kit ' + tag;
  // A person's first read of the folders sorts the Agents they have by then, so do that read before adding one.
  expect((await page.request.get('/api/agent-folders')).ok()).toBe(true);
  await createAgent(page, kitName);
  await page.reload();
  await category(page, 'Agent');

  const column = sidebar(page);
  const kit = column.getByRole('button', { name: kitName, exact: true });
  const section = (kind: string) => column.locator(`section[data-section="${kind}"]`);
  const kitMenu = column.locator('li', { has: page.getByRole('button', { name: kitName, exact: true }) }).getByRole('button', { name: '其他動作' });
  await expect(section('pinned').getByRole('button', { name: /^我的幕僚/ })).toBeVisible();
  await expect(section('ungrouped').getByRole('button', { name: kitName, exact: true })).toBeVisible();
  // No tags, dots or use level in the list any more.
  await expect(column.locator('.agent-tag, .agent-dot, .use-level')).toHaveCount(0);
  await page.setViewportSize({ width: 1440, height: 900 });
  const box = async (target: Locator) => {
    const found = await target.boundingBox();
    if (!found) throw new Error('not on the page');
    return found;
  };
  const columnBox = await box(page.locator('.second-column'));
  const card = await box(section('pinned').getByRole('button', { name: /^我的幕僚/ }));
  expect(columnBox.width).toBe(320);
  expect(card.width).toBe(184);
  expect(Math.abs(card.x + card.width / 2 - (columnBox.x + columnBox.width / 2))).toBeLessThan(9); // half a scrollbar
  expect((await box(section('pinned').locator('.pinned-staff .agent-avatar'))).width).toBe(96);
  const picture = await box(kit.locator('.agent-avatar'));
  expect(picture.width).toBe(54);
  expect((await box(kit)).height).toBe(70);
  expect(Math.abs(picture.x - (await box(section('ungrouped').getByRole('heading', { level: 2 }))).x)).toBeLessThan(1);
  await page.screenshot({ path: test.info().outputPath('s6p-204-list.png') });

  // Create: Enter on 「＋」, Tab to 新增分組, Enter, type, Enter. Focus comes back to 「＋」.
  const plus = column.getByRole('button', { name: '建立或新增分組' });
  const newFolder = column.getByRole('button', { name: '新增分組', exact: true });
  await plus.focus();
  await page.keyboard.press('Enter');
  await expect(newFolder).toBeVisible();
  while (!await newFolder.evaluate(element => element === document.activeElement)) await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(column.getByRole('textbox', { name: '分組名稱' })).toBeFocused();
  await page.keyboard.type('客戶 ' + tag);
  await page.keyboard.press('Enter');
  const first = column.getByRole('button', { name: '客戶 ' + tag, exact: true });
  await expect(first).toBeVisible();
  await expect(plus).toBeFocused();

  const heading = await box(first);
  const folderButton = await box(column.getByRole('button', { name: `「客戶 ${tag}」分組選項` }));
  expect(Math.abs(heading.y + heading.height / 2 - (folderButton.y + folderButton.height / 2))).toBeLessThan(1);

  // Rename from the group's folder button: Enter opens it, Tab reaches 改名.
  await column.getByRole('button', { name: `「客戶 ${tag}」分組選項` }).focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await expect(column.getByRole('button', { name: '改名' })).toBeFocused();
  await page.keyboard.press('Enter');
  const field = column.getByRole('textbox', { name: '分組名稱' });
  await expect(field).toHaveValue('客戶 ' + tag);
  await field.press('ControlOrMeta+a');
  await page.keyboard.type('研究 ' + tag);
  await page.keyboard.press('Enter');
  const renamed = column.getByRole('button', { name: '研究 ' + tag, exact: true });
  await expect(renamed).toBeFocused();
  await expect(first).toHaveCount(0);

  // Move in: the row's ⋯, Tab to 移到「研究 …」. The row keeps the focus in its new group.
  const group = column.locator('section', { has: page.getByRole('button', { name: '研究 ' + tag, exact: true }) });
  await kitMenu.focus();
  await page.keyboard.press('Enter');
  const moveIn = column.getByRole('button', { name: `移到「研究 ${tag}」` });
  await expect(moveIn).toBeVisible();
  while (!await moveIn.evaluate(element => element === document.activeElement)) await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(group.getByRole('button', { name: kitName, exact: true })).toBeVisible();
  await expect(section('ungrouped').getByRole('button', { name: kitName, exact: true })).toHaveCount(0);
  await expect(kit).toBeFocused();
  await page.screenshot({ path: test.info().outputPath('s6p-204-moved-in.png') });

  // It stays there after a reload (the server keeps it).
  await page.reload();
  await category(page, 'Agent');
  await expect(group.getByRole('button', { name: kitName, exact: true })).toBeVisible();

  // Move out.
  await kitMenu.focus();
  await page.keyboard.press('Enter');
  const moveOut = column.getByRole('button', { name: `移出「研究 ${tag}」` });
  while (!await moveOut.evaluate(element => element === document.activeElement)) await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(section('ungrouped').getByRole('button', { name: kitName, exact: true })).toBeVisible();
  await expect(kit).toBeFocused();

  // Pin: it sits next to 我的幕僚; Escape closes a menu without doing anything.
  await kitMenu.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');
  await expect(kitMenu).toBeFocused();
  await expect(kitMenu).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await expect(column.getByRole('button', { name: '置頂', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(section('pinned').getByRole('button', { name: kitName, exact: true })).toBeVisible();
  await expect(kit).toBeFocused();
  await kitMenu.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await expect(column.getByRole('button', { name: '取消置頂' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(section('ungrouped').getByRole('button', { name: kitName, exact: true })).toBeVisible();

  // Archive and take it back: 封存 is at the bottom and shows only while something is in it.
  const choose = async (name: string) => {
    await kitMenu.focus();
    await page.keyboard.press('Enter');
    const item = column.getByRole('button', { name, exact: true });
    await expect(item).toBeVisible();
    while (!await item.evaluate(element => element === document.activeElement)) await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
  };
  await choose('封存');
  await expect(section('archived').getByRole('button', { name: kitName, exact: true })).toBeVisible();
  await expect(kit).toBeFocused();
  await choose('取消封存');
  await expect(section('ungrouped').getByRole('button', { name: kitName, exact: true })).toBeVisible();
  await expect(section('archived').getByRole('button', { name: kitName, exact: true })).toHaveCount(0);

  // Into a folded group: the row is out of sight, so its group's heading takes the focus; Enter opens it.
  await renamed.focus();
  await page.keyboard.press('Enter');
  await expect(renamed).toHaveAttribute('aria-expanded', 'false');
  await choose(`移到「研究 ${tag}」`);
  await expect(renamed).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(group.getByRole('button', { name: kitName, exact: true })).toBeVisible();

  // Delete: one more press says the Agents go back to 未分組. Focus goes to 「＋」.
  await column.getByRole('button', { name: `「研究 ${tag}」分組選項` }).focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(column.getByRole('button', { name: '刪除分組' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(column.getByText(`刪除「研究 ${tag}」？裡面的 Agent 會回到未分組。`)).toBeVisible();
  await expect(column.getByRole('button', { name: '刪除分組' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(renamed).toHaveCount(0);
  await expect(plus).toBeFocused();
  await expect(section('ungrouped').getByRole('button', { name: kitName, exact: true })).toBeVisible();

  // Its conversation calls it 我的幕僚 too: the heading and the hint in the box (the server's own name never shows).
  await section('pinned').getByRole('button', { name: /^我的幕僚/ }).click();
  await expect(page.getByRole('heading', { name: '我的幕僚', exact: true, level: 1 })).toBeVisible();
  await expect(page.locator('[data-placeholder="跟我的幕僚說要做什麼…"]')).toBeVisible();
  await expect(page.locator('body')).not.toContainText('幕僚 Agent');

  // Narrow window: the column opens over the page and the rows still fit.
  await page.setViewportSize({ width: 390, height: 780 });
  await category(page, 'Agent');
  await expect(kit).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('s6p-204-width-390.png') });
});
