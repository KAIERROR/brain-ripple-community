import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { agentApiPaths, taskList } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { meView } from '@brain-ripple/contracts/auth';
import { channelCreate, channelRecord, messageCreate, messageRecord } from '@brain-ripple/contracts/chat';
import { category, sidebar, signInHere } from './nav.ts';

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

async function signIn(browser: Browser, who: string) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto('/?as=' + who);
  await signInHere(page);
  return page;
}
const idOf = async (page: Page) => meView.parse(await (await page.request.get(agentApiPaths.me)).json()).user_id;
const slow = { timeout: 15_000 };

test('頻道 @ 公司 Agent 在等待：主題裡一則「交辦的工作等待中」，不寫 Agent 和內容；結束時同一則即時改字', async ({ browser }) => {
  const [alice, bob, grace] = await Promise.all(['alice', 'bob', 'grace'].map(who => signIn(browser, who)));
  if (!alice || !bob || !grace) throw new Error('sign-in failed');
  const [aliceId, graceId] = await Promise.all([idOf(alice), idOf(grace)]);
  const tag = crypto.randomUUID().slice(0, 6);
  // Bob creates the channel (Alice's channel limit is shared by many tests); Alice owns the company Agent.
  const room = await bob.request.post('/api/channels', { data: channelCreate.parse({
    name: '等待 ' + tag, visibility: 'private', member_ids: [aliceId, graceId] }) });
  expect(room.status()).toBe(201);
  const channel = channelRecord.parse(await room.json());
  const created = await alice.request.post('/api/agents', { data: agentCreate.parse({
    name: '報表助理 ' + tag, kind: 'team', runtime: 'bridge', model: { engine: 'claude', model: '' }, home_channel_id: channel.id,
    position: 'outer', system_prompt: '本機測試用。', capability: { summary: '本機測試' }, scope: {},
  }) });
  expect(created.status()).toBe(201);
  const agent = agentDetail.parse(await created.json());

  await bob.reload();
  await category(bob, '對話');
  await sidebar(bob).getByRole('button', { name: new RegExp('# 等待 ' + tag) }).click();
  await expect(bob.getByRole('heading', { name: '# 等待 ' + tag })).toBeVisible(slow);
  const list = bob.getByRole('list', { name: '訊息' });

  // Grace has no Brain Bridge: the work waits.
  const posted = await grace.request.post('/api/channels/' + channel.id + '/messages', { data: messageCreate.parse({
    topic: '週報', body: `@[${agent.name}](${agent.id}) 整理本週報表 ${tag}` }) });
  expect(posted.status()).toBe(201);
  const asked = messageRecord.parse(await posted.json());
  const waiting = list.getByText(/交辦的工作等待中。$/);
  await expect(waiting).toBeVisible(slow);
  const line = list.getByRole('listitem').filter({ hasText: /交辦的工作等待中。/ });
  await expect(line).toHaveCount(1);
  await expect(line).not.toContainText(agent.name);
  await expect(line).not.toContainText('整理本週報表');
  await expect(line).not.toContainText('Brain Bridge');
  await bob.screenshot({ path: test.info().outputPath('s6p-71-waiting.png') });

  // Grace cancels: the same line now reads 已取消, without 「已編輯」 and without a second line.
  const tasks = await grace.request.get(agentApiPaths.tasks + '?state=open');
  expect(tasks.status()).toBe(200);
  const task = taskList.parse(await tasks.json()).items
    .find(item => item.handoff.entry?.kind === 'channel' && item.handoff.entry.message_id === asked.id);
  if (!task) throw new Error('預期 Grace 的 @ 建立了一件工作');
  expect(task.status).toBe('waiting_bridge');
  expect((await grace.request.post(agentApiPaths.cancelTask(task.id))).status()).toBe(200);
  const cancelled = list.getByText(/交辦的工作已取消。$/);
  await expect(cancelled).toBeVisible(slow);
  await expect(waiting).toHaveCount(0);
  await expect(list.getByRole('listitem').filter({ hasText: /交辦的工作已取消。/ })).not.toContainText('已編輯');
  await expect(list.getByText(/交辦的工作/)).toHaveCount(1);
  await bob.screenshot({ path: test.info().outputPath('s6p-71-cancelled.png') });
});
