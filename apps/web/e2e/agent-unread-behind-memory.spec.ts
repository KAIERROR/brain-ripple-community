// On the real server: while an Agent's 記憶 tab covers its conversation, a reply is not on screen, so it stays unread in
// the Agent list and on the server; back on 對話 it is read. The Agent that answers is Gina's, whose Brain Bridge no
// other spec pairs: the spec is that Bridge (a paired token), never a real engine.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { bridgePairResult, bridgePaths, claimResponse, completeRequest } from '@brain-ripple/contracts/bridge';
import { agentConversationList, sidebarApiPaths } from '@brain-ripple/contracts/sidebar';

import { category, rail, sidebar, signInHere } from './nav.ts';

/** The page's person's Brain Bridge, as fake: `answer` claims their next task and ends it with that text. */
async function pairBridge(page: Page, name: string) {
  const pair = await page.request.post(bridgePaths.pair, { data: { device_name: name } });
  expect(pair.status(), await pair.text()).toBe(201);
  const paired = bridgePairResult.parse(await pair.json());
  const post = (path: string, data: object) =>
    page.request.post(path, { headers: { authorization: 'Bearer ' + paired.token }, data });
  const beat = await post(bridgePaths.heartbeat, { accounts: [{ engine: 'claude', account: 'personal', models: [] }], running_task_ids: [] });
  expect(beat.status(), await beat.text()).toBe(200);
  return {
    answer: async (text: string) => {
      let taskId: string | undefined;
      await expect.poll(async () => {
        taskId = claimResponse.parse(await (await post(bridgePaths.claim, {})).json()).task?.task_id;
        return taskId;
      }, { timeout: 30_000 }).toBeDefined();
      const done = await post(bridgePaths.complete(taskId ?? ''), completeRequest.parse({
        status: 'succeeded', text, summary: '假資料', engine: 'claude', account: 'personal', model_used: 'claude-sonnet-5-5' }));
      expect(done.status(), await done.text()).toBe(204);
    },
    remove: () => page.request.delete(bridgePaths.pair + '/' + paired.bridge.id),
  };
}

test('a reply behind the memory tab stays unread in the list and on the server until the conversation is back', async ({ page }) => {
  // Two replies on a busy machine; every wait below ends before this does.
  test.setTimeout(180_000);
  await page.goto('/?as=gina');
  await signInHere(page);
  const tag = crypto.randomUUID().slice(0, 8);
  const name = '未讀助理-' + tag;
  const made = await page.request.post('/api/agents', { data: agentCreate.parse({
    name, kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: '' }, system_prompt: '假資料',
    capability: { summary: '假資料' }, scope: {} }) });
  expect(made.status(), await made.text()).toBe(201);
  const agent = agentDetail.parse(await made.json());
  // The app reads the Agent list once; reload so the new one is in it.
  await page.reload();
  await rail(page).getByRole('button', { name: '首頁', exact: true }).click();
  await category(page, 'Agent');
  const row = sidebar(page).getByRole('button', { name, exact: true });
  const badge = row.locator('.avatar-badge');
  const tabs = page.getByRole('navigation', { name: 'Agent 分頁' });
  const memory = tabs.getByRole('button', { name: '記憶', exact: true });
  const onServer = async () => agentConversationList.parse(await (await page.request.get(sidebarApiPaths.conversations)).json())
    .items.find(item => item.agent_id === agent.id);
  const unread = async () => (await onServer())?.unread;
  // Each time the page tells the server that this conversation is read.
  let reads = 0;
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === sidebarApiPaths.conversationRead(agent.id)) reads += 1;
  });

  const bridge = await pairBridge(page, 'e2e 未讀 ' + tag);
  try {
    const talk = async (label: string) => {
      const sent = await page.request.post(agentApiPaths.agentDm(agent.id), { data: { body: label + ' ' + tag } });
      expect(sent.status(), await sent.text()).toBe(201);
      await bridge.answer(label + '的回覆 ' + tag);
    };
    // Control: with 對話 on screen, a reply is read as it comes and shows no number.
    await row.click();
    await expect(tabs.getByRole('button', { name: '對話', exact: true })).toHaveAttribute('aria-current', 'page');
    await talk('第一則');
    await expect.poll(async () => (await onServer())?.last_message?.role, { timeout: 45_000 }).toBe('staff');
    await expect.poll(unread, { timeout: 15_000 }).toBe(0);
    await expect(badge).toHaveCount(0);

    await memory.click();
    await expect(memory).toHaveAttribute('aria-current', 'page');
    const before = reads;
    await talk('第二則');
    await expect(badge).toHaveText('1', { timeout: 45_000 });
    await expect(row).toHaveAttribute('aria-current', 'page');
    expect(await unread()).toBe(1);
    await page.screenshot({ path: test.info().outputPath('unread-behind-memory-desktop.png') });

    // A phone-wide window: the list opens over the page, and the number is there too.
    const wide = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    await category(page, 'Agent');
    await row.scrollIntoViewIfNeeded();
    await expect(badge).toBeInViewport();
    await expect(badge).toHaveText('1');
    await page.screenshot({ path: test.info().outputPath('unread-behind-memory-390.png') });
    await page.getByRole('button', { name: '收起', exact: true }).click();
    if (wide) await page.setViewportSize(wide);

    // Still on 記憶, and nothing has read the reply meanwhile.
    await expect(memory).toHaveAttribute('aria-current', 'page');
    expect(reads).toBe(before);
    expect(await unread()).toBe(1);

    await tabs.getByRole('button', { name: '對話', exact: true }).click();
    await expect.poll(unread, { timeout: 15_000 }).toBe(0);
    await expect(badge).toHaveCount(0);
  } finally {
    await bridge.remove();
  }
});
