import { expect, test } from '@playwright/test';
import { category } from './nav.ts';
import type { BrowserContext, Page } from '@playwright/test';
import { agentApiPaths, staffRequestResult, taskTimeline } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';


const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

const live = { timeout: 15_000 };
const labeled = (name: string) => `${name}-${crypto.randomUUID().slice(0, 8)}`;

async function createAgent(page: Page, name: string) {
  for (let waited = 0; ; waited += 2000) {
    const response = await page.request.post('/api/agents', { data: agentCreate.parse({
      name, kind: 'personal', runtime: 'cloud', model: { engine: 'claude', model: '' },
      system_prompt: '本機測試用。', capability: { summary: '本機測試' }, scope: {},
    }) });
    if (response.status() === 429 && waited < 60_000) { await page.waitForTimeout(2000); continue; }
    expect(response.status()).toBe(201);
    return agentDetail.parse(await response.json());
  }
}

test('工作卡的「派工經過」：你 → 幕僚 → 寫手 → 校對，依序顯示狀態和一句摘要；看不到的 Agent 不露名稱', async ({ browser }) => {
  const context = await browser.newContext();
  contexts.push(context);
  const alice = await context.newPage();
  await alice.goto('/?as=alice');
  await alice.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(alice.getByText('Bell Tech', { exact: true })).toBeVisible();
  const writer = await createAgent(alice, labeled('寫手'));
  const checker = await createAgent(alice, labeled('校對'));
  await alice.reload();
  const timelineReads: string[] = [];
  alice.on('request', request => { timelineReads.push(new URL(request.url()).pathname); });

  await category(alice, 'Agent');
  await alice.getByRole('button', { name: /^我的幕僚/ }).click();
  const composer = alice.getByRole('textbox', { name: '給幕僚的訊息' });
  await composer.fill(`@[${writer.name}](${writer.id}) 寫草稿後交給校對 [交接 ${checker.id}]`);
  const waiting = alice.waitForResponse(response => new URL(response.url()).pathname === agentApiPaths.staffRequests
    && response.request().method() === 'POST');
  await alice.getByRole('button', { name: '送出', exact: true }).click();
  const response = await waiting;
  expect(response.status()).toBe(201);
  const [task] = staffRequestResult.parse(await response.json()).tasks;
  if (!task) throw new Error('預期幕僚把工作交給寫手');

  const card = alice.locator('[data-task="' + task.id + '"]').first();
  await expect(card).toHaveClass(/status-succeeded/, live);
  const reads = () => timelineReads.filter(path => path === agentApiPaths.taskTimeline(task.id));
  await card.locator('.work-row > summary').click();
  await expect(card.getByText('派工經過')).toBeVisible();
  expect(reads()).toEqual([]);
  // The handoff makes it a chain: the card offers 派工經過.
  await card.getByText('派工經過').click();
  const rows = card.locator('.task-timeline li');
  await expect(rows).toHaveCount(2, live);
  await expect(rows.nth(0)).toContainText('→ ' + writer.name);
  await expect(rows.nth(0)).toContainText('（這項工作）');
  await expect(rows.nth(0)).toContainText('完成');
  await expect(rows.nth(0).locator('.sentence')).toContainText('雲端假引擎');
  await expect(rows.nth(1)).toContainText(writer.name + ' → ' + checker.name);
  expect(reads().length).toBeGreaterThan(0);
  await card.screenshot({ path: test.info().outputPath('s6p-38a-task-timeline.png') });
  await expect(rows.nth(1)).toContainText('完成', live);

  const api = taskTimeline.parse(await (await alice.request.get(agentApiPaths.taskTimeline(task.id))).json());
  expect(api.items.map(item => [item.hop, item.to.kind === 'agent' ? item.to.id : 'hidden'])).toEqual([[2, writer.id], [3, checker.id]]);

  // If 校對 were an Agent Alice can no longer use, the server sends that hop without a name or sentence.
  await alice.route('**' + agentApiPaths.taskTimeline(task.id), route => route.fulfill({ json: {
    ...api, items: api.items.map(item => item.hop === 3 ? { ...item, task_id: null, to: { kind: 'hidden' }, summary: null } : item),
  } }));
  await card.getByText('派工經過').click();
  await card.getByText('派工經過').click();
  await expect(rows.nth(1)).toContainText(writer.name + ' 交給一位你看不到的 Agent', live);
  await expect(card.locator('.task-timeline')).not.toContainText(checker.name);
});
