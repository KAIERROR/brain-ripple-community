import { expect, test } from '@playwright/test';
import { category, sidebar } from './nav.ts';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { agentApiPaths, staffMessagePage, staffRequestResult, taskList, taskRecord } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail, agentList, agentRecord } from '@brain-ripple/contracts/agents';
import { meView } from '@brain-ripple/contracts/auth';
import { bridgeList, bridgePairResult, bridgePaths, claimResponse, eventsResponse } from '@brain-ripple/contracts/bridge';
import { channelCreate, channelRecord, messagePage } from '@brain-ripple/contracts/chat';
import { serverEvent } from '@brain-ripple/contracts/realtime';

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

async function signIn(browser: Browser, who: 'alice' | 'carol') {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto('/?as=' + who);
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
  return page;
}

const staff = (page: Page) => ({ click: async () => {
  await category(page, 'Agent');
  await page.getByRole('button', { name: /^我的幕僚/ }).click();
} });
const composer = (page: Page) => page.getByRole('textbox', { name: '給幕僚的訊息' });
const taskCard = (page: Page, id: string) => page.locator('[data-task="' + id + '"]');
const live = { timeout: 10_000 };

/** POSTs, waiting out the API's per-person limits when it answers 429 (chat.ts defaultRateLimits: 10 new channels
 * and 30 agent writes a minute). Alice sets up a channel and agents in almost every test here; against the built
 * web app the tests run fast enough to reach the limits. The wait is added to the test's time limit. */
async function postWaiting(page: Page, path: string, data: unknown) {
  for (let waited = 0; ; waited += 2000) {
    const response = await page.request.post(path, { data });
    if (response.status() !== 429 || waited >= 70_000) return response;
    if (waited === 0) test.info().setTimeout(test.info().timeout + 75_000);
    await page.waitForTimeout(2000);
  }
}

async function createAgent(page: Page, name: string, channel?: string, runtime: 'bridge' | 'cloud' = 'bridge',
  hidden?: string) {
  const response = await postWaiting(page, '/api/agents', agentCreate.parse({
    name, kind: channel ? 'team' : 'personal', runtime, model: { engine: 'claude', model: '' },
    system_prompt: '請整理本機測試用的驗收清單。', capability: { summary: '整理驗收清單' }, scope: {},
    ...(channel && { home_channel_id: channel, grants: [], position: 'inner' as const,
      ...(hidden && { excluded: [{ subject: 'user', user_id: hidden }] }) }),
  }));
  expect(response.status()).toBe(201);
  const agent = agentDetail.parse(await response.json());
  if (channel) expect(agent.position).toBe('inner');
  return agent;
}

test('唯一的核心圈：直接設定 Agent 職位和放寬頻道範圍，不用第二人確認', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const carol = await signIn(browser, 'carol');
  const channel = await room(alice, carol);
  const agent = await createAgent(alice, '唯一核心-' + crypto.randomUUID().slice(0, 8), channel.id, 'bridge', channel.carolId);
  const promoted = await alice.request.put('/api/agents/' + agent.id + '/position', { data: { position: 'core' } });
  expect(promoted.status()).toBe(200);
  expect(agentRecord.parse(await promoted.json()).position).toBe('core');
  const scoped = await alice.request.patch('/api/agents/' + agent.id, { data: { channel_scope_id: channel.id } });
  expect(scoped.status()).toBe(200);
  const cleared = await alice.request.patch('/api/agents/' + agent.id, { data: { channel_scope_id: null } });
  expect(cleared.status()).toBe(200);
  expect(agentDetail.parse(await cleared.json()).channel_scope_id ?? null).toBeNull();
});

async function room(alice: Page, carol: Page) {
  const me = await carol.request.get(agentApiPaths.me);
  expect(me.status()).toBe(200);
  const carolId = meView.parse(await me.json()).user_id;
  const name = '產品 ' + crypto.randomUUID().slice(0, 8);
  const response = await postWaiting(alice, '/api/channels', channelCreate.parse({
    name, visibility: 'private', data_level: 'confidential', member_ids: [carolId],
  }));
  expect(response.status()).toBe(201);
  return { ...channelRecord.parse(await response.json()), carolId };
}

async function online(page: Page) {
  await expect.poll(async () => {
    const result = await page.request.get(bridgePaths.pair);
    return bridgeList.parse(await result.json()).items.some(bridge => bridge.online);
  }, live).toBe(true);
}

async function ask(page: Page, agent: { name: string }, body: string, channel?: string, a3 = false) {
  if (!await composer(page).isVisible()) await staff(page).click();
  if (channel) {
    const advanced = page.locator('details.staff-advanced');
    if (!await advanced.evaluate(element => (element as HTMLDetailsElement).open)) await advanced.locator('summary').click();
    await page.getByLabel('背景頻道').selectOption(channel);
  }
  if (a3) {
    await page.route(url => url.pathname === agentApiPaths.staffRequests, async route => {
      const sent = route.request().postDataJSON() as Record<string, unknown>;
      await route.continue({ postData: JSON.stringify({ ...sent, action_level: 'A3' }) });
    }, { times: 1 });
  }
  await composer(page).fill('@' + agent.name);
  await page.getByRole('option', { name: new RegExp('^' + agent.name) }).click();
  await composer(page).pressSequentially(body);
  const waiting = page.waitForResponse(response => new URL(response.url()).pathname === agentApiPaths.staffRequests
    && response.request().method() === 'POST');
  await page.getByRole('button', { name: '送出', exact: true }).click();
  const response = await waiting;
  expect(response.status()).toBe(201);
  const { task } = staffRequestResult.parse(await response.json());
  if (!task) throw new Error('預期幕僚回傳已建立的工作');
  return task;
}

test('幕僚派工：頻道即時顯示派工與結果，幕僚回報完成', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const carol = await signIn(browser, 'carol');
  await online(alice);
  const channel = await room(alice, carol);
  const agent = await createAgent(alice, '產品經理-' + crypto.randomUUID().slice(0, 8), channel.id, 'bridge', channel.carolId);
  await alice.reload();
  const observer = await alice.context().newPage();
  await observer.goto('/#/channel/' + channel.id);
  await expect(observer.getByRole('heading', { name: '# ' + channel.name })).toBeVisible();
  const task = await ask(alice, agent, '整理 S3 驗收清單', channel.id);
  await expect(taskCard(alice, task.id).first()).toBeVisible(live);
  await expect(observer.locator('.agent-summary')).toHaveCount(2, live);
  await expect(observer.locator('.agent-summary').last()).toContainText('完成', live);
  await expect(alice.getByRole('list', { name: '幕僚對話' }).getByText(/完成了/).last()).toBeVisible(live);
  const done = await alice.request.get(agentApiPaths.task(task.id));
  const record = taskRecord.parse(await done.json());
  expect(record.status).toBe('succeeded');
  expect(record.handoff.data_level).toBe('confidential');
  expect(record.executor.account).toBe('personal');
});

test('Carol 的選單、頻道歷史與即時訊息都不揭露無權使用的 Agent', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const carol = await signIn(browser, 'carol');
  await online(alice);
  const channel = await room(alice, carol);
  const agent = await createAgent(alice, '產品經理-' + crypto.randomUUID().slice(0, 8), channel.id, 'bridge', channel.carolId);
  const visibleAgents = await carol.request.get('/api/agents');
  expect(agentList.parse(await visibleAgents.json()).items.map(item => item.id)).not.toContain(agent.id);
  await staff(carol).click();
  await composer(carol).fill('@產品經理');
  await expect(carol.getByRole('option', { name: /產品經理/ })).toHaveCount(0);
  const own = await createAgent(carol, '自己的-' + crypto.randomUUID().slice(0, 8));
  await carol.reload();
  await category(carol, 'Agent');
  await expect(sidebar(carol).locator('.agent-line', { hasText: own.name })).toBeVisible(live);
  const companyGroup = sidebar(carol).locator('section[data-section="folder"]', { hasText: '公司 Agent' });
  await expect(companyGroup).toHaveCount(1);
  await expect(companyGroup.locator('.agent-line')).toHaveCount(0);
  await expect(sidebar(carol).getByText(agent.name)).toHaveCount(0);

  const liveSummaries: string[] = [];
  carol.on('websocket', socket => {
    socket.on('framereceived', frame => {
      const event = serverEvent.safeParse(JSON.parse(String(frame.payload)) as unknown);
      if (event.success && event.data.type === 'message.created'
        && event.data.message.channel_id === channel.id && event.data.message.kind === 'agent_summary') {
        liveSummaries.push(String(frame.payload));
      }
    });
  });
  await carol.goto('/?as=carol#/channel/' + channel.id);
  await carol.reload();
  await expect(carol.getByRole('heading', { name: '# ' + channel.name })).toBeVisible();
  await alice.reload();
  await ask(alice, agent, '整理內部清單 ' + agent.name, channel.id);
  const summaries = carol.locator('.agent-summary');
  await expect(summaries).toHaveCount(2, live);
  await expect.poll(() => liveSummaries.length, live).toBe(2);
  const history = await carol.request.get('/api/channels/' + channel.id + '/messages');
  const stored = messagePage.parse(await history.json()).items.filter(message => message.kind === 'agent_summary');
  expect(stored).toHaveLength(2);
  expect(stored.every(message => message.via_agent_id === null)).toBe(true);
  expect(stored.every(message => message.origin === 'staff')).toBe(true);
  await expect(summaries.first().locator('.meta strong')).toHaveText(/^\S.* 的幕僚$/);
  // Carol only gets the general status line, never the rich summary written for authorized readers.
  await expect(summaries.first()).toContainText('的幕僚已分派一項工作。');
  await expect(summaries.last()).toContainText('的幕僚分派的工作完成。', live);
  for (const content of [...liveSummaries, JSON.stringify(stored), await summaries.allTextContents()].flat()) {
    expect(content).not.toContain(agent.name);
    expect(content).not.toContain(agent.id);
  }
});

test('A3 核准後完成，拒絕後取消', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  await online(alice);
  const agent = await createAgent(alice, '核准-' + crypto.randomUUID().slice(0, 8));
  await alice.reload();
  for (const decision of ['核准', '拒絕']) {
    const task = await ask(alice, agent, '[A3] 驗收 ' + decision, undefined, true);
    const card = alice.getByRole('article', { name: /^核准卡：/ });
    await card.getByRole('button', { name: decision, exact: true }).click({ timeout: 10_000 });
    await expect(card).toHaveCount(0, live);
    await expect(taskCard(alice, task.id).first()).toHaveClass(
      decision === '核准' ? /status-succeeded/ : /status-cancelled/, live,
    );
  }
});

test('取消或停止後，另一個分頁的核准卡即時消失', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  await online(alice);
  const agent = await createAgent(alice, '核准卡-' + crypto.randomUUID().slice(0, 8));
  await alice.reload();
  const other = await alice.context().newPage();
  await other.goto('/');
  await expect(other.getByText('Bell Tech', { exact: true })).toBeVisible();
  const cards = (page: Page) => page.getByRole('article', { name: /^核准卡：/ });

  const cancelled = await ask(alice, agent, '[A3] 取消後收卡', undefined, true);
  await expect(cards(other)).toHaveCount(1, live);
  await taskCard(alice, cancelled.id).first().getByRole('button', { name: '取消工作', exact: true }).click();
  await expect(cards(other)).toHaveCount(0, live);
  await expect(cards(alice)).toHaveCount(0, live);

  await ask(alice, agent, '[A3] 停止後收卡', undefined, true);
  await expect(cards(other)).toHaveCount(1, live);
  await alice.getByRole('button', { name: '停止 Agent 工作' }).click();
  await alice.getByRole('button', { name: /^停我的/ }).click();
  await expect(cards(other)).toHaveCount(0, live);
  await expect(cards(alice)).toHaveCount(0, live);
});

test('停止：三個執行中的工作在十秒內停止', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  await online(alice);
  const agent = await createAgent(alice, '停止-' + crypto.randomUUID().slice(0, 8));
  await alice.reload();
  const tasks = [];
  for (const number of [1, 2, 3]) tasks.push(await ask(alice, agent, '[慢] 工作 ' + String(number)));
  await Promise.all(tasks.map(task => expect(taskCard(alice, task.id).first()).toHaveClass(/status-running/, live)));
  await alice.getByRole('button', { name: '停止 Agent 工作' }).click();
  const started = Date.now();
  await alice.getByRole('button', { name: /^停我的/ }).click();
  await expect(alice.getByText('已停止 3 件', { exact: true })).toBeVisible(live);
  await Promise.all(tasks.map(task => expect(taskCard(alice, task.id).first()).toHaveClass(/status-stopped/, live)));
  expect(Date.now() - started).toBeLessThan(10_000);
});

test('停全公司要三次點擊：選單不預選它，問句帶件數，取消、Esc、點外面都不會停', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  await online(alice);
  const agent = await createAgent(alice, '全停-' + crypto.randomUUID().slice(0, 8));
  await alice.reload();
  const task = await ask(alice, agent, '[慢] 等著被停');
  await expect(taskCard(alice, task.id).first()).toHaveClass(/status-running/, live);
  let sent = 0;
  alice.on('request', request => { if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/stop') sent += 1; });
  const stop = alice.getByRole('button', { name: '停止 Agent 工作' });
  const menu = alice.getByRole('dialog', { name: '要停哪些 Agent 工作？' });
  const question = alice.getByRole('alertdialog', { name: /^確定停止全公司約 [1-9]\d* 件執行中的工作？$/ });

  await stop.click();
  await expect(menu.getByRole('button', { name: /^停我的/ })).toBeFocused();
  await alice.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(stop).toBeFocused();
  for (const leave of [
    () => alice.keyboard.press('Escape'),
    () => question.getByRole('button', { name: '取消' }).click(),
    () => alice.getByRole('heading', { level: 1 }).click(),
    // 「取消」 has the keyboard, so an Enter pressed without reading cancels.
    () => alice.keyboard.press('Enter'),
  ]) {
    await stop.click();
    await menu.getByRole('button', { name: /^停全公司/ }).click();
    await expect(question).toBeVisible();
    await expect(question.getByRole('button', { name: '取消' })).toBeFocused();
    await leave();
    await expect(question).toHaveCount(0);
  }
  expect(sent).toBe(0);
  await expect(taskCard(alice, task.id).first()).toHaveClass(/status-running/);

  await stop.click();
  await menu.getByRole('button', { name: /^停全公司/ }).click();
  await expect(question).toBeVisible();
  // A press in the first half second of the question does not count.
  await alice.waitForTimeout(700);
  await question.getByRole('button', { name: '確定停全公司' }).click();
  await expect(alice.getByRole('status').filter({ hasText: /^已停止 [1-9]\d* 件$/ })).toBeVisible(live);
  await expect(taskCard(alice, task.id).first()).toHaveClass(/status-stopped/, live);
  expect(sent).toBe(1);
});

/** 「停止」, 「停全公司」: the question is open. `/api/stop` is answered here, so no work of the other tests stops. */
async function askEveryone(page: Page) {
  const sent: string[] = [];
  await page.route('**/api/stop', async route => {
    sent.push(route.request().method());
    await route.fulfill({ json: { stopped_task_ids: [], deadline_at: new Date().toISOString() } });
  });
  await page.getByRole('button', { name: '停止 Agent 工作' }).click();
  await page.getByRole('dialog', { name: '要停哪些 Agent 工作？' }).getByRole('button', { name: /^停全公司/ }).click();
  const question = page.getByRole('alertdialog', { name: /^確定停止全公司/ });
  return { question, confirm: question.getByRole('button', { name: '確定停全公司' }), sent };
}

test('停全公司的件數讀不到時照實說，不寫成 0 件，仍然可以停止', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  await alice.route('**' + agentApiPaths.stopCount, route => route.abort());
  const { question, confirm, sent } = await askEveryone(alice);
  await expect(question).toContainText('現在讀不到件數，仍然可以停止。');
  await expect(question).not.toContainText(/\d/);
  await alice.waitForTimeout(700);
  await confirm.click();
  await expect(alice.getByRole('status').filter({ hasText: '已停止 0 件' })).toBeVisible();
  expect(sent).toEqual(['POST']);
});

test('件數讀到、問句變長的那一刻按下去不算，等一下再按才算', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  let answer: () => void = () => undefined;
  const held = new Promise<void>(resolve => { answer = resolve; });
  await alice.route('**' + agentApiPaths.stopCount, async route => {
    await held;
    await route.fulfill({ json: { count: 4 } });
  });
  const { question, confirm, sent } = await askEveryone(alice);
  await expect(question).toContainText('正在讀取件數');
  await alice.waitForTimeout(700);
  // Presses the button in the moment the number appears, as a finger already on its way would.
  await question.evaluate(panel => {
    new MutationObserver((_, observer) => {
      if (!panel.textContent.includes('約 4 件')) return;
      observer.disconnect();
      const button = panel.querySelector('button');
      button?.click();
      document.body.dataset['pressed'] = button?.textContent ?? '';
    }).observe(panel, { subtree: true, childList: true, characterData: true });
  });
  answer();
  await expect(alice.locator('body')).toHaveAttribute('data-pressed', '確定停全公司');
  await alice.waitForTimeout(700);
  expect(sent).toEqual([]);
  await confirm.click();
  await expect(alice.getByRole('status').filter({ hasText: '已停止 0 件' })).toBeVisible();
  expect(sent).toEqual(['POST']);
});

const ring = (page: Page, says: string) => page.getByRole('button', { name: new RegExp('^你的執行中工作：' + says) });

test('我的執行中件數還在讀取時，件數環照樣顯示', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  await alice.route(url => url.pathname === agentApiPaths.tasks, () => undefined);
  await alice.reload();
  await expect(ring(alice, '件數讀取中')).toBeVisible();
});

test('我的執行中件數讀不到時，件數環照樣顯示', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  await alice.route(url => url.pathname === agentApiPaths.tasks, route => route.abort());
  await alice.reload();
  await expect(ring(alice, '件數讀不到')).toBeVisible();
});

test('對幕僚說的動作等級：調低直接套用，放寬要先按確認，確認前維持舊的', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  await staff(alice).click();
  await alice.locator('details.staff-advanced summary').click();
  const level = alice.getByRole('combobox', { name: '動作等級' });
  const question = alice.getByRole('alertdialog', { name: '確認放寬動作上限' });
  await level.selectOption('A0');
  await expect(level).toHaveValue('A0');
  await expect(question).toHaveCount(0);
  for (const wider of ['A1', '']) {
    await level.selectOption(wider);
    await expect(question).toBeVisible();
    await expect(level).toHaveValue('A0');
    await question.getByRole('button', { name: '取消' }).click();
    await expect(question).toHaveCount(0);
    await expect(level).toHaveValue('A0');
  }
  await level.selectOption('A1');
  await question.getByRole('button', { name: '確定放寬' }).click();
  await expect(level).toHaveValue('A1');
});

test('Carol 自己的 Bridge 離線時，首頁顯示等待中', async ({ browser }) => {
  const carol = await signIn(browser, 'carol');
  const response = await carol.request.get(bridgePaths.pair);
  expect(bridgeList.parse(await response.json()).items.some(bridge => bridge.online)).toBe(false);
  const agent = await createAgent(carol, '離線-' + crypto.randomUUID().slice(0, 8));
  await carol.reload();
  const task = await ask(carol, agent, '整理待辦');
  await sidebar(carol).getByRole('button', { name: '首頁', exact: true }).click();
  await expect(taskCard(carol, task.id)).toContainText('等待中：你的電腦（Brain Bridge）離線', live);
});

const mentionToken = (agent: { name: string; id: string }) => `@[${agent.name}](${agent.id})`;
const labeled = (name: string) => `${name}-${crypto.randomUUID().slice(0, 8)}`;

async function requestMessages(page: Page, requestId: string) {
  const response = await page.request.get(agentApiPaths.staffMessages);
  expect(response.status()).toBe(200);
  return staffMessagePage.parse(await response.json()).items
    .filter(message => message.role === 'staff' && message.request_id === requestId);
}

// Exactly one summary for this request on the server, and that very message on screen. Scoped by id, so older
// summaries from reruns on the same demo database do not count.
async function summaryOn(page: Page, requestId: string, count: number) {
  await expect.poll(async () => (await requestMessages(page, requestId)).filter(item => item.body.startsWith('這次交辦的 ')).length, live).toBe(1);
  const summary = (await requestMessages(page, requestId)).find(item => item.body.startsWith('這次交辦的 '));
  const item = page.locator('[data-id="' + (summary?.id ?? '') + '"]');
  await expect(item.getByText(new RegExp('^這次交辦的 ' + String(count) + ' 項工作都結束了'))).toBeVisible(live);
  return item.getByRole('list', { name: '各 Agent 結果' }).getByRole('listitem');
}

test('① 一則幕僚訊息顯示三張工作卡，完成後只顯示一則彙整', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const targets = await Promise.all(['研究', '設計', '開發'].map(name => createAgent(alice, labeled(name), undefined, 'cloud')));
  await staff(alice).click();
  await composer(alice).fill(targets.map(mentionToken).join(' ') + ' 整理驗收');
  const waiting = alice.waitForResponse(response => new URL(response.url()).pathname === agentApiPaths.staffRequests
    && response.request().method() === 'POST');
  await alice.getByRole('button', { name: '送出', exact: true }).click();
  const response = await waiting;
  expect(response.status()).toBe(201);
  const result = staffRequestResult.parse(await response.json());
  expect(result.tasks).toHaveLength(3);
  for (const task of result.tasks) await expect(taskCard(alice, task.id).first()).toHaveClass(/status-succeeded/, live);
  const requestId = result.message.request_id ?? '';
  const lines = await summaryOn(alice, requestId, 3);
  // The three cards sit together under Alice's own message; the summary reads one line per Agent.
  const group = alice.locator('[data-request="' + requestId + '"]');
  await expect(group).toHaveCount(1);
  await expect(group.locator('[data-task]')).toHaveCount(3);
  for (const task of result.tasks) await expect(group.locator('[data-task="' + task.id + '"]')).toHaveCount(1);
  await expect(group.getByRole('button', { name: '全部取消' })).toHaveCount(0);
  await expect(lines).toHaveCount(3, live);
  for (const target of targets) {
    await expect(lines.filter({ has: alice.getByText(target.name, { exact: true }) }).locator('.summary-status')).toHaveText('完成');
  }
});

test('② Carol 交辦三個 Agent 時只收到兩筆工作及匿名拒絕', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const carol = await signIn(browser, 'carol');
  const hidden = await createAgent(alice, labeled('僅 Alice 可讀'));
  const [organizer, researcher] = await Promise.all([
    createAgent(carol, labeled('整理'), undefined, 'cloud'),
    createAgent(carol, labeled('研究'), undefined, 'cloud'),
  ]);
  await staff(carol).click();
  // Submit the hidden token through the signed-in request path since the picker correctly does not show it.
  const response = await carol.request.post(agentApiPaths.staffRequests, {
    data: { body: [organizer, hidden, researcher].map(mentionToken).join(' ') + ' 整理驗收' },
  });
  expect(response.status()).toBe(201);
  const result = staffRequestResult.parse(await response.json());
  expect(result.tasks.map(task => task.agent_id)).toEqual([organizer.id, researcher.id]);
  for (const task of result.tasks) await expect(taskCard(carol, task.id).first()).toBeVisible(live);
  const refusal = (await requestMessages(carol, result.message.request_id ?? '')).find(item => item.body.startsWith('有 1 個 Agent'));
  expect(refusal?.body).toBe('有 1 個 Agent 找不到或你沒有使用權限，沒有分派。');
  await expect(carol.locator('[data-id="' + (refusal?.id ?? '') + '"]')).toBeVisible(live);
  const replies = JSON.stringify(await requestMessages(carol, result.message.request_id ?? ''));
  expect(replies).not.toContain(hidden.name);
  expect(replies).not.toContain(hidden.id);
  // On screen: two cards in one group, a two-line summary, and nothing that names the hidden Agent.
  const group = carol.locator('[data-request="' + (result.message.request_id ?? '') + '"]');
  await expect(group.locator('[data-task]')).toHaveCount(2);
  await expect(await summaryOn(carol, result.message.request_id ?? '', 2)).toHaveCount(2, live);
  // Carol's own message keeps the token she typed; everything the 幕僚 and the cards show must not name it.
  const conversation = (await carol.getByRole('list', { name: '幕僚對話' }).locator('.staff-staff, [data-task]').allInnerTexts()).join('\n');
  expect(conversation).not.toContain(hidden.name);
  expect(conversation).not.toContain(hidden.id);
});

test('⑦ 取消父工作會取消子工作，其他工作保留直到逐筆取消', async ({ browser }) => {
  const carol = await signIn(browser, 'carol');
  const [parentAgent, siblingAgent, childAgent] = await Promise.all([
    createAgent(carol, labeled('父工作')),
    createAgent(carol, labeled('另一筆工作')),
    createAgent(carol, labeled('子工作')),
  ]);
  // Earlier cases leave Carol's Bridge work waiting; clear it so the new Bridge only claims this request.
  const leftovers = await carol.request.get(agentApiPaths.tasks, { params: { state: 'open' } });
  expect(leftovers.status()).toBe(200);
  for (const task of taskList.parse(await leftovers.json()).items) {
    const cancelled = await carol.request.post(agentApiPaths.cancelTask(task.id));
    expect([200, 409]).toContain(cancelled.status());
  }
  const pairResponse = await carol.request.post(bridgePaths.pair, { data: { device_name: labeled('驗收 Bridge') } });
  expect(pairResponse.status()).toBe(201);
  const paired = bridgePairResult.parse(await pairResponse.json());
  const headers = { Authorization: 'Bearer ' + paired.token };
  try {
    const heartbeat = await carol.request.post(bridgePaths.heartbeat, {
      headers, data: { accounts: [{ engine: 'claude', account: 'personal', models: ['sonnet'] }], running_task_ids: [] },
    });
    expect(heartbeat.status()).toBe(200);
    await staff(carol).click();
    const started = await carol.request.post(agentApiPaths.staffRequests, {
      data: { body: [parentAgent, siblingAgent].map(mentionToken).join(' ') + ' 測試取消' },
    });
    expect(started.status()).toBe(201);
    const { tasks, message } = staffRequestResult.parse(await started.json());
    const [parent, sibling] = tasks;
    if (!parent || !sibling || !message.request_id) throw new Error('預期兩筆工作共用同一則請求');
    const claimOne = async () => {
      const claim = await carol.request.post(bridgePaths.claim, { headers, data: {} });
      expect(claim.status()).toBe(200);
      return claimResponse.parse(await claim.json()).task?.task_id;
    };
    const claimedIds = [await claimOne(), await claimOne()];
    expect(claimedIds.sort()).toEqual(tasks.map(task => task.id).sort());
    const event = await carol.request.post(bridgePaths.events(parent.id), {
      headers, data: { events: [{ type: 'handoff_request', to_agent_id: childAgent.id, title: '子工作', instructions: '測試', action_level: 'A0' }] },
    });
    expect(event.status()).toBe(200);
    const childId = eventsResponse.parse(await event.json()).results[0]?.task_id;
    if (!childId) throw new Error('預期父工作建立子工作');
    await taskCard(carol, parent.id).first().getByRole('button', { name: '取消工作' }).click();
    await expect(taskCard(carol, parent.id).first()).toHaveClass(/status-cancelled/, live);
    const childResponse = await carol.request.get(agentApiPaths.task(childId));
    expect(taskRecord.parse(await childResponse.json()).status).toBe('cancelled');
    const openResponse = await carol.request.get(agentApiPaths.tasks, { params: { request_id: message.request_id, state: 'open' } });
    expect(taskList.parse(await openResponse.json()).items.map(task => task.id)).toEqual([sibling.id]);
    await taskCard(carol, sibling.id).first().getByRole('button', { name: '取消工作' }).click();
    await summaryOn(carol, message.request_id, 3);
    const finalResponse = await carol.request.get(agentApiPaths.tasks, { params: { request_id: message.request_id, state: 'final' } });
    expect(taskList.parse(await finalResponse.json()).items.map(task => task.status)).toEqual(['cancelled', 'cancelled', 'cancelled']);
  } finally {
    await carol.request.delete(bridgePaths.pair + '/' + paired.bridge.id);
  }
});

test('⑦ 全部取消：同一則請求連同子工作全部結束，首頁依請求分組，彙整只發一次', async ({ browser }) => {
  const carol = await signIn(browser, 'carol');
  const [first, second, child] = await Promise.all([
    createAgent(carol, labeled('全部取消一')), createAgent(carol, labeled('全部取消二')), createAgent(carol, labeled('全部取消子')),
  ]);
  const leftovers = await carol.request.get(agentApiPaths.tasks, { params: { state: 'open' } });
  for (const task of taskList.parse(await leftovers.json()).items) {
    expect([200, 409]).toContain((await carol.request.post(agentApiPaths.cancelTask(task.id))).status());
  }
  const pairResponse = await carol.request.post(bridgePaths.pair, { data: { device_name: labeled('全部取消 Bridge') } });
  expect(pairResponse.status()).toBe(201);
  const paired = bridgePairResult.parse(await pairResponse.json());
  const headers = { Authorization: 'Bearer ' + paired.token };
  try {
    const heartbeat = await carol.request.post(bridgePaths.heartbeat, {
      headers, data: { accounts: [{ engine: 'claude', account: 'personal', models: ['sonnet'] }], running_task_ids: [] },
    });
    expect(heartbeat.status()).toBe(200);
    await carol.reload();
    await staff(carol).click();
    const started = await carol.request.post(agentApiPaths.staffRequests, {
      data: { body: [first, second].map(mentionToken).join(' ') + ' 全部取消驗收' },
    });
    expect(started.status()).toBe(201);
    const { tasks, message } = staffRequestResult.parse(await started.json());
    const [parent] = tasks;
    const requestId = message.request_id ?? '';
    if (!parent || tasks.length !== 2 || !requestId) throw new Error('預期兩筆工作共用同一則請求');
    const claimed: (string | undefined)[] = [];
    while (claimed.length < tasks.length) {
      const claim = await carol.request.post(bridgePaths.claim, { headers, data: {} });
      expect(claim.status()).toBe(200);
      claimed.push(claimResponse.parse(await claim.json()).task?.task_id);
    }
    expect(claimed.sort()).toEqual(tasks.map(task => task.id).sort());
    const event = await carol.request.post(bridgePaths.events(parent.id), {
      headers, data: { events: [{ type: 'handoff_request', to_agent_id: child.id, title: '子工作', instructions: '測試', action_level: 'A0' }] },
    });
    expect(event.status()).toBe(200);
    const childId = eventsResponse.parse(await event.json()).results[0]?.task_id;
    if (!childId) throw new Error('預期父工作建立子工作');
    const allIds = [...tasks.map(task => task.id), childId];

    // Home groups the three open tasks of this request together.
    await sidebar(carol).getByRole('button', { name: '首頁', exact: true }).click();
    const homeGroup = carol.getByRole('region', { name: 'Agent 工作' }).locator('[data-request="' + requestId + '"]');
    await expect(homeGroup.locator('[data-task]')).toHaveCount(3, live);
    await expect(homeGroup).toContainText('同一則請求 · 3 項工作');

    // 全部取消 from the 幕僚 conversation. Cancelling the parent also ends the child, so its own call answers
    // 409; that must pass quietly.
    await staff(carol).click();
    const group = carol.getByRole('list', { name: '幕僚對話' }).locator('[data-request="' + requestId + '"]');
    await expect(group.locator('[data-task]')).toHaveCount(3, live);
    const conflicts: number[] = [];
    carol.on('response', response => {
      if (/\/api\/tasks\/[^/]+\/cancel$/.test(new URL(response.url()).pathname)) conflicts.push(response.status());
    });
    await group.getByRole('button', { name: '全部取消' }).click();
    for (const id of allIds) await expect(group.locator('[data-task="' + id + '"]')).toHaveClass(/status-cancelled/, live);
    await expect(group.getByRole('button', { name: '全部取消' })).toHaveCount(0);
    await expect(carol.getByRole('alert')).toHaveCount(0);
    expect(conflicts.every(status => status === 200 || status === 409)).toBe(true);
    const finalResponse = await carol.request.get(agentApiPaths.tasks, { params: { request_id: requestId, state: 'final' } });
    expect(taskList.parse(await finalResponse.json()).items.map(task => task.status)).toEqual(['cancelled', 'cancelled', 'cancelled']);
    const summaryLines = await summaryOn(carol, requestId, 3);
    await expect(summaryLines).toHaveCount(3, live);
    await expect(summaryLines.filter({ hasText: '已取消' })).toHaveCount(3);
    await sidebar(carol).getByRole('button', { name: '首頁', exact: true }).click();
    await expect(carol.locator('[data-request="' + requestId + '"]')).toHaveCount(0);
  } finally {
    await carol.request.delete(bridgePaths.pair + '/' + paired.bridge.id);
  }
});

test('頻道 @Agent：在原主題收到結果，工作從提問人直接派出', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const carol = await signIn(browser, 'carol');
  await online(alice);
  const channel = await room(alice, carol);
  const agent = await createAgent(alice, '頻道助理-' + crypto.randomUUID().slice(0, 8), channel.id, 'bridge', channel.carolId);
  await alice.goto('/#/channel/' + channel.id);
  await alice.reload();
  await expect(alice.getByRole('textbox', { name: '主題', exact: true })).toBeVisible();
  const thread = alice.getByRole('list', { name: '訊息', exact: true });
  const input = alice.getByRole('textbox', { name: '訊息', exact: true });
  await alice.getByRole('textbox', { name: '主題', exact: true }).fill('直接提問');
  await input.fill('@' + agent.name);
  await expect(alice.getByRole('option', { name: new RegExp('^' + agent.name) }).locator('.agent-avatar')).toHaveAttribute('aria-hidden', 'true');
  await alice.getByRole('option', { name: new RegExp('^' + agent.name) }).click();
  await input.pressSequentially('整理直接提問的結果');
  test.info().setTimeout(test.info().timeout + 30_000);
  const sent = alice.waitForResponse(response => response.request().method() === 'POST'
    && new URL(response.url()).pathname === '/api/channels/' + channel.id + '/messages', { timeout: 30_000 });
  await alice.getByRole('button', { name: '送出', exact: true }).click();
  expect((await sent).status()).toBe(201);
  await expect(thread.locator('.agent-summary')).toHaveCount(1, live);
  await expect(thread.locator('.agent-summary')).toContainText('整理直接提問的結果');
  const messages = await alice.request.get('/api/channels/' + channel.id + '/messages?topic=直接提問');
  const page = messagePage.parse(await messages.json());
  expect(page.items.map(item => item.kind)).toEqual(['user', 'agent_summary']);
  expect(page.items[1]?.origin).toBe('direct');
  await expect(thread.locator('.agent-summary .meta strong')).toHaveText(new RegExp('^\\S.* 直接交辦 · ' + agent.name + '$'));
  await expect(thread.locator('.agent-summary .meta strong .agent-avatar')).not.toHaveClass(/av-moving/);
  await expect(thread.locator('.agent-summary .meta .agent-badge')).toHaveText('Agent');
  const tasks = taskList.parse(await (await alice.request.get(agentApiPaths.tasks + '?agent_id=' + agent.id)).json());
  const handoff = tasks.items[0]?.handoff;
  expect(handoff?.hop).toBe(1);
  expect(handoff?.entry).toMatchObject({ kind: 'channel', topic: '直接提問', message_id: page.items[0]?.id });
  await carol.goto('/#/channel/' + channel.id);
  await expect(carol.locator('.agent-summary')).toContainText('交辦的工作完成');
  await expect(carol.locator('.agent-summary')).not.toContainText(agent.name);
});

test('全形＠：頻道選單只列公司 Agent，幕僚選單照舊列出個人 Agent', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const carol = await signIn(browser, 'carol');
  const channel = await room(alice, carol);
  const tag = '全形' + crypto.randomUUID().slice(0, 8);
  const team = await createAgent(alice, tag + '公司', channel.id, 'bridge', channel.carolId);
  const personal = await createAgent(alice, tag + '個人');
  await alice.goto('/#/channel/' + channel.id);
  await alice.reload();
  const input = alice.getByRole('textbox', { name: '訊息', exact: true });
  // Chinese IMEs type the full-width ＠, often right after a CJK word with no space.
  await input.fill('請＠' + tag);
  await expect(alice.getByRole('option', { name: new RegExp('^' + team.name) })).toBeVisible();
  await expect(alice.getByRole('option', { name: new RegExp('^' + personal.name) })).toHaveCount(0);
  await alice.getByRole('option', { name: new RegExp('^' + team.name) }).click();
  // The rich input shows the pick as a mention chip; it is sent as @[name](id) (rich-input docToText).
  await expect(input).toContainText('請@' + team.name);
  await expect(input.locator('.mention')).toHaveAttribute('data-id', team.id);

  await staff(alice).click();
  await composer(alice).fill('＠' + tag);
  await expect(alice.getByRole('option', { name: new RegExp('^' + team.name) })).toBeVisible();
  await expect(alice.getByRole('option', { name: new RegExp('^' + personal.name) })).toBeVisible();
});

test('頻道 @ 自己的幕僚：選單列「我的幕僚」，原主題出現「的幕僚已回覆。」；別人的幕僚不列', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const carol = await signIn(browser, 'carol');
  await online(alice);
  const channel = await room(alice, carol);
  const tag = '幕僚' + crypto.randomUUID().slice(0, 8);
  // A company Agent the 幕僚 can hand the work to (its capability matches the request).
  await createAgent(alice, tag + '驗收助理', channel.id, 'bridge', channel.carolId);
  const mine = agentList.parse(await (await alice.request.get('/api/agents')).json()).items
    .find(agent => agent.kind === 'staff');
  expect(mine).toBeDefined();
  if (!mine) return;
  await alice.goto('/#/channel/' + channel.id);
  await alice.reload();
  const topic = '問幕僚 ' + tag;
  await alice.getByRole('textbox', { name: '主題', exact: true }).fill(topic);
  const input = alice.getByRole('textbox', { name: '訊息', exact: true });
  // Alice's menu says 「我的幕僚」; the message she sends says 「幕僚」.
  await input.fill('@我的幕僚');
  const option = alice.getByRole('option', { name: /^我的幕僚\s*可交辦$/ });
  await expect(option).toHaveCount(1);
  await option.click();
  await expect(input.locator('.mention')).toHaveAttribute('data-id', mine.id);
  await expect(input.locator('.mention')).toHaveText('@幕僚');
  await input.pressSequentially('請整理驗收清單');
  test.info().setTimeout(test.info().timeout + 30_000);
  const sent = alice.waitForResponse(response => response.request().method() === 'POST'
    && new URL(response.url()).pathname === '/api/channels/' + channel.id + '/messages', { timeout: 30_000 });
  await alice.getByRole('button', { name: '送出', exact: true }).click();
  expect((await sent).status()).toBe(201);
  await expect.poll(async () => messagePage.parse(await (await carol.request.get('/api/channels/' + channel.id
    + '/messages?topic=' + encodeURIComponent(topic))).json()).items.map(item => item.body), live)
    .toContainEqual(expect.stringMatching(/^\S.* 的幕僚已回覆。$/));
  await carol.goto('/#/channel/' + channel.id + '/' + encodeURIComponent(topic));
  await expect(carol.locator('.agent-summary').filter({ hasText: '的幕僚已回覆。' })).toHaveCount(1, live);
  // Carol reads Alice's message: the server hides an Agent she cannot see, so 「@Agent」, never 「@我的幕僚」.
  await expect(carol.locator('.message').filter({ hasText: /@Agent\s*請整理驗收清單/ })).toHaveCount(1);
  await expect(carol.getByText('@我的幕僚')).toHaveCount(0);

  // Carol's channel menu offers her own 幕僚 (the names match), never Alice's.
  const hers = agentList.parse(await (await carol.request.get('/api/agents')).json()).items.find(agent => agent.kind === 'staff');
  expect(hers).toBeDefined();
  if (!hers) return;
  const carolInput = carol.getByRole('textbox', { name: '訊息', exact: true });
  await carolInput.fill('@我的幕僚');
  await expect(carol.getByRole('option').filter({ hasText: '我的幕僚' })).toHaveCount(1);
  // By keyboard this time: the same name is written.
  await carolInput.press('Enter');
  await expect(carolInput.locator('.mention')).toHaveAttribute('data-id', hers.id);
  await expect(carolInput.locator('.mention')).toHaveText('@幕僚');
  expect(hers.id).not.toBe(mine.id);
});

test('私訊的 @ 只列這則私訊的成員，找不到時提示到頻道', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  await category(alice, '訊息');
  await sidebar(alice).getByRole('button', { name: '＋新私訊' }).click();
  await alice.getByRole('button', { name: '傳私訊給 Bob' }).click();
  await expect(alice).toHaveURL(/#\/dm\/dm_/);
  const input = alice.getByRole('textbox', { name: '訊息', exact: true });
  await input.fill('＠');
  await expect(alice.getByRole('option')).toHaveText(['Bob']);
  await input.fill('請@Carol');
  await expect(alice.getByRole('option')).toHaveCount(0);
  await expect(alice.getByRole('status').filter({ hasText: '要找私訊外的人，請到頻道 @ 對方' })).toBeVisible();
});

function countPosts(page: Page, path: RegExp) {
  const posts: string[] = [];
  page.on('request', request => { if (request.method() === 'POST' && path.test(new URL(request.url()).pathname)) posts.push(request.url()); });
  return posts;
}

async function holdPost(page: Page, path: string, ms: number) {
  await page.route('**' + path, async route => {
    if (route.request().method() !== 'POST') { await route.fallback(); return; }
    await new Promise(resolve => setTimeout(resolve, ms));
    await route.continue();
  }, { times: 1 });
}

test('(a) 主題頁改主題名稱後送出：輸入框清空，再按 Enter 不重送', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const carol = await signIn(browser, 'carol');
  const channel = await room(alice, carol);
  expect((await postWaiting(alice, '/api/channels/' + channel.id + '/messages', { topic: '舊主題', body: '舊主題的第一則' })).status()).toBe(201);
  await alice.goto('/#/channel/' + channel.id + '/' + encodeURIComponent('舊主題'));
  await alice.reload();
  const posts = countPosts(alice, /\/api\/channels\/[^/]+\/messages$/);
  const input = alice.getByRole('textbox', { name: '訊息', exact: true });
  await alice.getByRole('textbox', { name: '主題', exact: true }).fill('新主題');
  const text = '改主題後送出 ' + crypto.randomUUID().slice(0, 8);
  await input.fill(text);
  await input.press('Enter');
  await expect.poll(() => decodeURIComponent(new URL(alice.url()).hash)).toContain('/新主題');
  await expect(alice.getByRole('list', { name: '訊息', exact: true }).getByText(text)).toBeVisible(live);
  await expect(input).toHaveText('');
  await input.press('Enter');
  await alice.waitForTimeout(500);
  expect(posts).toHaveLength(1);
  const page = messagePage.parse(await (await alice.request.get('/api/channels/' + channel.id + '/messages')).json());
  expect(page.items.filter(item => item.body === text)).toHaveLength(1);
});

test('(b) 頻道送出中切到首頁再切回：輸入框清空，只有 1 則；送出失敗時文字還在', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const carol = await signIn(browser, 'carol');
  // One channel only: channel and DM creation share a 10-per-minute limit across this spec.
  const channel = await room(alice, carol);
  await alice.goto('/#/channel/' + channel.id);
  await alice.reload();
  const path = '/api/channels/' + channel.id + '/messages';
  const posts = countPosts(alice, new RegExp('^' + path + '$'));
  const input = alice.getByRole('textbox', { name: '訊息', exact: true });
  const text = '送出中切走 ' + crypto.randomUUID().slice(0, 8);
  await holdPost(alice, path, 2_000);
  await input.fill(text);
  await input.press('Enter');
  await sidebar(alice).getByRole('button', { name: '首頁', exact: true }).click();
  await expect(input).toHaveCount(0);
  await alice.evaluate(hash => { window.location.hash = hash; }, '#/channel/' + channel.id);
  await expect(alice.getByRole('heading', { name: '# ' + channel.name })).toBeVisible();
  await expect(input).toHaveText('');
  await expect(alice.getByRole('list', { name: '訊息', exact: true }).getByText(text)).toBeVisible(live);
  await input.press('Enter');
  await alice.waitForTimeout(500);
  expect(posts).toHaveLength(1);
  const page = messagePage.parse(await (await alice.request.get(path)).json());
  expect(page.items.filter(item => item.body === text)).toHaveLength(1);

  await alice.route('**' + path, route => route.request().method() === 'POST'
    ? route.fulfill({ status: 500, json: { error: { code: 'INTERNAL', message: 'x' } } }) : route.fallback(), { times: 1 });
  const failed = '送出失敗要留著 ' + crypto.randomUUID().slice(0, 8);
  await input.fill(failed);
  await input.press('Enter');
  await expect(alice.getByRole('alert')).toBeVisible();
  await expect(input).toHaveText(failed);
});

test('(c) Agent 私訊送出中切走再切回：輸入框清空，只建立 1 件工作', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const agent = await createAgent(alice, '草稿助理-' + crypto.randomUUID().slice(0, 8));
  await alice.reload();
  const path = agentApiPaths.agentDm(agent.id);
  const posts = countPosts(alice, new RegExp('^' + path + '$'));
  await category(alice, '訊息');
  await sidebar(alice).getByRole('button', { name: agent.name + '（Agent）' }).click();
  const input = alice.getByRole('textbox', { name: '給 Agent 的訊息' });
  const text = 'Agent 私訊送出中切走 ' + crypto.randomUUID().slice(0, 8);
  await holdPost(alice, path, 2_000);
  await input.fill(text);
  const answered = alice.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === 'POST');
  await input.press('Enter');
  await sidebar(alice).getByRole('button', { name: '首頁', exact: true }).click();
  await category(alice, '訊息');
  await sidebar(alice).getByRole('button', { name: agent.name + '（Agent）' }).click();
  await expect(input).toHaveText('');
  expect((await answered).status()).toBe(201);
  await input.press('Enter');
  await alice.waitForTimeout(500);
  expect(posts).toHaveLength(1);
  const tasks = taskList.parse(await (await alice.request.get(agentApiPaths.tasks + '?agent_id=' + agent.id)).json());
  expect(tasks.items).toHaveLength(1);
});

test('輸入法選字中按 Enter 不送出，選完再按 Enter 才送出', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  await category(alice, '訊息');
  await sidebar(alice).getByRole('button', { name: '＋新私訊' }).click();
  await alice.getByRole('button', { name: '傳私訊給 Bob' }).click();
  await expect(alice).toHaveURL(/#\/dm\/dm_/);
  const input = alice.getByRole('textbox', { name: '訊息', exact: true });
  const text = '選字測試' + crypto.randomUUID().slice(0, 8);
  await input.fill(text);
  const sent: string[] = [];
  alice.on('request', request => { if (request.method() === 'POST' && /\/api\/dms\/[^/]+\/messages$/.test(request.url())) sent.push(request.url()); });
  // Chrome reports isComposing; Safari and WebKit webviews send keyCode 229 instead.
  await input.dispatchEvent('compositionstart', { data: '' });
  await input.evaluate((element: HTMLElement) => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true }));
    const safari = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    Object.defineProperty(safari, 'keyCode', { value: 229 });
    element.dispatchEvent(safari);
  });
  await input.dispatchEvent('compositionend', { data: '' });
  await expect(input).toHaveText(text);
  expect(sent).toEqual([]);
  await input.press('Enter');
  await expect(alice.getByRole('list', { name: '訊息' }).getByText(text)).toBeVisible(live);
  await expect(input).toHaveText('');
  expect(sent).toHaveLength(1);
});

test('私訊 Agent：結果、工作入口、隔離與 A0 權限', async ({ browser }) => {
  // Sign-ins, channel and agent setup plus a slow-tagged fake run: CI runners can need more than a minute.
  test.setTimeout(120_000);
  const alice = await signIn(browser, 'alice');
  const carol = await signIn(browser, 'carol');
  await online(alice);
  const channel = await room(alice, carol);
  const agent = await createAgent(alice, '私訊助理-' + crypto.randomUUID().slice(0, 8), channel.id, 'bridge', channel.carolId);
  const path = agentApiPaths.agentDm(agent.id);
  expect((await carol.request.get(path)).status()).toBe(404);
  expect((await carol.request.post(path, { data: { body: '看不到' } })).status()).toBe(404);
  await carol.reload();
  await expect(sidebar(carol).getByRole('button', { name: '首頁', exact: true })).toBeVisible();
  await category(carol, '訊息');
  await expect(sidebar(carol).getByRole('button', { name: agent.name + '（Agent）' })).toHaveCount(0);

  await alice.reload();
  await category(alice, '訊息');
  await sidebar(alice).getByRole('button', { name: agent.name + '（Agent）' }).click();
  await alice.getByRole('textbox', { name: '給 Agent 的訊息' }).fill('這是私訊測試 [慢]');
  const response = alice.waitForResponse(result => new URL(result.url()).pathname === path && result.request().method() === 'POST');
  await alice.getByRole('button', { name: '送出', exact: true }).click();
  const message = await response;
  expect(message.status()).toBe(201);
  const created = staffRequestResult.parse(await message.json());
  expect(created.task?.handoff.entry).toEqual({ kind: 'agent_dm', agent_id: agent.id });
  expect(created.task?.handoff.hop).toBe(1);
  const taskId = created.task?.id ?? '';
  await sidebar(alice).getByRole('button', { name: '首頁', exact: true }).click();
  await expect(taskCard(alice, taskId)).toContainText('私訊', live);
  await category(alice, '訊息');
  await sidebar(alice).getByRole('button', { name: agent.name + '（Agent）' }).click();
  const dm = alice.getByRole('list', { name: 'Agent 私訊' });
  // The saved reply, not the streamed text (.stream) shown while the run is still going: the history has the reply
  // only once the run completes, and the screen gets it from the same commit.
  await expect(dm.locator('.staff-staff').getByText(/假 Bridge 回覆|假引擎回覆/)).toBeVisible({ timeout: 90_000 });
  const face = await alice.getByRole('heading', { level: 1 }).locator('.agent-avatar').getAttribute('data-avatar');
  await expect(dm.locator('.staff-staff .meta .agent-avatar').first()).toHaveAttribute('data-avatar', face ?? '');
  await expect(dm.locator('.staff-staff .meta .agent-avatar').first()).not.toHaveClass(/av-moving/);
  const history = staffMessagePage.parse(await (await alice.request.get(path)).json());
  expect(history.items.map(item => item.role)).toEqual(['user', 'staff', 'staff']);
  expect(history.items[1]?.body).toBe('已收到一項 Agent 私訊工作。');
  // The 幕僚 conversation gets the work's card once it ends (its 「… 完成了」 line), not while it runs.
  await staff(alice).click();
  await expect(taskCard(alice, taskId)).toBeVisible(live);

  const me = await carol.request.get(agentApiPaths.me);
  expect(me.status()).toBe(200);
  const carolId = meView.parse(await me.json()).user_id;
  const aliceOnly = await postWaiting(alice, '/api/channels', channelCreate.parse({
    name: '僅限 ' + crypto.randomUUID().slice(0, 8), visibility: 'private', member_ids: [],
  }));
  expect(aliceOnly.status()).toBe(201);
  const outOfScope = await postWaiting(alice, '/api/agents', agentCreate.parse({
    name: '範圍外-' + crypto.randomUUID().slice(0, 8), kind: 'team', runtime: 'bridge',
    home_channel_id: channel.id, system_prompt: '回覆問題', model: { engine: 'claude', model: '' },
    capability: { summary: '回覆問題' }, scope: {}, position: 'outer',
    channel_scope_id: channelRecord.parse(await aliceOnly.json()).id,
    grants: [{ level: 'ask', subject: 'user', user_id: carolId }],
  }));
  expect(outOfScope.status()).toBe(201);
  expect((await carol.request.get(agentApiPaths.agentDm(agentDetail.parse(await outOfScope.json()).id))).status()).toBe(404);
  // In scope: channel-only in the room Carol is in, at inner (Alice is the demo's only core member, so she sets it
  // directly). Carol (outer) is below the position: she may ask, nothing more.
  const askOnly = await postWaiting(alice, '/api/agents', agentCreate.parse({
    name: '僅提問-' + crypto.randomUUID().slice(0, 8), kind: 'team', runtime: 'bridge',
    home_channel_id: channel.id, system_prompt: '回覆問題', model: { engine: 'claude', model: '' },
    capability: { summary: '回覆問題' }, scope: {}, position: 'inner', channel_scope_id: channel.id,
    grants: [{ level: 'ask', subject: 'user', user_id: carolId }],
  }));
  expect(askOnly.status()).toBe(201);
  const visible = agentDetail.parse(await askOnly.json());
  const visiblePath = agentApiPaths.agentDm(visible.id);
  expect((await carol.request.get(visiblePath)).status()).toBe(200);
  await carol.reload();
  await category(carol, '訊息');
  await expect(sidebar(carol).getByRole('button', { name: visible.name + '（Agent）' })).toBeVisible(live);
  await expect(sidebar(carol).getByRole('button', { name: agent.name + '（Agent）' })).toHaveCount(0);
  expect((await carol.request.post(visiblePath, { data: { body: '代我發佈', action_level: 'A2' } })).status()).toBe(400);
  expect((await alice.request.patch('/api/agents/' + visible.id, { data: {
    excluded: [{ subject: 'user', user_id: carolId }],
  } })).status()).toBe(200);
});
