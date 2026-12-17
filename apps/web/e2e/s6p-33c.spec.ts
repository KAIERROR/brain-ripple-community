import { expect, test } from '@playwright/test';
import { taskRecord } from '@brain-ripple/contracts/a2a';
import { joinNoticePaths } from '@brain-ripple/contracts/auth';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { bridgePairResult, bridgePaths, claimResponse, completeRequest, eventsRequest } from '@brain-ripple/contracts/bridge';
import { dmApiPaths, dmSendResult } from '@brain-ripple/contracts/dm';
import { driveQaBridgePaths, driveReadResult } from '@brain-ripple/contracts/drive';
import { category } from './nav.ts';
import { asBridge } from './synced-read.ts';

const erinFile = 'fixtureDriveErinNotes0001';

test('執行中讀了 Drive、等級升到機密的工作：工作卡改標「已送到你的個人 AI 帳號」，等級寫機密', async ({ browser }) => {
  const context = await browser.newContext();
  const erin = await context.newPage();
  await erin.goto('/?as=erin');
  const noticed = erin.waitForResponse(response => new URL(response.url()).pathname === joinNoticePaths.notice, { timeout: 30_000 });
  await erin.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await noticed;
  await expect(erin.getByText('Bell Tech', { exact: true })).toBeVisible();

  // Erin links her (fixture) Drive in settings, as drive.spec does; a rerun on the same server finds it linked.
  const linked = async () => (await (await erin.request.get('/api/drive')).json() as { linked?: boolean }).linked === true;
  if (!await linked()) {
    await erin.getByRole('button', { name: '設定', exact: true }).click();
    const drive = erin.getByRole('region', { name: '連結 Google Drive' });
    await drive.getByRole('button', { name: '連結 Google Drive' }).click();
    await expect(drive).toContainText('已連結（唯讀）');
  }

  const tag = crypto.randomUUID().slice(0, 6);
  const created = await erin.request.post('/api/agents', { data: agentCreate.parse({
    name: '訪談整理 ' + tag, kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: '' },
    system_prompt: '本機測試用。', capability: { summary: '本機測試' }, scope: {},
  }) });
  expect(created.status()).toBe(201);
  const agent = agentDetail.parse(await created.json());
  const paired = bridgePairResult.parse(await (await erin.request.post(bridgePaths.pair, { data: { device_name: 'e2e 等級 ' + tag } })).json());
  const bearer = { authorization: 'Bearer ' + paired.token };
  // Other tests change people's access meanwhile; the server then answers a retryable 503.
  const bridge = (path: string, data: object) => asBridge(() => erin.request.post(path, { headers: bearer, data }));
  try {
    expect((await bridge(bridgePaths.heartbeat, { accounts: [{ engine: 'claude', account: 'personal', models: [] }],
      running_task_ids: [] })).status()).toBe(200);

    // Handed off at 內部 in the Agent DM (Drive is read only for DM work).
    const sent = await erin.request.post(dmApiPaths.messages(agent.id), { data: {
      body: '整理我的客戶訪談筆記 ' + tag, advanced: { data_level: 'internal' },
    } });
    expect(sent.status(), await sent.text()).toBe(201);
    const { task } = dmSendResult.parse(await sent.json());
    expect([task.handoff.data_level, task.data_level]).toEqual(['internal', 'internal']);
    await expect.poll(async () => claimResponse.parse(await (await bridge(bridgePaths.claim, {})).json()).task?.task_id,
      { timeout: 10_000 }).toBe(task.id);
    const events = await bridge(bridgePaths.events(task.id), eventsRequest.parse({ events: [
      { type: 'engine_changed', engine: 'claude', account: 'personal', model: 'claude-sonnet-5-5' }] }));
    expect(events.status(), await events.text()).toBe(200);

    await category(erin, '首頁');
    const card = erin.locator('article[data-task="' + task.id + '"]').first();
    // Opened once: it stays open while the task changes.
    await card.locator('.work-row > summary').click();
    await expect(card.getByRole('definition').filter({ hasText: '·' })).toHaveText(/ · 內部$/);
    await expect(card.getByRole('note')).toHaveCount(0);

    // The run reads Erin's Drive file: the server raises the task to 機密 before the content goes back.
    const read = driveReadResult.parse(await (await bridge(driveQaBridgePaths.read(task.id, erinFile), {})).json());
    expect(read.status).toBe('ok');
    const now = taskRecord.parse(await (await erin.request.get('/api/tasks/' + task.id)).json());
    expect([now.handoff.data_level, now.data_level]).toEqual(['internal', 'confidential']);

    // The card follows the level the task has now, while it still runs: the raise is pushed (task.updated), no reload.
    await expect(card.getByRole('note')).toHaveText('已送到你的個人 AI 帳號');
    await expect(card.getByRole('definition').filter({ hasText: '·' })).toHaveText(/ · 機密$/);

    const done = await bridge(bridgePaths.complete(task.id), completeRequest.parse({
      status: 'succeeded', text: '整理好了。', summary: '整理訪談筆記', engine: 'claude', account: 'personal', model_used: 'claude-sonnet-5-5',
    }));
    expect(done.status()).toBe(204);
  } finally {
    await erin.request.delete(bridgePaths.pair + '/' + paired.bridge.id);
  }
  await context.close();
});
