import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import { agentApiPaths, staffMessagePage, staffRequestResult, taskList } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { meView } from '@brain-ripple/contracts/auth';
import { bridgeList, bridgePaths } from '@brain-ripple/contracts/bridge';
import { channelCreate, channelRecord, messagePage } from '@brain-ripple/contracts/chat';

test.setTimeout(300_000);

async function signIn(browser: Browser, who: 'alice' | 'carol') {
  const page = await (await browser.newContext()).newPage();
  await page.goto('/?as=' + who);
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
  return page;
}

async function setup(browser: Browser, label: string) {
  const alice = await signIn(browser, 'alice');
  const carol = await signIn(browser, 'carol');
  await expect.poll(async () => bridgeList.parse(await (await alice.request.get(bridgePaths.pair)).json())
    .items.some(bridge => bridge.online), { timeout: 30_000 }).toBe(true);
  const carolId = meView.parse(await (await carol.request.get(agentApiPaths.me)).json()).user_id;
  const channel = channelRecord.parse(await (await alice.request.post('/api/channels', { data: channelCreate.parse({
    name: '驗收 ' + crypto.randomUUID().slice(0, 6), visibility: 'private', member_ids: [carolId],
  }) })).json());
  const response = await alice.request.post('/api/agents', { data: agentCreate.parse({
    name: label + '-' + crypto.randomUUID().slice(0, 6), kind: 'team', runtime: 'bridge',
    model: { engine: 'claude', model: '' }, home_channel_id: channel.id, position: 'outer', grants: [],
    system_prompt: '你是 Brain Ripple 的驗收助理。用一句繁體中文簡短回答，不使用任何工具。',
    capability: { summary: '回答簡短問題' }, scope: {},
  }) });
  expect(response.status()).toBe(201);
  return { alice, carol, channel, agent: agentDetail.parse(await response.json()) };
}

async function finished(page: Page, agentId: string) {
  let last: unknown;
  await expect.poll(async () => {
    const tasks = taskList.parse(await (await page.request.get(agentApiPaths.tasks + '?agent_id=' + agentId)).json());
    last = tasks.items[0];
    return tasks.items[0]?.status;
  }, { timeout: 240_000, intervals: [2_000] }).toBe('succeeded');
  return last as { status: string; result: string | null; summary: string | null; handoff: unknown } & Record<string, unknown>;
}

test('S4-a 真機：頻道 @Agent 用本機 Claude 完成，結果回同一串', async ({ browser }) => {
  const { alice, channel, agent } = await setup(browser, '頻道驗收');
  await alice.goto('/#/channel/' + channel.id);
  await alice.reload();
  const input = alice.getByRole('textbox', { name: '訊息', exact: true });
  await alice.getByRole('textbox', { name: '主題', exact: true }).fill('真機驗收');
  await input.fill('@' + agent.name);
  await alice.getByRole('option', { name: new RegExp('^' + agent.name) }).click();
  await input.pressSequentially('台灣最高的山叫什麼名字？');
  const started = Date.now();
  await alice.getByRole('button', { name: '送出', exact: true }).click();
  const task = await finished(alice, agent.id);
  const thread = alice.getByRole('list', { name: '訊息', exact: true });
  await expect(thread.locator('.agent-summary')).toHaveCount(1, { timeout: 30_000 });
  const page = messagePage.parse(await (await alice.request.get('/api/channels/' + channel.id + '/messages?topic=真機驗收')).json());
  expect(page.items.map(item => item.kind)).toEqual(['user', 'agent_summary']);
  await alice.screenshot({ path: test.info().outputPath('channel.png'), fullPage: true });
  console.log('CHANNEL', JSON.stringify({ seconds: (Date.now() - started) / 1000, task, summary: await thread.locator('.agent-summary').innerText() }));
});

test('S4-a 真機：私訊 Agent 用本機 Claude 完成，結果回同一則私訊', async ({ browser }) => {
  const { alice, agent } = await setup(browser, '私訊驗收');
  const path = agentApiPaths.agentDm(agent.id);
  const started = Date.now();
  const response = await alice.request.post(path, { data: { body: '一年有幾個月？' } });
  expect(response.status()).toBe(201);
  const created = staffRequestResult.parse(await response.json());
  expect(created.task?.handoff.entry).toEqual({ kind: 'agent_dm', agent_id: agent.id });
  const task = await finished(alice, agent.id);
  await expect.poll(async () => staffMessagePage.parse(await (await alice.request.get(path)).json()).items.map(item => item.role),
    { timeout: 30_000 }).toEqual(['user', 'staff']);
  const history = staffMessagePage.parse(await (await alice.request.get(path)).json());
  await alice.reload();
  await alice.getByRole('navigation', { name: '工作區' }).getByRole('button', { name: agent.name + '（Agent）' }).click();
  const dm = alice.getByRole('list', { name: 'Agent 私訊' });
  await expect(dm.getByText(history.items.at(-1)?.body.slice(0, 8) ?? '—').first()).toBeVisible({ timeout: 15_000 });
  await alice.screenshot({ path: test.info().outputPath('dm.png'), fullPage: true });
  console.log('DM', JSON.stringify({ seconds: (Date.now() - started) / 1000, task, reply: history.items.at(-1) }));
});
