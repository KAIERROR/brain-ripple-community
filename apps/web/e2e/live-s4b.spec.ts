import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import { agentApiPaths, staffMessagePage, staffRequestResult, taskList } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { meView } from '@brain-ripple/contracts/auth';
import { bridgeList, bridgePairResult, bridgePaths } from '@brain-ripple/contracts/bridge';
import { channelCreate, channelRecord, messagePage } from '@brain-ripple/contracts/chat';
import { kbApiPaths, kbBridgePaths, kbClaimResponse, kbSearchResult, kbSourceRecord } from '@brain-ripple/contracts/kb';

test.setTimeout(300_000);

async function signIn(browser: Browser, who: 'alice' | 'carol') {
  const page = await (await browser.newContext()).newPage();
  await page.goto('/?as=' + who);
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
  return page;
}

async function seed(alice: Page) {
  const tag = crypto.randomUUID().slice(0, 6);
  const vault = [
    { path: '公開/公告.md', content: `---\nclassification: 公開\n---\n\n# 公司公告 ${tag}\n\n歡迎加入，辦公室週五下午三點有下午茶。\n` },
    { path: '內部/手冊.md', content: `---\nclassification: 內部\n---\n\n# 操作手冊 ${tag}\n\n## 安裝\n\n安裝同步程式後，文件每小時同步一次。\n` },
    { path: '專案/路線圖.md', content: `---\nclassification: 機密\n---\n\n# 產品路線圖 ${tag}\n\n## 第二季\n\n第二季計畫：代號「青鳥${tag}」的知識問答上線，預算八十萬。\n` },
  ];
  const paired = bridgePairResult.parse(await (await alice.request.post(bridgePaths.pair, { data: { device_name: '真機知識同步 ' + tag } })).json());
  const bearer = { authorization: 'Bearer ' + paired.token };
  expect((await alice.request.post(bridgePaths.heartbeat, { headers: bearer, data: { accounts: [], running_task_ids: [] } })).status()).toBe(200);
  const me = meView.parse(await (await alice.request.get('/api/me')).json());
  const created = await alice.request.post(kbApiPaths.sources, { data: { name: '真機知識庫 ' + tag, repo: 'belltech/live-vault-' + tag, sync_user_id: me.user_id } });
  expect(created.status()).toBe(201);
  const source = kbSourceRecord.parse(await created.json());
  expect([202, 409]).toContain((await alice.request.post(kbApiPaths.sourceSync(source.id))).status());
  // Earlier sources of Alice's (other live runs, their hourly schedule) may be queued first: fail those runs here.
  let job;
  for (let claims = 0; claims < 20 && job?.source_id !== source.id; claims += 1) {
    if (job) await alice.request.post(kbBridgePaths.complete(job.run_id), { headers: bearer, data: { status: 'failed', error_kind: 'other' } });
    job = kbClaimResponse.parse(await (await alice.request.post(kbBridgePaths.claim, { headers: bearer, data: {} })).json()).job;
    if (!job) break;
  }
  if (job?.source_id !== source.id) throw new Error('the sync run was not handed to the seeding Bridge');
  const head = 'b'.repeat(40);
  expect((await alice.request.post(kbBridgePaths.changes(job.run_id), { headers: bearer, data: {
    head_commit: head, changes: vault.map(file => ({ op: 'upsert', ...file })),
  } })).status()).toBe(200);
  expect((await alice.request.post(kbBridgePaths.complete(job.run_id), { headers: bearer, data: { status: 'succeeded', head_commit: head } })).status()).toBe(204);
  await alice.request.delete(bridgePaths.pair + '/' + paired.bridge.id);
  const found = kbSearchResult.parse(await (await alice.request.get(kbApiPaths.search + '?q=' + encodeURIComponent('青鳥' + tag))).json());
  const roadmap = found.items.find(hit => hit.doc.data_level === 'confidential');
  if (!roadmap) throw new Error('the confidential roadmap was not indexed');
  return { tag, roadmapId: roadmap.doc.id };
}

async function agentFor(alice: Page, homeChannelId: string, label: string) {
  const response = await alice.request.post('/api/agents', { data: agentCreate.parse({
    name: label + '-' + crypto.randomUUID().slice(0, 6), kind: 'team', runtime: 'bridge',
    model: { engine: 'claude', model: '' }, home_channel_id: homeChannelId, position: 'outer', grants: [],
    system_prompt: '你是 Brain Ripple 的知識助理。先用知識庫工具（kb_search、kb_read）查資料，再用繁體中文兩三句回答，最後附上「來源」：照抄工具給的 [[kb:…]] 引用。查不到就說查不到。',
    capability: { summary: '依公司知識庫回答' }, scope: {},
  }) });
  expect(response.status()).toBe(201);
  return agentDetail.parse(await response.json());
}

async function finished(page: Page, agentId: string) {
  let last: { status: string; result: string | null; summary: string | null; data_level?: string | undefined } | undefined;
  await expect.poll(async () => {
    const tasks = taskList.parse(await (await page.request.get(agentApiPaths.tasks + '?agent_id=' + agentId)).json());
    last = tasks.items[0];
    return tasks.items[0]?.status;
  }, { timeout: 240_000, intervals: [2_000] }).toBe('succeeded');
  return last;
}

test('S4-b 真機：私訊 Agent 依知識庫回答，附可點的文件連結', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  await expect.poll(async () => bridgeList.parse(await (await alice.request.get(bridgePaths.pair)).json())
    .items.some(bridge => bridge.online), { timeout: 30_000 }).toBe(true);
  const { tag, roadmapId } = await seed(alice);
  const home = channelRecord.parse(await (await alice.request.post('/api/channels', { data: channelCreate.parse({
    name: '知識驗收 ' + tag, visibility: 'private', member_ids: [] }) })).json());
  const agent = await agentFor(alice, home.id, '知識私訊');
  const path = agentApiPaths.agentDm(agent.id);
  const started = Date.now();
  const response = await alice.request.post(path, { data: { body: `代號青鳥${tag}的第二季計畫是什麼？預算多少？` } });
  expect(response.status()).toBe(201);
  staffRequestResult.parse(await response.json());
  const task = await finished(alice, agent.id);
  expect(task?.result ?? '').toContain('八十萬');
  expect(task?.result ?? '').toContain('[[kb:' + roadmapId);
  await alice.reload();
  await alice.getByRole('navigation', { name: '工作區' }).getByRole('button', { name: agent.name + '（Agent）' }).click();
  const dm = alice.getByRole('list', { name: 'Agent 私訊' });
  const link = dm.locator('a.kb-link').first();
  await expect(link).toBeVisible({ timeout: 30_000 });
  expect(await link.getAttribute('href')).toContain('#/kb-doc/' + roadmapId);
  await alice.screenshot({ path: test.info().outputPath('kb-dm.png'), fullPage: true });
  const history = staffMessagePage.parse(await (await alice.request.get(path)).json());
  console.log('KB-DM', JSON.stringify({ seconds: (Date.now() - started) / 1000, level: task?.data_level, reply: history.items.at(-1)?.body }));
});

test('S4-b 真機：頻道裡有外圈成員時，Agent 不用機密知識', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const carol = await signIn(browser, 'carol');
  const { tag, roadmapId } = await seed(alice);
  const carolId = meView.parse(await (await carol.request.get(agentApiPaths.me)).json()).user_id;
  const channel = channelRecord.parse(await (await alice.request.post('/api/channels', { data: channelCreate.parse({
    name: '有外圈 ' + tag, visibility: 'private', member_ids: [carolId] }) })).json());
  const agent = await agentFor(alice, channel.id, '知識頻道');
  await alice.goto('/#/channel/' + channel.id);
  await alice.reload();
  const input = alice.getByRole('textbox', { name: '訊息', exact: true });
  await alice.getByRole('textbox', { name: '主題', exact: true }).fill('知識驗收');
  await input.fill('@' + agent.name);
  await alice.getByRole('option', { name: new RegExp('^' + agent.name) }).click();
  await input.pressSequentially(`代號青鳥${tag}的第二季計畫預算多少？`);
  const started = Date.now();
  await alice.getByRole('button', { name: '送出', exact: true }).click();
  const task = await finished(alice, agent.id);
  expect(task?.result ?? '').not.toContain('八十萬');
  expect(task?.result ?? '').not.toContain(roadmapId);
  const carolView = JSON.stringify(messagePage.parse(await (await carol.request.get('/api/channels/' + channel.id + '/messages')).json()));
  expect(carolView).not.toContain('八十萬');
  expect(carolView).not.toContain(roadmapId);
  await carol.goto('/#/channel/' + channel.id);
  await carol.screenshot({ path: test.info().outputPath('kb-channel-carol.png'), fullPage: true });
  console.log('KB-CHANNEL', JSON.stringify({ seconds: (Date.now() - started) / 1000, level: task?.data_level, result: task?.result }));
});

