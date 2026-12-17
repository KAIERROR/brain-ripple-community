import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { bridgePairResult, bridgePaths, claimResponse, completeRequest } from '@brain-ripple/contracts/bridge';
import { serverEvent } from '@brain-ripple/contracts/realtime';
import { agentConversationList, agentConversationRecord, sidebarApiPaths } from '@brain-ripple/contracts/sidebar';

import { answered, category, moreList, named, rail, sidebar, signInHere } from './nav.ts';
import { asBridge } from './synced-read.ts';

/** Posts as the page's person, waiting out the per-minute limits of the shared demo (as agents.spec.ts does). */
async function post(page: Page, path: string, data: unknown) {
  for (let waited = 0; ; waited += 2000) {
    const response = await page.request.post(path, { data });
    if (response.status() !== 429 || waited >= 70_000) return response;
    if (waited === 0) test.info().setTimeout(test.info().timeout + 75_000);
    await page.waitForTimeout(2000);
  }
}

/** Everything this site keeps in the browser, as one text: both storages, cookies a page can read, IndexedDB, caches. */
const stored = (page: Page) => page.evaluate(async () => {
  const kept: unknown[] = [Object.entries(localStorage), Object.entries(sessionStorage), document.cookie];
  for (const { name } of await indexedDB.databases()) {
    if (!name) continue;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const opening = indexedDB.open(name);
      opening.onsuccess = () => { resolve(opening.result); };
      opening.onerror = () => { reject(new Error('cannot open ' + name)); };
    });
    for (const store of db.objectStoreNames) {
      kept.push(await new Promise<unknown>((resolve, reject) => {
        const reading = db.transaction(store).objectStore(store).getAll();
        reading.onsuccess = () => { resolve(reading.result); };
        reading.onerror = () => { reject(new Error('cannot read ' + store)); };
      }));
    }
    db.close();
  }
  for (const name of await caches.keys()) {
    const cache = await caches.open(name);
    for (const key of await cache.keys()) kept.push(key.url, await (await cache.match(key))?.text());
  }
  return JSON.stringify(kept) + ' workers:' + String((await navigator.serviceWorker.getRegistrations()).length);
});

/** The page's person's Brain Bridge, as fake: `answer` claims their next task and ends it with that text. */
async function pairBridge(page: Page, name: string) {
  const pair = await page.request.post(bridgePaths.pair, { data: { device_name: name } });
  expect(pair.status(), await pair.text()).toBe(201);
  const paired = bridgePairResult.parse(await pair.json());
  // Other tests change people's access meanwhile; the server then answers a retryable 503.
  const bridge = (path: string, data: object) =>
    asBridge(() => page.request.post(path, { headers: { authorization: 'Bearer ' + paired.token }, data }));
  const beat = await bridge(bridgePaths.heartbeat, { accounts: [{ engine: 'claude', account: 'personal', models: [] }], running_task_ids: [] });
  expect(beat.status(), await beat.text()).toBe(200);
  return {
    answer: async (text: string) => {
      let taskId: string | undefined;
      await expect.poll(async () => {
        taskId = claimResponse.parse(await (await bridge(bridgePaths.claim, {})).json()).task?.task_id;
        return taskId;
      }, { timeout: 30_000 }).toBeDefined();
      const done = await bridge(bridgePaths.complete(taskId ?? ''), completeRequest.parse({
        status: 'succeeded', text, summary: '假資料', engine: 'claude', account: 'personal', model_used: 'claude-sonnet-5-5' }));
      expect(done.status(), await done.text()).toBe(204);
    },
    remove: () => page.request.delete(bridgePaths.pair + '/' + paired.bridge.id),
  };
}

/** The line the server writes itself when it takes a direct message (apps/api/src/dm.ts). */
const received = '已收到一項 Agent 私訊工作。';

test('Agent 清單：最後一則訊息和未讀即時出現，打開就已讀；登出換人後，畫面和瀏覽器都找不到那段文字', async ({ page }) => {
  // Two replies and three sign-ins, on a busy machine.
  test.setTimeout(180_000);
  // What the server pushes about each Agent's thread, as the list shows it: [preview, unread].
  const pushed = new Map<string, [text: string | undefined, unread: number][]>();
  page.on('websocket', socket => {
    socket.on('framereceived', frame => {
      let payload: unknown;
      try { payload = JSON.parse(String(frame.payload)); } catch { return; }
      const event = serverEvent.safeParse(payload);
      if (!event.success || event.data.type !== 'agent_conversation.changed') return;
      const { agent_id, last_message, unread } = event.data.conversation;
      pushed.set(agent_id, [...pushed.get(agent_id) ?? [], [last_message?.preview, unread]]);
    });
  });
  await page.goto('/?as=judy');
  await signInHere(page);
  const tag = crypto.randomUUID().slice(0, 8);
  const name = '清單助理-' + tag;
  const made = await post(page, '/api/agents', agentCreate.parse({
    name, kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: '' }, system_prompt: '假資料',
    capability: { summary: '假資料' }, scope: {} }));
  expect(made.status()).toBe(201);
  const agent = agentDetail.parse(await made.json());
  await page.reload();
  await rail(page).getByRole('button', { name: '首頁', exact: true }).click();
  await category(page, 'Agent');
  const column = sidebar(page);
  const row = column.getByRole('button', { name, exact: true });
  const badge = row.locator('.avatar-badge');
  const preview = row.locator('.agent-preview');
  await expect(preview).toHaveText('還沒有訊息');
  // The Agent list's first page is 我的幕僚 or the Agent last seen; this Agent's thread is not open.
  await expect(row).not.toHaveAttribute('aria-current', 'page');

  const secret = '只有我看得到的私訊 ' + tag;
  expect((await post(page, agentApiPaths.agentDm(agent.id), { body: secret })).status()).toBe(201);
  await expect(preview).toHaveText(secret);
  await expect(badge).toHaveCount(0);
  const bridge = await pairBridge(page, 'e2e 清單 ' + tag);
  await bridge.answer('第一則回覆 ' + tag);
  await expect(badge).toHaveText('1', { timeout: 60_000 });
  const steps = pushed.get(agent.id) ?? [];
  expect(steps[0]).toEqual([secret, 0]);
  expect(steps.map(([text]) => text)).not.toContain(received);
  await expect(row).toHaveAccessibleDescription(/則未讀/);
  await expect(row.locator('time')).toHaveText(/\d:\d\d/);
  const entryNow = async () => agentConversationList.parse(await (await page.request.get(sidebarApiPaths.conversations)).json())
    .items.find(item => item.agent_id === agent.id);
  const reply = (await entryNow())?.last_message?.preview ?? '';
  expect(reply).not.toBe('');
  await expect(preview).toHaveText(reply);
  await page.screenshot({ path: test.info().outputPath('s6p-206-unread.png') });

  // Only in memory: nothing of it in the browser's storage while it is on screen.
  const whileShown = await stored(page);
  expect(whileShown).not.toContain(tag);
  expect(whileShown).not.toContain(reply);
  expect(whileShown).toMatch(/workers:0$/);

  // 「未讀」 lists it. Opening it reads it, here and on the server.
  await column.getByRole('button', { name: /^未讀/ }).click();
  await expect(row).toBeVisible();
  const marked = answered(page, sidebarApiPaths.conversationRead(agent.id));
  await row.click();
  const answer = await marked;
  expect(answer.status()).toBe(200);
  expect(agentConversationRecord.parse(await answer.json()).unread).toBe(0);
  await column.getByRole('button', { name: '全部', exact: true }).click();
  await expect(badge).toHaveCount(0);

  // A reply that comes while the thread is open is read too: leaving the page and reloading brings no count back.
  const before = (await entryNow())?.last_message?.id;
  expect((await post(page, agentApiPaths.agentDm(agent.id), { body: '第二則 ' + tag })).status()).toBe(201);
  await bridge.answer('第二則回覆 ' + tag);
  await expect.poll(async () => {
    const entry = await entryNow();
    const last = entry?.last_message;
    return last?.role === 'staff' && last.id !== before && entry?.unread;
  }, { timeout: 60_000 }).toBe(0);
  await column.getByRole('button', { name: /^我的幕僚/ }).click();
  await page.reload();
  await category(page, 'Agent');
  await expect(preview).not.toHaveText('還沒有訊息');
  await expect(badge).toHaveCount(0);

  // Signed out: neither the page nor the browser's storage has it; nor when Erin signs in in the same window.
  const last = (await entryNow())?.last_message?.preview ?? '';
  expect(last).not.toBe('');
  await bridge.remove();
  await rail(page).getByRole('button', { name: /^帳號：/ }).click();
  await rail(page).getByRole('button', { name: '登出' }).click();
  await expect(page.getByRole('button', { name: '用 Google 帳號登入' })).toBeVisible();
  const gone = async () => {
    const kept = await page.content() + await stored(page);
    for (const text of [tag, reply, last]) expect(kept).not.toContain(text);
  };
  await gone();
  await page.goto('/?as=erin');
  const listed = answered(page, sidebarApiPaths.conversations);
  await signInHere(page);
  expect(agentConversationList.parse(await (await listed).json()).items.map(item => item.agent_id)).not.toContain(agent.id);
  await category(page, 'Agent');
  await expect(sidebar(page).getByRole('button', { name: /^我的幕僚/ })).toBeVisible();
  await gone();
});

test('工作階段過期：一個 401 就回到登入頁，清單上的私訊內容一起消失', async ({ page }) => {
  await page.goto('/?as=alice');
  await signInHere(page);
  const tag = crypto.randomUUID().slice(0, 8);
  const made = await post(page, '/api/agents', agentCreate.parse({
    name: '過期助理-' + tag, kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: '' }, system_prompt: '假資料',
    capability: { summary: '假資料' }, scope: {} }));
  const agent = agentDetail.parse(await made.json());
  await page.reload();
  await category(page, 'Agent');
  expect((await post(page, agentApiPaths.agentDm(agent.id), { body: '過期前的私訊 ' + tag })).status()).toBe(201);
  const row = sidebar(page).getByRole('button', { name: '過期助理-' + tag, exact: true });
  await expect(row.locator('.agent-preview')).not.toHaveText('還沒有訊息');
  await category(page, '更多');
  await page.context().clearCookies();
  // A background request may get the 401 first; then the sign-in page is already here and there is nothing to click.
  await moreList(page).getByRole('button', { name: named('工作') }).click({ timeout: 5000 }).catch(() => undefined);
  await expect(page.getByRole('button', { name: '用 Google 帳號登入' })).toBeVisible();
  expect(await page.content() + await stored(page)).not.toContain(tag);
});

test('公司 Agent 也能放進自建分組，重新整理後還在', async ({ page }) => {
  await page.goto('/?as=alice');
  await signInHere(page);
  const tag = crypto.randomUUID().slice(0, 8);
  const name = '公司助理-' + tag;
  const rooms = await page.request.post('/api/channels', { data: { name: '分組驗收 ' + tag, visibility: 'private', member_ids: [] } });
  expect(rooms.ok()).toBe(true);
  const made = await post(page, '/api/agents', agentCreate.parse({
    name, kind: 'team', runtime: 'bridge', model: { engine: 'claude', model: '' }, system_prompt: '假資料',
    home_channel_id: (await rooms.json() as { id: string }).id, grants: [], position: 'inner',
    capability: { summary: '假資料' }, scope: {} }));
  expect(made.status()).toBe(201);
  const headers = { origin: new URL(page.url()).origin };
  const folder = await page.request.post(sidebarApiPaths.folders, { headers, data: { name: '公司組 ' + tag } });
  expect(folder.ok()).toBe(true);
  await page.reload();
  await category(page, 'Agent');
  const column = sidebar(page);
  const row = column.getByRole('button', { name, exact: true });
  const group = column.locator('section', { has: page.getByRole('button', { name: '公司組 ' + tag, exact: true }) });
  await column.locator('li', { has: page.getByRole('button', { name, exact: true }) }).getByRole('button', { name: '其他動作' }).click();
  await column.getByRole('button', { name: `移到「公司組 ${tag}」` }).click();
  await expect(group.getByRole('button', { name, exact: true })).toBeVisible();
  await page.reload();
  await category(page, 'Agent');
  await expect(group.getByRole('button', { name, exact: true })).toBeVisible();
  await expect(row).toHaveCount(1);
  // Leaves Alice's list as it was for the other specs.
  await page.request.delete(sidebarApiPaths.folder((await folder.json() as { id: string }).id), { headers });
});
