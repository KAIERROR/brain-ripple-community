import { meView } from '@brain-ripple/contracts/auth';
import { channelCreate, channelRecord } from '@brain-ripple/contracts/chat';
import type { Tier } from '@brain-ripple/contracts/members';
import { promotionApiPaths } from '@brain-ripple/contracts/promotions';
import { expect, test } from '@playwright/test';
import type { Page, WebSocketRoute } from '@playwright/test';

import { signInHere } from './nav.ts';

const form = (page: Page) => page.getByRole('form', { name: '升級訊息' });
const pickAgain = '你選的資料等級現在不能選了。請重新選擇資料等級，再送出。';

test('選好的資料等級不能選了：送出是灰的，請我重選；寬、窄畫面都看得到，重選後才送得出去', async ({ page }) => {
  const id = crypto.randomUUID().slice(0, 8);
  const text = '週五一起吃麵（假資料）' + id;
  const title = '重選等級驗收（假資料）' + id;
  await page.goto('/?as=alice');
  await signInHere(page);
  const created = await page.request.post('/api/channels', { data: channelCreate.parse({
    name: '重選等級驗收 ' + id, visibility: 'public', data_level: 'public',
  }) });
  expect(created.status()).toBe(201);

  // Who I am is answered here, so Alice keeps her tier for the other tests.
  let tier: Tier = 'core';
  await page.route(url => url.pathname === '/api/me', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...meView.parse(await response.json()), tier } });
  });
  let socket: WebSocketRoute | undefined;
  await page.routeWebSocket('**/api/realtime', opened => {
    socket = opened;
    opened.connectToServer().onMessage(message => { opened.send(message); });
  });
  const sent: unknown[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === promotionApiPaths.create) sent.push(request.postDataJSON());
  });

  await page.goto('/?as=alice#/channel/' + channelRecord.parse(await created.json()).id);
  await page.reload();
  await page.getByRole('textbox', { name: '訊息' }).fill(text);
  await page.getByRole('button', { name: '送出' }).click();
  const line = page.getByRole('list', { name: '訊息' }).locator('li.message', { hasText: text });
  await line.hover();
  await line.getByRole('button', { name: /^更多：/ }).click();
  await page.getByRole('menuitem', { name: '升級成工作項／決策' }).click();
  await page.getByRole('group', { name: '選取要升級的訊息' }).getByRole('button', { name: '下一步' }).click();

  const level = form(page).getByRole('combobox', { name: '資料等級' });
  const send = form(page).getByRole('button', { name: '建立工作項' });
  const asked = form(page).getByRole('alert').filter({ hasText: pickAgain });
  await level.selectOption({ label: '極機密' });
  const name = form(page).getByRole('textbox', { name: '標題' });
  await name.fill(title);
  await expect(form(page)).toContainText('資料等級是「極機密」');
  await expect(send).toBeEnabled();
  await expect(asked).toHaveCount(0);

  // My tier changes, and the connection drops and comes back: the page reads who I am again.
  tier = 'inner';
  await expect.poll(() => socket !== undefined).toBe(true);
  await socket?.close();
  await expect(asked).toBeVisible();
  await expect(level).toHaveValue('');
  await expect(level.locator('option:checked')).toHaveText('請重新選擇');
  await expect(level.getByRole('option', { name: '極機密' })).toHaveCount(0);
  await expect(form(page)).not.toContainText('資料等級是「');
  await expect(send).toBeDisabled();
  await expect(name).toHaveValue(title);

  const wide = page.viewportSize() ?? { width: 1280, height: 720 };
  for (const [label, size] of [['wide', wide], ['phone', { width: 390, height: 780 }]] as const) {
    await page.setViewportSize(size);
    await level.evaluate(menu => { menu.scrollIntoView({ block: 'center' }); });
    for (const part of [level, asked, send]) await expect(part).toBeInViewport({ ratio: 1 });
    const [menu, buttons] = await Promise.all([level.boundingBox(), form(page).locator('.promote-send').boundingBox()]);
    if (!menu || !buttons) throw new Error('the menu or the buttons have no place on the screen');
    expect(menu.y + menu.height, 'the message and the buttons lie over the menu').toBeLessThanOrEqual(buttons.y);
    await page.screenshot({ path: test.info().outputPath('promote-pick-again-' + label + '.png') });
  }
  await name.press('Enter');
  await expect(asked).toBeVisible();
  expect(sent).toEqual([]);

  await level.selectOption({ label: '機密' });
  await expect(asked).toHaveCount(0);
  await expect(form(page)).toContainText('資料等級是「機密」');
  await expect(send).toBeEnabled();
  await page.screenshot({ path: test.info().outputPath('promote-pick-again-picked-phone.png') });
  await send.click();
  await expect(form(page)).toHaveCount(0);
  expect(sent).toEqual([expect.objectContaining({ target_kind: 'work_item', title, data_level: 'confidential' })]);
});
