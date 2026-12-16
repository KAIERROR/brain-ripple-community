// The 記憶 tab on the real server: the owner's notes, the ones waiting after outside content, and what someone who is not
// the owner sees. The spec is Mina's Brain Bridge (a paired token), never a real engine; no other spec pairs hers.
import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Locator, Page } from '@playwright/test';
import type { z } from 'zod';
import { agentApiPaths, taskList } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { meView } from '@brain-ripple/contracts/auth';
import { bridgePairResult, bridgePaths, claimResponse, completeRequest } from '@brain-ripple/contracts/bridge';
import type { bridgeTask } from '@brain-ripple/contracts/bridge';
import { channelCreate, channelRecord } from '@brain-ripple/contracts/chat';
import { dmApiPaths, dmSendResult } from '@brain-ripple/contracts/dm';
import { memoryApiPaths, memoryBridgeSaveResult, memoryList } from '@brain-ripple/contracts/memory';
import type { MemoryBridgeSave } from '@brain-ripple/contracts/memory';
import { category, sidebar, signInHere } from './nav.ts';

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

async function signIn(browser: Browser, who: 'mina' | 'alice') {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto('/?as=' + who);
  await signInHere(page);
  return page;
}

async function personalAgent(page: Page, name: string) {
  const created = await page.request.post('/api/agents', { data: agentCreate.parse({
    name, kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: '' },
    system_prompt: '本機測試用。', capability: { summary: '本機測試' }, scope: {},
  }) });
  expect(created.status(), await created.text()).toBe(201);
  return agentDetail.parse(await created.json());
}

async function openMemoryTab(page: Page, agent: { name: string }, tab: RegExp | string = '記憶') {
  await page.reload();
  await category(page, '對話');
  await sidebar(page).getByRole('button', { name: agent.name + '（Agent）' }).click();
  await tabs(page).getByRole('button', { name: tab }).click();
}
const tabs = (page: Page) => page.getByRole('navigation', { name: 'Agent 分頁' });
const listed = (agentId: string) => (url: URL) => url.pathname === memoryApiPaths.list(agentId);

/** On a phone-wide window: nothing scrolls sideways, and each of these buttons can be seen and pressed. */
async function fitsPhone(page: Page, buttons: Locator[]) {
  await expect.poll(() => page.evaluate(() => [document.documentElement, document.querySelector('.memory-tab')]
    .map(element => element ? element.scrollWidth - element.clientWidth : Number.NaN)
    .every(extra => extra <= 1))).toBe(true);
  for (const button of buttons) {
    await button.scrollIntoViewIfNeeded();
    await expect(button).toBeInViewport({ ratio: 0.95 });
    await button.click({ trial: true }); // on top and enabled, without pressing it
  }
}

/** Mina's paired Bridge: hands out her DM tasks and saves notes the way an Agent's run does. */
async function minaBridge(page: Page, tag: string) {
  // A rerun on the same server: earlier runs' open work would be claimed first.
  const open = await page.request.get(agentApiPaths.tasks, { params: { state: 'open' } });
  for (const task of taskList.parse(await open.json()).items) {
    expect([200, 409]).toContain((await page.request.post(agentApiPaths.cancelTask(task.id))).status());
  }
  const pairing = await page.request.post(bridgePaths.pair, { data: { device_name: 'e2e 記憶 ' + tag } });
  expect(pairing.status()).toBe(201);
  const paired = bridgePairResult.parse(await pairing.json());
  const headers = { Authorization: 'Bearer ' + paired.token };
  const post = (path: string, data: object) => page.request.post(path, { headers, data });
  expect((await post(bridgePaths.heartbeat, { accounts: [{ engine: 'claude', account: 'personal', models: ['sonnet'] }],
    running_task_ids: [] })).status()).toBe(200);
  return {
    /** Asks the Agent in its DM and claims that task. */
    async run(agentId: string, body: string) {
      const sent = await page.request.post(dmApiPaths.messages(agentId), { data: { body } });
      expect(sent.status(), await sent.text()).toBe(201);
      const { task } = dmSendResult.parse(await sent.json());
      const got: { task?: z.infer<typeof bridgeTask> } = {};
      await expect.poll(async () => {
        const task = claimResponse.parse(await (await post(bridgePaths.claim, {})).json()).task;
        if (task) got.task = task;
        return task?.task_id;
      }, { timeout: 10_000 }).toBe(task.id);
      if (!got.task) throw new Error('預期領到這筆工作');
      return { id: task.id, claimed: got.task };
    },
    async save(taskId: string, note: MemoryBridgeSave) {
      const saved = await post(bridgePaths.memorySave(taskId), note);
      expect(saved.status(), await saved.text()).toBe(200);
      const result = memoryBridgeSaveResult.parse(await saved.json());
      if (result.outcome !== 'saved') throw new Error('預期存下來，結果被拒：' + result.reason);
      return result;
    },
    async done(taskId: string) {
      expect((await post(bridgePaths.complete(taskId), completeRequest.parse({
        status: 'succeeded', text: '整理好了。', summary: '整理報價', engine: 'claude', account: 'personal',
        model_used: 'claude-sonnet-5-5',
      }))).status()).toBe(204);
    },
    revoke: () => page.request.delete(bridgePaths.pair + '/' + paired.bridge.id),
  };
}

test('outside notes are rejected by default; a kept and pinned one goes with the next work; edit, delete, search, a change elsewhere', async ({ browser }) => {
  test.setTimeout(120_000);
  const mina = await signIn(browser, 'mina');
  const tag = crypto.randomUUID().slice(0, 6);
  const agent = await personalAgent(mina, '報價助理 ' + tag);
  const bridge = await minaBridge(mina, tag);
  const outside1 = `供應商甲的報價每月五日更新 ${tag}`;
  const outside2 = `供應商乙只收匯款 ${tag}`;
  const own = `報價單一律用新台幣 ${tag}`;
  try {
    const first = await bridge.run(agent.id, '整理這個月的報價 ' + tag);
    // The owner's own DM work gets the memory tools; nothing is pinned yet.
    expect(first.claimed.memory).toEqual({ tools: true, pinned: [] });
    // After reading a web page the notes wait for the owner; with no outside tool the note is kept at once.
    expect((await bridge.save(first.id, { body: outside1, tools_used: ['WebFetch'] })).status).toBe('pending');
    expect((await bridge.save(first.id, { body: outside2, tools_used: ['WebFetch'] })).status).toBe('pending');
    expect((await bridge.save(first.id, { body: own, tools_used: [] })).status).toBe('active');
    await bridge.done(first.id);

    // The tab's button counts the notes waiting for the owner.
    await openMemoryTab(mina, agent, '記憶 2');
    await expect(tabs(mina).getByRole('button', { name: '記憶 2' })).toHaveAttribute('aria-current', 'page');
    const waiting = mina.getByRole('region', { name: '待你確認' });
    await expect(waiting.getByRole('heading')).toHaveText('待你確認（2）');
    const cards = waiting.getByRole('form', { name: '待確認的記憶' });
    await expect(cards).toHaveCount(2);
    await expect(cards.first()).toContainText('來自外部：用過網頁讀取');
    await expect(cards.first()).toContainText('Agent 存的');
    // The first card's 拒絕 has the focus, so Enter throws the note away; 存下來 needs its own press.
    const firstBody = await cards.first().locator('.memory-body').textContent();
    const kept = firstBody === outside1 ? outside2 : outside1;
    await expect(cards.first().getByRole('button', { name: '拒絕（預設）' })).toBeFocused();
    await mina.screenshot({ path: test.info().outputPath('1-pending-default-reject.png'), fullPage: true });
    await mina.keyboard.press('Enter');
    await expect(waiting.getByRole('heading')).toHaveText('待你確認（1）');
    await expect(tabs(mina).getByRole('button', { name: '記憶 1' })).toBeVisible();
    await expect(mina.getByText(firstBody ?? '', { exact: true })).toHaveCount(0);
    // The focus goes to the heading, not to the next card's 拒絕: one more Enter throws nothing away.
    await expect(waiting.getByRole('heading')).toBeFocused();

    const box = mina.getByRole('searchbox', { name: '搜尋記憶' });
    const reads = (words: string | null) => mina.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === memoryApiPaths.list(agent.id) && url.searchParams.get('q') === words;
    });
    const found = reads('報價單');
    await box.fill('報價單');
    await found;
    await expect(mina.getByRole('table', { name: '記憶' }).getByRole('row')).toHaveCount(2); // the header and `own`
    await expect(cards).toHaveCount(1);
    const cleared = reads(null);
    await box.fill('');
    await cleared;
    await expect(cards.first().getByRole('button', { name: '存下來' })).toBeEnabled();
    await expect(box).toBeFocused();
    await mina.keyboard.press('Enter');
    await expect(waiting.getByRole('heading')).toHaveText('待你確認（1）');
    await expect(cards).toHaveCount(1);
    await expect(cards.first()).toContainText(kept);

    // The waiting card on a phone: 拒絕 first, then 存下來.
    const wide = mina.viewportSize();
    await mina.setViewportSize({ width: 390, height: 844 });
    await expect(cards.first().getByRole('button')).toHaveText(['拒絕（預設）', '存下來']);
    await fitsPhone(mina, await cards.first().getByRole('button').all());
    await mina.screenshot({ path: test.info().outputPath('1b-pending-mobile.png'), fullPage: true });
    if (wide) await mina.setViewportSize(wide);

    await cards.first().getByRole('button', { name: '存下來' }).click();
    await expect(waiting).toHaveCount(0);
    await expect(tabs(mina).getByRole('button', { name: '記憶', exact: true })).toBeVisible();

    const table = mina.getByRole('table', { name: '記憶' });
    const row = (text: string) => table.getByRole('row').filter({ hasText: text });
    await expect(table.getByRole('row')).toHaveCount(3); // the header and the two notes
    await expect(mina.locator('.memory-totals')).toContainText('共 2／64 則');

    // 設為必帶, then the next task carries it.
    await row(kept).getByRole('button', { name: '設為必帶' }).click();
    await expect(row(kept).getByRole('button', { name: '取消必帶' })).toBeVisible();
    await expect(mina.locator('.memory-totals')).not.toContainText('必帶 0.0 KB');
    const second = await bridge.run(agent.id, '再整理一次報價 ' + tag);
    expect(second.claimed.memory?.pinned.map(note => note.body)).toEqual([kept]);
    await bridge.done(second.id);

    // Editing: over 500 characters cannot be saved.
    await row(own).getByRole('button', { name: '改' }).click();
    const editor = mina.getByRole('form', { name: '改這則記憶' });
    await editor.getByLabel('記憶內容').fill('長'.repeat(501));
    await expect(editor).toContainText('501／500');
    await expect(editor.getByRole('button', { name: '儲存' })).toBeDisabled();
    await editor.getByRole('button', { name: '取消' }).click();

    // Changed elsewhere while the editor is open: 409, the tab reads again and says so; the other change stays.
    await row(own).getByRole('button', { name: '改' }).click();
    const now = memoryList.parse(await (await mina.request.get(memoryApiPaths.list(agent.id))).json());
    const ownNote = now.items.find(note => note.body === own);
    if (!ownNote) throw new Error('預期找到自己存的那則');
    const elsewhere = `報價單一律用新台幣，含稅 ${tag}`;
    expect((await mina.request.patch(memoryApiPaths.memory(ownNote.id), { data: {
      body: elsewhere, updated_at: ownNote.updated_at,
    } })).status()).toBe(200);
    await editor.getByLabel('記憶內容').fill(`報價單用美元 ${tag}`);
    await editor.getByRole('button', { name: '儲存' }).click();
    await expect(mina.locator('.memory-tab').getByRole('status')).toHaveText('這一則剛被變更，已重新載入。');
    await expect(row(elsewhere)).toHaveCount(1);
    await expect(mina.getByText(`報價單用美元 ${tag}`)).toHaveCount(0);

    // Search: the words go to the API only, never into the address.
    const searched = mina.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === memoryApiPaths.list(agent.id) && url.searchParams.get('q') === '供應';
    });
    await mina.getByRole('searchbox', { name: '搜尋記憶' }).fill('供應');
    await searched;
    await expect(table.getByRole('row')).toHaveCount(2);
    await expect(row(kept)).toHaveCount(1);
    expect(mina.url()).not.toContain(encodeURIComponent('供應'));
    expect(mina.url()).not.toContain('供應');
    await mina.getByRole('searchbox', { name: '搜尋記憶' }).fill('');
    await expect(table.getByRole('row')).toHaveCount(3);

    // Delete asks once, in place.
    await row(elsewhere).getByRole('button', { name: '刪除' }).click();
    const asking = row(elsewhere).getByRole('group', { name: '確認刪除' });
    await expect(asking).toContainText('刪了 Agent 下次就不會用到。');
    await asking.getByRole('button', { name: '確定刪除' }).click();
    await expect(row(elsewhere)).toHaveCount(0);
    await expect(mina.locator('.memory-totals')).toContainText('共 1／64 則');
    await mina.screenshot({ path: test.info().outputPath('2-list-pinned.png'), fullPage: true });

    // A phone-wide window: each note is a card of its own.
    await mina.setViewportSize({ width: 390, height: 844 });
    await expect(row(kept)).toBeVisible();
    await expect(row(kept).getByRole('button')).toHaveText(['改', '刪除', '取消必帶']);
    await fitsPhone(mina, [...await row(kept).getByRole('button').all(), mina.getByRole('button', { name: '＋新增' })]);
    await mina.screenshot({ path: test.info().outputPath('3-mobile.png'), fullPage: true });
  } finally {
    await bridge.revoke();
  }
});

test('memory tab states: empty, adding, loading, failed and retried', async ({ browser }) => {
  const mina = await signIn(browser, 'mina');
  const tag = crypto.randomUUID().slice(0, 6);
  const agent = await personalAgent(mina, '空白助理 ' + tag);

  // Empty: one sentence and ＋新增.
  await openMemoryTab(mina, agent);
  const empty = mina.locator('.memory-empty');
  await expect(empty).toContainText('還沒有記憶。');
  await mina.screenshot({ path: test.info().outputPath('4-empty.png'), fullPage: true });
  await empty.getByRole('button', { name: '＋新增' }).click();
  const adding = mina.getByRole('form', { name: '新增記憶' });
  // Up to the owner's own ceiling only (Mina, inner: 機密).
  await expect(adding.getByLabel('等級').locator('option')).toHaveText(['公開', '內部', '機密']);
  await expect(adding.getByLabel('等級')).toHaveValue('internal');
  const body = `每週一早上整理待辦 ${tag}`;
  await adding.getByLabel('新記憶內容').fill(body);
  await adding.getByRole('button', { name: '新增' }).click();
  await expect(mina.getByRole('table', { name: '記憶' }).getByRole('row').filter({ hasText: body })).toContainText('我寫的');

  // Loading: rows of placeholders while the list is on its way.
  let release = () => { /* set below */ };
  const held = new Promise<void>(resolve => { release = resolve; });
  await mina.route(listed(agent.id), async route => { await held; await route.continue(); });
  await tabs(mina).getByRole('button', { name: '對話' }).click();
  await tabs(mina).getByRole('button', { name: '記憶' }).click();
  await expect(mina.getByRole('table', { name: '記憶載入中' })).toHaveAttribute('aria-busy', 'true');
  await mina.screenshot({ path: test.info().outputPath('5-loading.png'), fullPage: true });
  release();
  await expect(mina.getByRole('table', { name: '記憶' })).toBeVisible();
  await mina.unrouteAll();

  // Failed: one line and 重試; nothing of the server's text.
  await mina.route(listed(agent.id), route => route.fulfill({ status: 500, json: { error: 'internal' } }));
  await tabs(mina).getByRole('button', { name: '對話' }).click();
  await tabs(mina).getByRole('button', { name: '記憶' }).click();
  const failed = mina.getByRole('alert').filter({ hasText: '記憶載入失敗' });
  await expect(failed).toBeVisible();
  await mina.screenshot({ path: test.info().outputPath('6-error.png'), fullPage: true });
  await mina.unrouteAll();
  await failed.getByRole('button', { name: '重試' }).click();
  await expect(mina.getByRole('table', { name: '記憶' }).getByRole('row').filter({ hasText: body })).toBeVisible();
});

test('someone else\'s Agent: the memory tab is one sentence, with no number', async ({ browser }) => {
  const [alice, mina] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'mina')]);
  const tag = crypto.randomUUID().slice(0, 6);
  const minaId = meView.parse(await (await mina.request.get(agentApiPaths.me)).json()).user_id;
  const room = await alice.request.post('/api/channels', { data: channelCreate.parse({
    name: '記憶權限 ' + tag, visibility: 'private', member_ids: [minaId],
  }) });
  expect(room.status()).toBe(201);
  // Inner, set directly: Alice is the demo's only core member (sole_core), as agents.spec does.
  const created = await alice.request.post('/api/agents', { data: agentCreate.parse({
    name: '團隊助理 ' + tag, kind: 'team', runtime: 'bridge', model: { engine: 'claude', model: '' },
    system_prompt: '本機測試用。', capability: { summary: '本機測試' }, scope: {},
    home_channel_id: channelRecord.parse(await room.json()).id, grants: [], position: 'inner',
  }) });
  expect(created.status(), await created.text()).toBe(201);
  const team = agentDetail.parse(await created.json());

  // The owner reads it (empty); Mina is told no, the same way as for an Agent that does not exist.
  expect(memoryList.parse(await (await alice.request.get(memoryApiPaths.list(team.id))).json()).total).toBe(0);
  const asked: string[] = [];
  mina.on('request', request => { if (new URL(request.url()).pathname === memoryApiPaths.list(team.id)) asked.push(request.url()); });
  await mina.reload();
  await category(mina, '對話');
  await sidebar(mina).getByRole('button', { name: team.name + '（Agent）' }).click();
  await expect(mina.getByRole('heading', { name: '私訊：' + team.name })).toBeVisible();
  // The DM does not count someone else's notes for the button: only the tab asks, and is told no.
  expect(asked).toEqual([]);
  await tabs(mina).getByRole('button', { name: '記憶', exact: true }).click();
  const denied = mina.getByRole('note').filter({ hasText: '只有這個 Agent 的主人看得到它的記憶。' });
  await expect(denied).toBeVisible();
  expect(asked.length).toBeGreaterThan(0);
  await expect(mina.locator('.memory-tab, .memory-totals, .memory-table')).toHaveCount(0);
  await expect(tabs(mina).getByRole('button', { name: '記憶', exact: true })).toBeVisible();
  await mina.screenshot({ path: test.info().outputPath('7-denied.png'), fullPage: true });
});
