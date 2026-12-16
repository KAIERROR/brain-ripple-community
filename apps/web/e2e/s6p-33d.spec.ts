import { expect, test } from '@playwright/test';
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { channelCreate, channelRecord } from '@brain-ripple/contracts/chat';
import { dmApiPaths, dmSend, dmSendResult } from '@brain-ripple/contracts/dm';
import { category } from './nav.ts';

test('Agent 私訊選了背景頻道：送出前標「將送到你的個人 AI 帳號」，伺服器收下、工作是機密', async ({ browser }) => {
  const context = await browser.newContext();
  const frank = await context.newPage();
  await frank.goto('/?as=frank');
  await frank.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(frank.getByText('Bell Tech', { exact: true })).toBeVisible();
  const tag = crypto.randomUUID().slice(0, 6);
  const room = await frank.request.post('/api/channels', { data: channelCreate.parse({ name: '私訊背景 ' + tag, visibility: 'private', data_level: 'confidential', member_ids: [] }) });
  expect(room.status()).toBe(201);
  const channel = channelRecord.parse(await room.json());
  const created = await frank.request.post('/api/agents', { data: agentCreate.parse({
    name: '私訊整理 ' + tag, kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: '' },
    system_prompt: '本機測試用。', capability: { summary: '本機測試' }, scope: { channel_ids: [channel.id] },
  }) });
  expect(created.status()).toBe(201);
  const agent = agentDetail.parse(await created.json());
  await frank.reload();

  await category(frank, '對話');
  await frank.getByRole('navigation', { name: '工作區' }).getByRole('button', { name: agent.name + '（Agent）' }).click();
  const form = frank.getByRole('form', { name: '私訊 Agent' });
  const notice = form.getByRole('note').filter({ hasText: '將送到你的個人 AI 帳號' });
  // The server's limits for Frank and this Agent (dmApiPaths.limits): 內部 by default, no notice.
  await expect(form).toContainText('自動判斷：資料等級最高到「內部」');
  await expect(notice).toHaveCount(0);

  await form.getByRole('button', { name: '加入內容' }).click();
  await form.getByLabel('背景頻道').selectOption({ label: '# ' + channel.name });
  await expect(form).toContainText('自動判斷：資料等級最高到「機密」');
  await expect(notice).toHaveText('將送到你的個人 AI 帳號：這則機密資料會由你電腦上的 Brain Bridge，用你自己登入的 AI 帳號處理。');
  await form.screenshot({ path: test.info().outputPath('1-dm-background-channel-notice.png') });

  await frank.getByRole('textbox', { name: '給 Agent 的訊息' }).fill('依背景頻道整理 ' + tag);
  const sent = frank.waitForResponse(response => new URL(response.url()).pathname === dmApiPaths.messages(agent.id)
    && response.request().method() === 'POST');
  await form.getByRole('button', { name: '送出', exact: true }).click();
  const answer = await sent;
  expect(answer.status(), await answer.text()).toBe(201);
  const { task } = dmSendResult.parse(await answer.json());
  expect([task.handoff.data_level, task.handoff.context.channel_id]).toEqual(['confidential', channel.id]);
  // 「進階」 applied to that one message, but the next one carries it (the server counts the earlier turns): still 機密.
  await expect(form.getByLabel('背景頻道')).toHaveValue('');
  await expect(form).toContainText('自動判斷：資料等級最高到「機密」');
  await expect(notice).toBeVisible();
  // No Bridge claims Frank's task, so it waits and the box only queues: stop it (a stopped turn still counts, as its
  // question went out), then send the next one.
  expect((await frank.request.post(agentApiPaths.cancelTask(task.id))).status()).toBe(200);
  await expect(form.getByRole('button', { name: '送出', exact: true })).toBeVisible();
  await expect(notice).toBeVisible();
  const next = frank.waitForResponse(response => new URL(response.url()).pathname === dmApiPaths.messages(agent.id)
    && response.request().method() === 'POST');
  await frank.getByRole('textbox', { name: '給 Agent 的訊息' }).fill('接著問 ' + tag);
  await form.getByRole('button', { name: '送出', exact: true }).click();
  const carried = dmSendResult.parse(await (await next).json()).task;
  expect(carried.handoff.data_level).toBe('confidential');
  // 「＋ 新對話」: the next message carries nothing before it, so it is 內部 again and says nothing.
  await form.getByRole('button', { name: '加入內容' }).click();
  await form.getByRole('button', { name: '＋ 新對話' }).click();
  await expect(form).toContainText('自動判斷：資料等級最高到「內部」');
  await expect(notice).toHaveCount(0);

  // A channel Frank is not in (Grace's private one): the server drops it, and the level stays 內部.
  const other = await browser.newContext();
  const grace = await other.newPage();
  await grace.goto('/?as=grace');
  await grace.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(grace.getByText('Bell Tech', { exact: true })).toBeVisible();
  const closed = await grace.request.post('/api/channels', { data: channelCreate.parse({ name: '別人的頻道 ' + tag, visibility: 'private', member_ids: [] }) });
  expect(closed.status()).toBe(201);
  const hidden = channelRecord.parse(await closed.json());
  await other.close();
  const outside = await frank.request.post(dmApiPaths.messages(agent.id), { data: dmSend.parse({
    body: '用別人的頻道 ' + tag, conversation: 'new', advanced: { context: { message_ids: [], source_ids: [], channel_id: hidden.id } },
  }) });
  expect(outside.status(), await outside.text()).toBe(201);
  const { task: dropped } = dmSendResult.parse(await outside.json());
  expect([dropped.handoff.data_level, dropped.handoff.context.channel_id]).toEqual(['internal', undefined]);
  await context.close();
});
