import { expect, test } from '@playwright/test';
import type { Page, Request } from '@playwright/test';
import { channelRecord, messagePage, messageRecord } from '@brain-ripple/contracts/chat';

import { rail, signInHere } from './nav.ts';

const link = '/#/work-removal/output/tsk_example1';
const signInButton = (page: Page) => page.getByRole('button', { name: '用 Google 帳號登入' });
const title = (page: Page) => page.getByRole('heading', { name: '移除工作成果' });
const form = (page: Page) => page.getByRole('form', { name: '移除工作成果' });

test('移除連結：沒登入只看到登入頁；登出後表單馬上消失；換成不是核心圈的人只看到說明', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const sent: string[] = [];
  page.on('request', (request: Request) => {
    if (new URL(request.url()).pathname.includes('removal') && request.method() !== 'GET') sent.push(request.url());
  });

  await page.goto(link);
  await expect(signInButton(page)).toBeVisible();
  await expect(title(page)).toHaveCount(0);
  await expect(page.getByText('tsk_example1')).toHaveCount(0);

  await page.goto('/?as=alice');
  await signInHere(page);
  await page.goto(link);
  await expect(form(page)).toContainText('tsk_example1');
  await expect(form(page).getByRole('radio', { checked: true })).toHaveCount(0);
  await expect(form(page).getByRole('button', { name: '確認移除' })).toBeDisabled();

  await rail(page).getByRole('button', { name: /^帳號：/ }).click();
  await rail(page).getByRole('button', { name: '登出' }).click();
  await expect(signInButton(page)).toBeVisible();
  await expect(title(page)).toHaveCount(0);
  await page.goto(link);
  await page.reload();
  await expect(signInButton(page)).toBeVisible();
  await expect(title(page)).toHaveCount(0);

  await page.goto('/?as=bob');
  await signInHere(page);
  await page.goto(link);
  await expect(title(page)).toBeVisible();
  await expect(page.getByRole('note')).toContainText('只有核心圈能移除工作成果');
  await expect(form(page)).toHaveCount(0);
  expect(sent).toEqual([]);
  await context.close();
});

test('頻道裡的 Agent 摘要含有被移除的成果：讀作「已由核心圈移除」，人自己打的同樣幾個字不改', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto('/?as=carol');
  await signInHere(page);
  const name = '移除成果 ' + Math.random().toString(36).slice(2, 8);
  const created = await page.request.post('/api/channels', { data: { name, visibility: 'private' } });
  expect(created.status()).toBe(201);
  const channel = channelRecord.parse(await created.json()).id;
  const post = async (body: string) => {
    const response = await page.request.post('/api/channels/' + channel + '/messages', { data: { topic: '摘要', body } });
    expect(response.status()).toBe(201);
    return messageRecord.parse(await response.json()).id;
  };
  const typed = await post('為什麼寫已由管理員移除？');
  const summary = await post('做完了：已由管理員移除');
  // The fixture has no Agent summary with a removed output, so the second message is read as one.
  await page.route('**/api/channels/' + channel + '/messages*', async route => {
    if (route.request().method() !== 'GET') { await route.fallback(); return; }
    const response = await route.fetch();
    if (!response.ok()) { await route.fulfill({ response }); return; }
    const read = messagePage.parse(await response.json());
    await route.fulfill({ response, json: {
      ...read, items: read.items.map(item => item.id === summary ? { ...item, kind: 'agent_summary', origin: 'staff' } : item),
    } });
  });
  await page.goto('/#/channel/' + channel + '/' + encodeURIComponent('摘要'));
  const shown = page.locator(`[data-id="${summary}"]`);
  await expect(shown).toContainText('的幕僚', { timeout: 10_000 });
  await expect(shown).toContainText('做完了：已由核心圈移除');
  await expect(shown).not.toContainText('已由管理員移除');
  await expect(page.locator(`[data-id="${typed}"]`)).toContainText('為什麼寫已由管理員移除？');
  await context.close();
});
