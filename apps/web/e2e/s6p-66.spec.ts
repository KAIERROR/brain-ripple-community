import { expect, test } from '@playwright/test';
import type { Request, Route } from '@playwright/test';
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { channelCreate, channelRecord } from '@brain-ripple/contracts/chat';
import { dmApiPaths, dmLimits, dmSend, dmSendResult } from '@brain-ripple/contracts/dm';
import { serverEvent } from '@brain-ripple/contracts/realtime';
import { openAgent, signInHere } from './nav.ts';

test('Agent 私訊：之前的工作一件也沒載入，仍照伺服器標「機密」與「將送到你的個人 AI 帳號」', async ({ browser }) => {
  const context = await browser.newContext();
  const ivan = await context.newPage();
  await ivan.goto('/?as=ivan');
  await signInHere(ivan);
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
  // What this page got and asked, in order: each `task.updated` event (as "id status") and each read of the limits.
  const order: (string | Request)[] = [];
  ivan.on('websocket', socket => {
    socket.on('framereceived', frame => {
      let payload: unknown;
      try { payload = JSON.parse(String(frame.payload)); } catch { return; }
      const event = serverEvent.safeParse(payload);
      if (event.success && event.data.type === 'task.updated') order.push(event.data.task.id + ' ' + event.data.task.status);
    });
  });
  ivan.on('request', request => {
    if (request.method() === 'GET' && new URL(request.url()).pathname === dmApiPaths.limits(agent.id)) order.push(request);
  });
  const readAfter = (point: string) => {
    const at = order.indexOf(point);
    return at < 0 ? undefined : order.slice(at + 1).find((item): item is Request => typeof item !== 'string');
  };
  /** The first read of the limits asked after that point has its answer: one already on its way does not count. */
  const limitsReadAfter = async (point: string) => {
    await expect.poll(() => readAfter(point) !== undefined, { timeout: 15_000 }).toBe(true);
    expect((await readAfter(point)?.response())?.status()).toBe(200);
  };
  await ivan.reload();
  await openAgent(ivan, agent.name);
  const form = ivan.getByRole('form', { name: '私訊 Agent' });
  const notice = form.getByRole('note').filter({ hasText: '將送到你的個人 AI 帳號' });
  await expect(ivan.getByRole('list', { name: 'Agent 私訊' }).getByText('第 5 輪 ' + tag)).toBeVisible();
  await expect.poll(() => blocked.length).toBeGreaterThan(0);
  await expect(form).toContainText('自動判斷：資料等級最高到「機密」');
  await expect(notice).toHaveText('將送到你的個人 AI 帳號：這則機密資料會送到你自己的電腦，用你自己登入的 AI 帳號處理。');
  await form.screenshot({ path: test.info().outputPath('1-dm-history-not-loaded-confidential.png') });

  const sent = ivan.waitForResponse(response => new URL(response.url()).pathname === dmApiPaths.messages(agent.id)
    && response.request().method() === 'POST');
  await ivan.getByRole('textbox', { name: '給 Agent 的訊息' }).fill('接著問 ' + tag);
  order.push('send');
  await form.getByRole('button', { name: '送出', exact: true }).click();
  const { task } = dmSendResult.parse(await (await sent).json());
  expect(task.handoff.data_level).toBe('confidential');
  await limitsReadAfter('send');
  // The new turn's own event can cause one more read. Let the page handle that event before the turn ends.
  await expect.poll(() => order.some(item => typeof item === 'string' && item.startsWith(task.id + ' ')), { timeout: 15_000 }).toBe(true);
  await ivan.evaluate(() => new Promise(done => { requestAnimationFrame(() => { requestAnimationFrame(done); }); }));
  // When the turn ends (stopped here), limits are read again too, and the box is back to 送出, still 機密.
  expect((await ivan.request.post(agentApiPaths.cancelTask(task.id))).status()).toBe(200);
  await limitsReadAfter(task.id + ' cancelled');
  await expect(form.getByRole('button', { name: '送出', exact: true })).toBeVisible();
  await expect(notice).toBeVisible();
  // 「＋ 新對話」 carries nothing before it: 內部 again, no notice.
  await form.getByRole('button', { name: '加入內容' }).click();
  await form.getByRole('button', { name: '＋ 新對話' }).click();
  await expect(form).toContainText('自動判斷：資料等級最高到「內部」');
  await expect(notice).toHaveCount(0);
  await context.close();
});
