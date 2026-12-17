import { expect, test } from '@playwright/test';
import type { Route } from '@playwright/test';
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { channelCreate, channelRecord } from '@brain-ripple/contracts/chat';
import { dmApiPaths, dmLimits, dmSend, dmSendResult } from '@brain-ripple/contracts/dm';
import { category } from './nav.ts';

test('Agent 私訊：之前的工作一件也沒載入，仍照伺服器標「機密」與「將送到你的個人 AI 帳號」', async ({ browser }) => {
  const context = await browser.newContext();
  const ivan = await context.newPage();
  await ivan.goto('/?as=ivan');
  await ivan.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(ivan.getByText('Bell Tech', { exact: true })).toBeVisible();
  const tag = crypto.randomUUID().slice(0, 6);
  const room = await ivan.request.post('/api/channels', { data: channelCreate.parse({ name: '舊背景 ' + tag, visibility: 'private', data_level: 'confidential', member_ids: [] }) });
  expect(room.status()).toBe(201);
  const channel = channelRecord.parse(await room.json());
  const created = await ivan.request.post('/api/agents', { data: agentCreate.parse({
    name: '長對話 ' + tag, kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: '' },
    system_prompt: '本機測試用。', capability: { summary: '本機測試' }, scope: { channel_ids: [channel.id] },
  }) });
  expect(created.status()).toBe(201);
  const agent = agentDetail.parse(await created.json());

  // 5 turns, the first one 機密 (a background channel). Each is stopped right away; a stopped turn still counts.
  const say = async (body: string, extra: object = {}) => {
    const sent = await ivan.request.post(dmApiPaths.messages(agent.id), { data: dmSend.parse({ body, ...extra }) });
    expect(sent.status(), await sent.text()).toBe(201);
    const { task } = dmSendResult.parse(await sent.json());
    expect((await ivan.request.post(agentApiPaths.cancelTask(task.id))).status()).toBe(200);
    return task;
  };
  const first = await say('依背景頻道整理 ' + tag, {
    conversation: 'new', advanced: { context: { message_ids: [], source_ids: [], channel_id: channel.id } },
  });
  expect(first.handoff.data_level).toBe('confidential');
  for (let index = 2; index <= 5; index += 1) await say('第 ' + String(index) + ' 輪 ' + tag);
  const limits = dmLimits.parse(await (await ivan.request.get(dmApiPaths.limits(agent.id))).json());
  expect([limits.data_level, limits.history_data_level]).toEqual(['internal', 'confidential']);

  // This screen reads no task (as if none were loaded yet): one task is not found, a task list is empty. Only the
  // server's count knows the conversation is 機密.
  const blocked: string[] = [];
  await ivan.route(url => /^\/api\/tasks(\/[^/]+)?$/.test(url.pathname), (route: Route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const { pathname } = new URL(route.request().url());
    blocked.push(pathname);
    return pathname === agentApiPaths.tasks ? route.fulfill({ json: { items: [] } })
      : route.fulfill({ status: 404, json: { error: { code: 'NOT_FOUND', message: 'not found', retryable: false } } });
  });
  await ivan.reload();
  await category(ivan, '訊息');
  await ivan.getByRole('navigation', { name: '工作區' }).getByRole('button', { name: agent.name + '（Agent）' }).click();
  const form = ivan.getByRole('form', { name: '私訊 Agent' });
  const notice = form.getByRole('note').filter({ hasText: '將送到你的個人 AI 帳號' });
  await expect(ivan.getByText('第 5 輪 ' + tag)).toBeVisible();
  await expect.poll(() => blocked.length).toBeGreaterThan(0);
  await expect(form).toContainText('自動判斷：資料等級最高到「機密」');
  await expect(notice).toHaveText('將送到你的個人 AI 帳號：這則機密資料會由你電腦上的 Brain Bridge，用你自己登入的 AI 帳號處理。');
  await form.screenshot({ path: test.info().outputPath('1-dm-history-not-loaded-confidential.png') });

  const isLimits = (response: { url(): string; request(): { method(): string } }) =>
    new URL(response.url()).pathname === dmApiPaths.limits(agent.id) && response.request().method() === 'GET';
  const sent = ivan.waitForResponse(response => new URL(response.url()).pathname === dmApiPaths.messages(agent.id)
    && response.request().method() === 'POST');
  await ivan.getByRole('textbox', { name: '給 Agent 的訊息' }).fill('接著問 ' + tag);
  const reread = ivan.waitForResponse(isLimits, { timeout: 15_000 });
  await form.getByRole('button', { name: '送出', exact: true }).click();
  const { task } = dmSendResult.parse(await (await sent).json());
  expect(task.handoff.data_level).toBe('confidential');
  await reread;
  // When the turn ends (stopped here), limits are read again too, and the box is back to 送出, still 機密.
  const ended = ivan.waitForResponse(isLimits, { timeout: 15_000 });
  expect((await ivan.request.post(agentApiPaths.cancelTask(task.id))).status()).toBe(200);
  await ended;
  await expect(form.getByRole('button', { name: '送出', exact: true })).toBeVisible();
  await expect(notice).toBeVisible();
  // 「＋ 新對話」 carries nothing before it: 內部 again, no notice.
  await form.getByRole('button', { name: '加入內容' }).click();
  await form.getByRole('button', { name: '＋ 新對話' }).click();
  await expect(form).toContainText('自動判斷：資料等級最高到「內部」');
  await expect(notice).toHaveCount(0);
  await context.close();
});
