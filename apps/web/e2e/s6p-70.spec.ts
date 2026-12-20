import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { agentApiPaths, taskList } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { meView } from '@brain-ripple/contracts/auth';
import { channelCreate, channelRecord, messagePage } from '@brain-ripple/contracts/chat';
import { category } from './nav.ts';

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()));
});

const live = { timeout: 15_000 };
const personalAiSentence = '將送到你的個人 AI 帳號：這個主題最近的訊息（含這一則，最多 20 則）會交給你電腦上的 Brain Bridge，用你自己登入的 AI 帳號處理。';

async function signIn(browser: Browser, who: 'alice' | 'carol') {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto('/?as=' + who);
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
  return page;
}

async function postWaiting(page: Page, path: string, data: unknown) {
  for (let waited = 0; ; waited += 2000) {
    const response = await page.request.post(path, { data });
    if (response.status() !== 429 || waited >= 70_000) return response;
    if (waited === 0) test.info().setTimeout(test.info().timeout + 75_000);
    await page.waitForTimeout(2000);
  }
}

async function setUp(alice: Page, carol: Page, position: 'inner' | 'outer', runtime: 'bridge' | 'cloud' = 'bridge',
  visibility: 'public' | 'private' = 'private') {
  const carolId = meView.parse(await (await carol.request.get(agentApiPaths.me)).json()).user_id;
  const created = await postWaiting(alice, '/api/channels', channelCreate.parse({
    name: '討論串 ' + crypto.randomUUID().slice(0, 8), visibility, data_level: 'confidential', member_ids: [carolId] }));
  expect(created.status()).toBe(201);
  const channel = channelRecord.parse(await created.json());
  const made = await postWaiting(alice, '/api/agents', agentCreate.parse({
    name: '討論串助理-' + crypto.randomUUID().slice(0, 6), kind: 'team', runtime, model: { engine: 'claude', model: '' },
    system_prompt: '請整理本機測試用的討論。', capability: { summary: '整理討論' }, scope: {},
    home_channel_id: channel.id, grants: [], position, excluded: [{ subject: 'user', user_id: carolId }] }));
  expect(made.status()).toBe(201);
  return { channel, agent: agentDetail.parse(await made.json()) };
}

async function openChannel(page: Page, channelId: string, topic: string) {
  await page.goto('/#/channel/' + channelId);
  await page.reload();
  // The topic field follows the channel's latest topic until someone types. A first page that lands while fill() is
  // between selecting and typing left 「報價討論報價討論」, so the @ went to another topic and carried no thread.
  await expect(page.getByRole('list', { name: '訊息', exact: true })).toHaveAttribute('aria-busy', 'false', live);
  const field = page.getByRole('textbox', { name: '主題', exact: true });
  await field.fill(topic);
  await expect(field).toHaveValue(topic);
}

async function mentionAgent(page: Page, agent: { name: string }, text: string) {
  const input = page.getByRole('textbox', { name: '訊息', exact: true });
  await input.fill('@' + agent.name);
  await page.getByRole('option', { name: new RegExp('^' + agent.name) }).click();
  await input.pressSequentially(text);
}

async function send(page: Page, text: string) {
  const input = page.getByRole('textbox', { name: '訊息', exact: true });
  await input.fill(text);
  await page.getByRole('button', { name: '送出', exact: true }).click();
  await expect(page.getByRole('list', { name: '訊息', exact: true }).locator('li', { hasText: text })).toBeVisible(live);
}

test('頻道 @ Bridge 上的公司 Agent：輸入框提示一次', async ({ browser }) => {
  // The desktop fixture runs no Brain Bridge: this test does not send (a Bridge task would only wait).
  const alice = await signIn(browser, 'alice');
  const carol = await signIn(browser, 'carol');
  const { channel, agent } = await setUp(alice, carol, 'inner');
  await openChannel(alice, channel.id, '提示');
  const notice = alice.locator('.composer .channel-thread');
  await mentionAgent(alice, agent, ' 幫我整理這段討論');
  await expect(notice).toHaveText(personalAiSentence);
  await expect(notice).toHaveCount(1);
  await alice.screenshot({ path: test.info().outputPath('s6p-70-composer-notice.png') });
  await alice.getByRole('textbox', { name: '訊息', exact: true }).fill('沒有提到 Agent');
  await expect(notice).toHaveCount(0);
});

test('頻道 @ 公司 Agent：帶入同主題的討論，回答照常貼回頻道', async ({ browser }) => {
  // A cloud Agent answers in this fixture (no Brain Bridge runs here); the thread and the summary rule are the same.
  const alice = await signIn(browser, 'alice');
  const carol = await signIn(browser, 'carol');
  // Public: in a private channel the line only says where to look.
  const { channel, agent } = await setUp(alice, carol, 'inner', 'cloud', 'public');
  const topic = '報價討論';
  await openChannel(carol, channel.id, topic);
  await send(carol, '前情：報價要改成三個方案');
  await openChannel(alice, channel.id, topic);
  await mentionAgent(alice, agent, ' 幫我整理這段討論');
  await alice.getByRole('button', { name: '送出', exact: true }).click();

  const thread = alice.getByRole('list', { name: '訊息', exact: true });
  await expect(thread.locator('.agent-summary', { hasText: '幫我整理這段討論' })).toBeVisible(live);
  await alice.screenshot({ path: test.info().outputPath('s6p-70-answer-posted.png') });

  const page = messagePage.parse(await (await alice.request.get('/api/channels/' + channel.id + '/messages?topic=' + topic)).json());
  const tasks = taskList.parse(await (await alice.request.get(agentApiPaths.tasks + '?agent_id=' + agent.id)).json());
  const handoff = tasks.items[0]?.handoff;
  expect(handoff?.context.message_ids).toEqual(page.items.filter(item => item.kind === 'user').map(item => item.id));
  expect(handoff?.data_level).toBe('confidential');
  expect(tasks.items[0]?.context_note).toBeNull();
  // Carol cannot use the Agent: a general status only, as before.
  await carol.reload();
  await expect(carol.locator('.agent-summary')).toContainText('交辦的工作', live);
  await expect(carol.locator('.agent-summary')).not.toContainText('幫我整理這段討論');
});

test('頻道 @ 雲端 Agent 和同事：沒有提示', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const carol = await signIn(browser, 'carol');
  const { channel, agent } = await setUp(alice, carol, 'inner', 'cloud');
  await openChannel(alice, channel.id, '雲端');
  await mentionAgent(alice, agent, ' 幫我看');
  await expect(alice.locator('.composer .channel-thread')).toHaveCount(0);
  const input = alice.getByRole('textbox', { name: '訊息', exact: true });
  await input.fill('@Carol');
  await alice.getByRole('option', { name: /^Carol/ }).click();
  await expect(alice.locator('.composer .channel-thread')).toHaveCount(0);
});

test('Agent 職位讀不到機密：只帶那一則，工作照做，工作卡說明原因', async ({ browser }) => {
  const alice = await signIn(browser, 'alice');
  const carol = await signIn(browser, 'carol');
  const { channel, agent } = await setUp(alice, carol, 'outer', 'cloud');
  await openChannel(carol, channel.id, '外圈');
  await send(carol, '外圈 Agent 不該讀到的前情');
  await openChannel(alice, channel.id, '外圈');
  await mentionAgent(alice, agent, ' 幫我回覆');
  // Say what the server answered to the send: a 429 or 503 would otherwise show up only as a task that never comes.
  const sent = alice.waitForResponse(response => new URL(response.url()).pathname === '/api/channels/' + channel.id + '/messages'
    && response.request().method() === 'POST');
  await alice.getByRole('button', { name: '送出', exact: true }).click();
  expect((await sent).status()).toBe(201);
  const note = '這次只帶了你這一則訊息，沒有帶前面的討論（這個 Agent 不能讀機密資料）。';
  await expect.poll(async () => taskList.parse(await (await alice.request.get(agentApiPaths.tasks + '?agent_id=' + agent.id)).json())
    .items[0]?.context_note, live).toBe(note);
  const task = taskList.parse(await (await alice.request.get(agentApiPaths.tasks + '?agent_id=' + agent.id)).json()).items[0];
  expect(task?.handoff.context.message_ids).toEqual([]);
  expect(task?.handoff.data_level).toBe('internal');
  expect(task?.status).not.toBe('blocked_policy');
  await category(alice, 'Agent');
  await alice.getByRole('button', { name: /^我的幕僚/ }).click();
  const card = alice.locator('[data-task="' + (task?.id ?? '') + '"]').first();
  await expect(card.locator('.task-context-note')).toHaveText(note, live);
  await card.scrollIntoViewIfNeeded();
  await alice.screenshot({ path: test.info().outputPath('s6p-70-left-out-note.png') });
});
