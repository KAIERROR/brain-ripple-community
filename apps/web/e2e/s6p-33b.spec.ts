import { expect, test } from '@playwright/test';
import { agentApiPaths, staffRequestResult } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { channelCreate, channelRecord } from '@brain-ripple/contracts/chat';
import { category } from './nav.ts';

test('幕僚自動判為內部時：送出前和工作卡都不標「將送到你的個人 AI 帳號」', async ({ browser }) => {
  const context = await browser.newContext();
  const alice = await context.newPage();
  await alice.goto('/?as=alice');
  await alice.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(alice.getByText('Bell Tech', { exact: true })).toBeVisible();
  const created = await alice.request.post('/api/agents', { data: agentCreate.parse({
    name: '內部整理 ' + crypto.randomUUID().slice(0, 6), kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: '' },
    system_prompt: '本機測試用。', capability: { summary: '本機測試' }, scope: {},
  }) });
  expect(created.status()).toBe(201);
  const agent = agentDetail.parse(await created.json());

  await category(alice, 'Agent');
  await alice.getByRole('button', { name: /^我的幕僚/ }).click();
  const form = alice.getByRole('form', { name: '對幕僚說' });
  const notice = form.getByRole('note').filter({ hasText: '將送到你的個人 AI 帳號' });
  await expect(form).toContainText('自動判斷：資料等級最高到「內部」');
  await expect(notice).toHaveCount(0);

  await alice.getByRole('textbox', { name: '給幕僚的訊息' }).fill(`@[${agent.name}](${agent.id}) 整理內部清單`);
  const asked = alice.waitForResponse(response => new URL(response.url()).pathname === agentApiPaths.staffRequests
    && response.request().method() === 'POST');
  await alice.getByRole('button', { name: '送出', exact: true }).click();
  const answer = await asked;
  // A 503 AuthzUnavailable (tenant sync pending) used to surface here as a parse error; say the status first.
  expect(answer.status()).toBe(201);
  const [task] = staffRequestResult.parse(await answer.json()).tasks;
  if (!task) throw new Error('預期幕僚把工作交給 ' + agent.name);
  expect(task.handoff.data_level).toBe('internal');
  const card = alice.locator('[data-task="' + task.id + '"]').first();
  await card.locator('.work-row > summary').click();
  await expect(card.getByText('實際模型')).toBeVisible();
  await expect(card.getByRole('note').filter({ hasText: '將送到你的個人 AI 帳號' })).toHaveCount(0);
  await context.close();
});

test('機密背景頻道高於進階選的公開：送出前和工作卡都標「將送到你的個人 AI 帳號」，工作是機密', async ({ browser }) => {
  const context = await browser.newContext();
  const bob = await context.newPage();
  await bob.goto('/?as=bob');
  await bob.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(bob.getByText('Bell Tech', { exact: true })).toBeVisible();
  const tag = crypto.randomUUID().slice(0, 6);
  const room = await bob.request.post('/api/channels', { data: channelCreate.parse({ name: '背景 ' + tag, visibility: 'private', data_level: 'confidential', member_ids: [] }) });
  expect(room.status()).toBe(201);
  const channel = channelRecord.parse(await room.json());
  const created = await bob.request.post('/api/agents', { data: agentCreate.parse({
    name: '背景整理 ' + tag, kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: '' },
    system_prompt: '本機測試用。', capability: { summary: '本機測試' }, scope: { channel_ids: [channel.id] },
  }) });
  expect(created.status()).toBe(201);
  const agent = agentDetail.parse(await created.json());
  await bob.reload();

  await category(bob, 'Agent');
  await bob.getByRole('button', { name: /^我的幕僚/ }).click();
  const form = bob.getByRole('form', { name: '對幕僚說' });
  const notice = form.getByRole('note').filter({ hasText: '將送到你的個人 AI 帳號' });
  await form.getByRole('button', { name: '自動判斷權限' }).click();
  await form.getByLabel('資料等級').selectOption({ label: '公開' });
  await expect(notice).toHaveCount(0);
  await form.getByRole('button', { name: '加入內容' }).click();
  await form.getByLabel('背景頻道').selectOption({ label: '# ' + channel.name });
  await expect(notice).toHaveText('交給在 Brain Bridge 上執行的 Agent 時，將送到你的個人 AI 帳號：這則機密資料會由你電腦上的 Brain Bridge，用你自己登入的 AI 帳號處理。');
  await expect(notice).toBeVisible();

  await bob.getByRole('textbox', { name: '給幕僚的訊息' }).fill(`@[${agent.name}](${agent.id}) 依背景頻道整理`);
  const asked = bob.waitForResponse(response => new URL(response.url()).pathname === agentApiPaths.staffRequests
    && response.request().method() === 'POST');
  await bob.getByRole('button', { name: '送出', exact: true }).click();
  const answer = await asked;
  // A 503 AuthzUnavailable (tenant sync pending) used to surface here as a parse error; say the status first.
  expect(answer.status()).toBe(201);
  const [task] = staffRequestResult.parse(await answer.json()).tasks;
  if (!task) throw new Error('預期幕僚把工作交給 ' + agent.name);
  expect(task.handoff.data_level).toBe('confidential');
  const card = bob.locator('[data-task="' + task.id + '"]').first();
  await card.locator('.work-row > summary').click();
  await expect(card.getByRole('note')).toHaveText('將送到你的個人 AI 帳號');
  await context.close();
});
