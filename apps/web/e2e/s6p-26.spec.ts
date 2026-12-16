import { expect, test } from '@playwright/test';
import { agentApiPaths, staffMessagePage, staffRequestResult } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { bridgePairResult, bridgePaths, claimResponse, completeRequest, eventsRequest } from '@brain-ripple/contracts/bridge';
import type { Browser, BrowserContext } from '@playwright/test';
import { category } from './nav.ts';
import { asBridge } from './synced-read.ts';

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

async function signIn(browser: Browser, who: string) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`/?as=${who}`);
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
  return page;
}

test('建立 Agent 時設定推理強度和備用模型，Agent 頁「模型設定」看得到，也能修改', async ({ browser }) => {
  const bob = await signIn(browser, 'bob');
  await bob.goto('/#/new-agent/personal');
  const form = bob.getByRole('form', { name: '建立我的 Agent' });
  const name = '備用測試 ' + crypto.randomUUID().slice(0, 6);
  await form.getByLabel('名稱').fill(name);
  await form.getByLabel('職責與規則').fill('你是測試用的 Agent。');
  await form.getByLabel('能力卡：一句話說明').fill('測試備用模型');
  await form.getByLabel('模型', { exact: true }).fill('claude-opus-5-5');
  await form.getByLabel('推理強度').selectOption({ label: '高' });

  // The form refuses what the server refuses: a fallback equal to the main model.
  await form.getByRole('button', { name: '加入備用模型' }).click();
  await form.getByLabel('第 1 個備用：引擎').selectOption({ label: 'Claude' });
  await form.getByLabel('第 1 個備用：模型').fill('claude-opus-5-5');
  await expect(form.getByRole('alert')).toBeVisible();
  await expect(form.getByRole('button', { name: '建立', exact: true })).toBeDisabled();
  await form.getByLabel('第 1 個備用：模型').fill('claude-sonnet-5-5');
  await form.getByRole('button', { name: '加入備用模型' }).click();
  await form.getByLabel('第 2 個備用：引擎').selectOption({ label: 'Codex' });
  await expect(form.getByRole('alert')).toHaveCount(0);
  await form.getByRole('button', { name: '建立', exact: true }).click();

  // The Agent page shows what the server stored.
  const settings = bob.getByRole('region', { name: '模型設定' });
  await expect(settings).toContainText('Claude · claude-opus-5-5');
  await expect(settings).toContainText('推理強度高');
  await expect(settings).toContainText('Claude · claude-sonnet-5-5，然後 Codex（帳號預設）');
  const agentId = new URL(bob.url()).hash.split('/').at(-1) ?? '';
  const stored = agentDetail.parse(await (await bob.request.get('/api/agents/' + agentId)).json());
  expect([stored.reasoning_effort, stored.fallback_models]).toEqual(['high',
    [{ engine: 'claude', model: 'claude-sonnet-5-5' }, { engine: 'codex', model: '' }]]);

  // Change it: back to the engine default, one fallback; after a reload the page still says so.
  await settings.getByRole('button', { name: '修改模型設定' }).click();
  const edit = bob.getByRole('form', { name: '模型設定' });
  await edit.getByLabel('推理強度').selectOption({ label: '引擎預設' });
  await edit.getByRole('button', { name: '移除第 2 個備用' }).click();
  await edit.getByRole('button', { name: '儲存' }).click();
  // The open form already reads 「推理強度引擎預設」 (the select's first option): wait for it to close, i.e. the save to finish.
  await expect(edit).toHaveCount(0);
  await expect(settings).toContainText('推理強度引擎預設');
  await bob.reload();
  await expect(settings).toContainText('推理強度引擎預設');
  await expect(settings).toContainText('備用模型Claude · claude-sonnet-5-5');
  await expect(settings).not.toContainText('Codex');
});

test('Bridge 換到備用模型時，幕僚對話說「主模型額度用完，已改用 X。」；換回主模型不再說', async ({ browser }) => {
  // Dave: no other spec gives Dave's Bridge work, so the Bridge below claims only this test's task (a claim takes
  // any task of its owner's).
  const dave = await signIn(browser, 'dave');
  const tag = crypto.randomUUID().slice(0, 6);
  const created = await dave.request.post('/api/agents', { data: agentCreate.parse({
    name: '備用提示 ' + tag, kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: 'claude-opus-5-5' },
    fallback_models: [{ engine: 'claude', model: 'claude-sonnet-5-5' }, { engine: 'codex', model: '' }],
    system_prompt: '本機測試用。', capability: { summary: '本機測試' }, scope: {},
  }) });
  expect(created.status()).toBe(201);
  const agent = agentDetail.parse(await created.json());
  const paired = bridgePairResult.parse(await (await dave.request.post(bridgePaths.pair, { data: { device_name: 'e2e 備用模型 ' + tag } })).json());
  const bearer = { authorization: 'Bearer ' + paired.token };
  // Other tests' invitations and removals leave the workspace mid-sync; the server then answers a retryable 503.
  const bridge = (path: string, data: object) => asBridge(() => dave.request.post(path, { headers: bearer, data }));
  try {
    expect((await bridge(bridgePaths.heartbeat, { accounts: [{ engine: 'claude', account: 'personal', models: [] }, { engine: 'codex', account: 'personal', models: [] }],
      running_task_ids: [] })).status()).toBe(200);

    await category(dave, 'Agent');
    await dave.getByRole('button', { name: /^我的幕僚/ }).click();
    await dave.getByRole('textbox', { name: '給幕僚的訊息' }).fill(`@[${agent.name}](${agent.id}) 整理這週的進度 ${tag}`);
    const asked = dave.waitForResponse(response => new URL(response.url()).pathname === agentApiPaths.staffRequests
      && response.request().method() === 'POST');
    await dave.getByRole('button', { name: '送出', exact: true }).click();
    const [task] = staffRequestResult.parse(await (await asked).json()).tasks;
    if (!task) throw new Error('預期幕僚把工作交給 ' + agent.name);
    await expect.poll(async () => claimResponse.parse(await (await bridge(bridgePaths.claim, {})).json()).task?.task_id,
      { timeout: 10_000 }).toBe(task.id);

    const send = async (events: unknown[]) => {
      const answer = await bridge(bridgePaths.events(task.id), eventsRequest.parse({ events }));
      expect(answer.status(), await answer.text()).toBe(200);
    };
    const main = { engine: 'claude', model: 'claude-opus-5-5' } as const;
    await send([{ type: 'engine_changed', engine: 'claude', account: 'personal', model: main.model }]);
    await send([{ type: 'engine_changed', engine: 'claude', account: 'personal', model: 'claude-sonnet-5-5',
      fallback: { reason: 'quota', from: main, recent: false } }]);
    const chat = dave.getByRole('list', { name: '幕僚對話' });
    // This task's notices (the staff chat keeps earlier runs' too), as the server stored them and on screen.
    const notices = async () => staffMessagePage.parse(await (await dave.request.get(agentApiPaths.staffMessages + '?limit=100')).json())
      .items.filter(message => message.task_id === task.id && message.body.includes('已改用'));
    const shown = async (body: string) => {
      const notice = (await notices()).find(message => message.body === body);
      if (!notice) throw new Error('伺服器沒有這則提示：' + body + '；有的是 ' + JSON.stringify((await notices()).map(message => message.body)));
      await expect(chat.locator('li[data-id="' + notice.id + '"]')).toContainText(body, { timeout: 15_000 });
    };
    await shown('主模型額度用完，已改用 claude-sonnet-5-5。');
    // The second fallback, on the other engine with its account default: the engine's name and its own reason.
    await send([{ type: 'engine_changed', engine: 'codex', account: 'personal', model: '',
      fallback: { reason: 'rate_limit', from: main, recent: true } }]);
    await shown('主模型暫時限流，已改用 Codex。');

    // Back on the main model (Codex → Claude, an engine switch): no 「已改用 Claude。」. The run ends; reloaded, the
    // chat holds the two notices and nothing more about models.
    await send([{ type: 'engine_changed', engine: 'claude', account: 'personal', model: main.model }]);
    const done = await bridge(bridgePaths.complete(task.id), completeRequest.parse({
      status: 'succeeded', text: '本週進度整理好了。', summary: '整理本週進度', engine: 'claude', account: 'personal', model_used: main.model,
    }));
    expect(done.status()).toBe(204);
    await dave.reload();
    await expect(chat.locator('[data-task="' + task.id + '"]').first()).toHaveClass(/status-succeeded/, { timeout: 15_000 });
    expect((await notices()).map(message => message.body)).toEqual(['主模型額度用完，已改用 claude-sonnet-5-5。', '主模型暫時限流，已改用 Codex。']);
    for (const body of ['主模型額度用完，已改用 claude-sonnet-5-5。', '主模型暫時限流，已改用 Codex。']) await shown(body);
  } finally {
    await dave.request.delete(bridgePaths.pair + '/' + paired.bridge.id);
  }
});
