import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { agentApiPaths, staffRequestResult } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { bridgePairResult, bridgePaths, claimResponse, eventsRequest, eventsResponse } from '@brain-ripple/contracts/bridge';
import { category, signInHere } from './nav.ts';
import { asBridge } from './synced-read.ts';

// Ended here and not in the test, so the screenshot at the end of the test still shows the open work.
const leftovers: ((page: Page) => Promise<unknown>)[] = [];
test.afterEach(async ({ page }) => {
  for (const end of leftovers.splice(0)) await end(page);
});

async function newAgent(page: Page, name: string) {
  const created = await page.request.post('/api/agents', { data: agentCreate.parse({
    name, kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: '' },
    system_prompt: '本機測試用。', capability: { summary: '本機測試' }, scope: {},
  }) });
  expect(created.status(), await created.text()).toBe(201);
  return agentDetail.parse(await created.json());
}

test('Agent 派工給另一個 Agent：首頁「我在等」看得到新開的工作，來源寫「派工」', async ({ page }) => {
  // Ivan: no other spec gives Ivan's Bridge work, so the Bridge below claims only this test's task.
  await page.goto('/?as=ivan');
  await signInHere(page);
  const tag = crypto.randomUUID().slice(0, 6);
  const lead = await newAgent(page, '主辦 ' + tag);
  const worker = await newAgent(page, '整理 ' + tag);
  const bridgePair = bridgePairResult.parse(await (await page.request.post(bridgePaths.pair, { data: { device_name: 'e2e 派工 ' + tag } })).json());
  leftovers.unshift(now => now.request.delete(bridgePaths.pair + '/' + bridgePair.bridge.id));
  const bridge = (path: string, data: object) =>
    asBridge(() => page.request.post(path, { headers: { authorization: 'Bearer ' + bridgePair.token }, data }));
  expect((await bridge(bridgePaths.heartbeat, { accounts: [{ engine: 'claude', account: 'personal', models: [] }],
    running_task_ids: [] })).status()).toBe(200);

  // Ivan asks for the first Agent by name; its run sends the second Agent a dispatch card. Not a direct message:
  // such a run may read Ivan's own files, so it may not send cards out.
  const sent = await page.request.post('/api/staff/requests', { data: {
    body: '@[' + lead.name + '](' + lead.id + ') 安排會議名單 ' + tag } });
  expect(sent.status(), await sent.text()).toBe(201);
  const { task } = staffRequestResult.parse(await sent.json());
  if (!task) throw new Error('The request opened no task');
  // Cancelling it ends the card it sent out too, and with that the card's task.
  leftovers.unshift(now => now.request.post(agentApiPaths.cancelTask(task.id)));
  await expect.poll(async () => claimResponse.parse(await (await bridge(bridgePaths.claim, {})).json()).task?.task_id,
    { timeout: 10_000 }).toBe(task.id);
  const title = '整理會議名單 ' + tag;
  const answer = await bridge(bridgePaths.events(task.id), eventsRequest.parse({ events: [{ type: 'dispatch_request',
    to: { kind: 'agent', id: worker.id }, title, reason: '請幫忙整理', expected_output: '一份名單' }] }));
  expect(answer.status(), await answer.text()).toBe(200);
  expect(eventsResponse.parse(await answer.json()).results.map(result => [result.outcome, result.reason])).toEqual([['created', undefined]]);

  // Read the lists again: the page was open before the two Agents existed.
  await page.reload();
  await category(page, '首頁');
  const waiting = page.getByRole('region', { name: '我在等：Agent 工作' });
  const source = (name: string) => waiting.getByRole('article', { name: '工作：' + name, exact: true })
    .locator('dl > div').filter({ hasText: '來源' }).getByRole('definition');
  // Where the work came from is inside the line: open both.
  for (const name of [title, task.handoff.task.title]) {
    await waiting.getByRole('article', { name: '工作：' + name, exact: true }).locator('.work-row > summary').click();
  }
  await expect(source(title)).toHaveText('派工');
  await expect(source(task.handoff.task.title)).toHaveText('幕僚');
  const card = waiting.getByRole('article', { name: '工作：' + title, exact: true });
  await expect(card).toContainText(worker.name);
  await card.scrollIntoViewIfNeeded();
  await card.screenshot({ path: test.info().outputPath('dispatch-task-source.png') });
  await expect(source(title)).toBeInViewport();
});
