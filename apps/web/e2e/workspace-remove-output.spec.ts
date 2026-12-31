import { expect, test } from '@playwright/test';
import type { Page, Request } from '@playwright/test';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import { meView } from '@brain-ripple/contracts/auth';
import { channelCreate, channelRecord, messagePage, messageRecord } from '@brain-ripple/contracts/chat';
import { attachmentRecord, dmApiPaths, dmSend } from '@brain-ripple/contracts/dm';
import { defaultTierLabels } from '@brain-ripple/contracts/members';
import type { Message } from '@brain-ripple/contracts/chat';

import { changeLiveMessages } from './live-messages.ts';
import { rail, signInHere } from './nav.ts';
import { picture } from './picture.ts';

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
  await expect(page.getByRole('note')).toContainText(`只有${defaultTierLabels.core}能移除工作成果`);
  await expect(form(page)).toHaveCount(0);
  expect(sent).toEqual([]);
  await context.close();
});

test('頻道裡的 Agent 摘要含有被移除的成果：讀作「已由管理員移除」，人自己打的同樣幾個字不改', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  // The fixture has no Agent summary with a removed output, so the second message is read as one, also when it comes live.
  let summary = '';
  const asSummary = (message: Message): Message => message.id === summary ? { ...message, kind: 'agent_summary', origin: 'staff' } : message;
  await changeLiveMessages(page, asSummary);
  await page.goto('/?as=bob');
  await signInHere(page);
  const name = '移除成果 ' + Math.random().toString(36).slice(2, 8);
  const created = await postWaiting(page, '/api/channels', { name, visibility: 'private' });
  expect(created.status()).toBe(201);
  const channel = channelRecord.parse(await created.json()).id;
  const post = async (body: string) => {
    const response = await page.request.post('/api/channels/' + channel + '/messages', { data: { topic: '摘要', body } });
    expect(response.status()).toBe(201);
    return messageRecord.parse(await response.json()).id;
  };
  const typed = await post('為什麼寫已由管理員移除？');
  summary = await post('做完了：已由管理員移除');
  await page.route('**/api/channels/' + channel + '/messages*', async route => {
    if (route.request().method() !== 'GET') { await route.fallback(); return; }
    const response = await route.fetch();
    if (!response.ok()) { await route.fulfill({ response }); return; }
    const read = messagePage.parse(await response.json());
    await route.fulfill({ response, json: { ...read, items: read.items.map(asSummary) } });
  });
  await page.goto('/#/channel/' + channel + '/' + encodeURIComponent('摘要'));
  const shown = page.locator(`[data-id="${summary}"]`);
  await expect(shown).toContainText('的幕僚', { timeout: 10_000 });
  await expect(shown).toContainText('做完了：已由管理員移除');
  await expect(page.locator(`[data-id="${typed}"]`)).toContainText('為什麼寫已由管理員移除？');
  await page.unrouteAll({ behavior: 'wait' });
  await context.close();
});

/** POSTs, waiting out the per-person limits (429); the wait is added to the test's limit. */
async function postWaiting(page: Page, path: string, data: unknown) {
  for (let waited = 0; ; waited += 2000) {
    const response = await page.request.post(path, { data });
    if (response.status() !== 429 || waited >= 70_000) return response;
    if (waited === 0) test.info().setTimeout(test.info().timeout + 75_000);
    await page.waitForTimeout(2000);
  }
}

test('已無法使用的 Agent：舊私訊的附檔也能複製移除連結；核心圈移除後，開著的頁面自己換成「已由管理員移除」', async ({ browser }) => {
  const open = async (who: string) => {
    const page = await (await browser.newContext()).newPage();
    await page.goto('/?as=' + who);
    await signInHere(page);
    return page;
  };
  const alice = await open('alice');
  const page = await open('frank');
  const frankId = meView.parse(await (await page.request.get(agentApiPaths.me)).json()).user_id;
  const label = crypto.randomUUID().slice(0, 8);
  const room = await postWaiting(alice, '/api/channels', channelCreate.parse({
    name: '移除附檔 ' + label, visibility: 'private', member_ids: [frankId] }));
  expect(room.status()).toBe(201);
  const channelId = channelRecord.parse(await room.json()).id;
  const made = await postWaiting(alice, '/api/agents', agentCreate.parse({
    name: '移除附檔-' + label, kind: 'team', runtime: 'cloud', home_channel_id: channelId, channel_scope_id: channelId,
    system_prompt: '回覆問題', model: { engine: 'claude', model: '' }, capability: { summary: '回覆問題' }, scope: {},
    position: 'inner', grants: [{ level: 'ask', subject: 'user', user_id: frankId }] }));
  expect(made.status()).toBe(201);
  const agentId = agentDetail.parse(await made.json()).id;
  const name = '名單-' + label + '.md';
  const uploaded = await page.request.post(dmApiPaths.attachments(agentId), { multipart: {
    file: { name, mimeType: 'text/markdown', buffer: Buffer.from('# 假資料') } } });
  expect(uploaded.status()).toBe(201);
  const file = attachmentRecord.parse(await uploaded.json());
  expect(file.status).toBe('ready');
  const sent = await page.request.post(dmApiPaths.messages(agentId), {
    data: dmSend.parse({ body: '整理名單 ' + label, attachment_ids: [file.id] }) });
  expect(sent.status()).toBe(201);

  /** Opens the file from the list under its message, at both widths. */
  const openFile = async (place: string) => {
    const wide = page.viewportSize() ?? { width: 1280, height: 720 };
    await page.getByRole('list', { name: '這則的附檔' }).getByRole('link', { name: '📎 ' + name }).click();
    const opened = page.getByRole('dialog', { name });
    await expect(opened.getByRole('heading', { name: '假資料', exact: true })).toBeVisible();
    for (const [width, size] of [['wide', wide], ['phone', { width: 390, height: 844 }]] as const) {
      await page.setViewportSize(size);
      await picture(page, 'file-view-' + place + '-' + width, [opened]);
    }
    await opened.getByRole('button', { name: '關閉' }).click();
    await expect(opened).toHaveCount(0);
    await page.setViewportSize(wide);
  };
  await page.goto('/#/agent-dm/' + agentId);
  await openFile('agent');

  expect((await alice.request.patch('/api/agents/' + agentId, { data: {
    excluded: [{ subject: 'user', user_id: frankId }] } })).status()).toBe(200);

  await page.goto('/#/agent-dm/' + agentId);
  await page.reload();
  const old = page.locator('.past-agent-dm');
  const files = old.getByRole('list', { name: '這則的附檔' });
  await expect(files).toContainText(name);
  await expect(files.getByRole('button', { name: '複製移除連結：' + name })).toBeVisible();
  // The file itself and its download, and no link that removes it.
  await expect(files.getByRole('link')).toHaveText(['📎 ' + name, '下載']);
  await page.screenshot({ path: test.info().outputPath('remove-work-past-agent-wide.png') });
  // The file can still be opened here.
  await openFile('past-agent');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(files.getByRole('button', { name: '複製移除連結：' + name })).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: test.info().outputPath('remove-work-past-agent-narrow.png') });

  // Nothing is reloaded or pressed on this page from here on.
  const removed = await postWaiting(alice, dmApiPaths.removeAttachment(file.id), { reason: 'personal_data' });
  expect(removed.status()).toBe(200);
  await expect(files).toContainText('已由管理員移除', { timeout: 15_000 });
  await expect(old).not.toContainText(name);
  await expect(files.getByRole('button')).toHaveCount(0);
  await expect(old).toContainText('整理名單 ' + label);
  await page.screenshot({ path: test.info().outputPath('remove-work-past-agent-done-narrow.png') });
  await alice.context().close();
  await page.context().close();
});
