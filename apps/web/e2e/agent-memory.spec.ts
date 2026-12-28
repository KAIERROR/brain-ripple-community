// 記憶 on an Agent's page, on the real server: the owner's notes, the ones waiting after outside content and the number on
// the conversation's settings button, and what someone who is not the owner sees. The spec is Mina's Brain Bridge (a
// paired token), never a real engine; no other spec pairs hers.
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
import { memoryApiPaths, memoryBridgeSaveResult, memoryCreate, memoryList, memoryTaskSaveMax } from '@brain-ripple/contracts/memory';
import type { MemoryBridgeSave } from '@brain-ripple/contracts/memory';
import { openAgent, signInHere } from './nav.ts';
import { clockPasses, pageSettled } from './waits.ts';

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

async function openConversation(page: Page, agent: { name: string }) {
  await page.reload();
  await openAgent(page, agent.name);
  await expect(page.getByRole('heading', { name: '私訊：' + agent.name })).toBeVisible();
}
/** The settings button of the open conversation. */
const settings = (page: Page) => page.locator('.chat-header').getByRole('button', { name: /^Agent 設定/ });
/** What it is called when `count` notes wait. */
const settingsName = (count: number) => count > 0 ? `Agent 設定，${String(count)} 則記憶待確認` : 'Agent 設定';
/** From the open conversation to the Agent's page, once the button says how many notes wait. */
async function openSettings(page: Page, count: number) {
  await expect(settings(page)).toHaveAccessibleName(settingsName(count));
  await settings(page).click();
  await expect(page.getByRole('region', { name: '記憶', exact: true })).toBeVisible();
}
/** The line at the top of the Agent's page that leads to the waiting notes. */
const waitingLine = (page: Page) => page.locator('.facts').getByRole('button', { name: /則待你確認$/ });
/** The number is on the button: inside its 40 by 40 pixels, with every digit in the number's own box. */
async function numberFits(page: Page, text: string) {
  const number = settings(page).locator('.settings-count');
  await expect(number).toHaveText(text);
  const [button, inside] = await Promise.all([settings(page).boundingBox(), number.boundingBox()]);
  if (!button || !inside) throw new Error('預期設定按鈕和數字都在畫面上');
  expect(button.width).toBe(40);
  expect(inside.height).toBe(16);
  expect(inside.x).toBeGreaterThanOrEqual(button.x);
  expect(inside.x + inside.width).toBeLessThanOrEqual(button.x + button.width);
  expect(inside.y).toBeGreaterThanOrEqual(button.y);
  expect(await number.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
}
/** A press within half a second of arriving at the cards chooses nothing (the second one of a double press;
 * agent-memory.tsx pressGapMs, counted from an effect after the cards are drawn). */
const pastTheGap = async (page: Page) => {
  await pageSettled(page);
  await clockPasses(page, 500);
};
/** The ring that shows where the focus is, as after Tab. */
const ringAround = async (button: Locator) => {
  await expect(button).toHaveCSS('outline-style', 'solid');
  await expect(button).toHaveCSS('outline-width', '3px');
};
const phone = { width: 390, height: 844 };
const listed = (agentId: string) => (url: URL) => url.pathname === memoryApiPaths.list(agentId);

/**
 * Scrolls to these parts of 記憶 and checks that the next picture has them; the focus stays where it is. On a wide window
 * the page scrolls inside the app, so a full-page picture shows only its top.
 */
async function inPicture(page: Page, ...parts: Locator[]) {
  // The last thing to load above 記憶: from here on nothing pushes it down.
  await expect(page.locator('.facts').filter({ hasText: '職責與規則' })).toBeVisible();
  for (const part of parts) await part.scrollIntoViewIfNeeded();
  for (const part of parts) await expect(part).toBeInViewport({ ratio: 0.95 });
}

/** On a phone-wide window: nothing scrolls sideways, and each of these buttons can be seen and pressed. */
async function fitsPhone(page: Page, buttons: Locator[]) {
  await expect.poll(() => page.evaluate(() => [document.documentElement, document.querySelector('.agent-memory')]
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

    // The conversation's settings button counts the notes waiting for the owner, on a wide window and on a phone.
    const wide = mina.viewportSize() ?? { width: 1280, height: 720 };
    const waiting = mina.getByRole('region', { name: '待你確認' });
    const defaultReject = waiting.getByRole('button', { name: '拒絕（預設）' }).first();
    await openConversation(mina, agent);
    await numberFits(mina, '2');
    await mina.screenshot({ path: test.info().outputPath('1-header-one-digit.png') });
    await mina.setViewportSize(phone);
    await numberFits(mina, '2');
    await mina.screenshot({ path: test.info().outputPath('1-header-one-digit-mobile.png') });

    // It leads straight to the first waiting note, with the focus on 拒絕: here on a phone, then on a wide window. The
    // ring shows it although the mouse was used, because Enter would throw the note away.
    await openSettings(mina, 2);
    await expect(defaultReject).toBeFocused();
    await ringAround(defaultReject);
    await expect(waiting.getByRole('heading')).toBeInViewport({ ratio: 1 });
    await mina.screenshot({ path: test.info().outputPath('2-arrived-mobile.png') });
    await mina.goBack();
    await mina.setViewportSize(wide);
    await openSettings(mina, 2);
    await expect(defaultReject).toBeFocused();
    await ringAround(defaultReject);
    await expect(waiting.getByRole('heading')).toBeInViewport({ ratio: 1 });
    await mina.screenshot({ path: test.info().outputPath('2-arrived.png') });

    // Any other way in stays at the top, where one line says the same number and leads there when pressed.
    await mina.goto('/#/agent/' + agent.id);
    await mina.reload();
    const title = mina.getByRole('heading', { level: 1, name: agent.name });
    await expect(waitingLine(mina)).toHaveText('2 則待你確認');
    await expect(title).toBeInViewport({ ratio: 1 });
    await expect(defaultReject).not.toBeFocused();
    await mina.screenshot({ path: test.info().outputPath('3-page-top-waiting.png') });
    await waitingLine(mina).click();
    await expect(defaultReject).toBeFocused();
    await ringAround(defaultReject);
    await expect(waiting.getByRole('heading')).toBeInViewport({ ratio: 1 });
    await pastTheGap(mina);
    // The ring goes with the focus.
    await mina.keyboard.press('Tab');
    await expect(waiting.getByRole('button', { name: '存下來' }).first()).toBeFocused();
    await expect(defaultReject).toHaveCSS('outline-style', 'none');

    // The same line with Enter, and the key is held: its repeats reach 拒絕 and throw nothing away.
    await waitingLine(mina).focus();
    await mina.keyboard.down('Enter');
    await expect(defaultReject).toBeFocused();
    await pastTheGap(mina);
    for (let repeat = 0; repeat < 3; repeat += 1) await mina.keyboard.down('Enter');
    await mina.keyboard.up('Enter');
    await pastTheGap(mina);
    await expect(defaultReject).toBeFocused();

    await expect(waiting.getByRole('heading')).toHaveText('待你確認（2）');
    const cards = waiting.getByRole('form', { name: '待確認的記憶' });
    await expect(cards).toHaveCount(2);
    await expect(cards.first()).toContainText('來自外部：用過網頁讀取');
    await expect(cards.first()).toContainText('Agent 存的');
    // The first card's 拒絕 still has the focus, so Enter throws the note away; 存下來 needs its own press.
    const firstBody = await cards.first().locator('.memory-body').textContent();
    const kept = firstBody === outside1 ? outside2 : outside1;
    await inPicture(mina, waiting);
    await expect(cards.first().getByRole('button', { name: '拒絕（預設）' })).toBeFocused();
    await mina.screenshot({ path: test.info().outputPath('4-pending-default-reject.png') });
    await mina.keyboard.press('Enter');
    await expect(waiting.getByRole('heading')).toHaveText('待你確認（1）');
    await expect(waitingLine(mina)).toHaveText('1 則待你確認');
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
    await mina.setViewportSize(phone);
    await expect(cards.first().getByRole('button')).toHaveText(['拒絕（預設）', '存下來']);
    await fitsPhone(mina, await cards.first().getByRole('button').all());
    await mina.screenshot({ path: test.info().outputPath('4-pending-mobile.png'), fullPage: true });
    await mina.setViewportSize(wide);

    await cards.first().getByRole('button', { name: '存下來' }).click();
    await expect(waiting).toHaveCount(0);
    // Nothing waits: the line at the top is gone.
    await expect(waitingLine(mina)).toHaveCount(0);
    await title.scrollIntoViewIfNeeded();
    await mina.screenshot({ path: test.info().outputPath('3-page-top-nothing-waits.png') });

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

    // Changed elsewhere while the editor is open: 409, the list is read again and says so; the other change stays.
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
    await expect(mina.locator('.agent-memory').getByRole('status')).toHaveText('這一則剛被變更，已重新載入。');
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
    // The words in the type column stay on one line.
    const kinds = mina.locator('td.memory-kind');
    expect(await kinds.evaluateAll(found => found.map(cell => getComputedStyle(cell).whiteSpace))).toEqual(['nowrap']);
    await inPicture(mina, row(kept), mina.locator('.memory-totals'));
    await mina.screenshot({ path: test.info().outputPath('5-list-pinned.png') });

    // A phone-wide window: each note is a card of its own.
    await mina.setViewportSize(phone);
    await expect(row(kept)).toBeVisible();
    await expect(row(kept).getByRole('button')).toHaveText(['改', '刪除', '取消必帶']);
    await fitsPhone(mina, [...await row(kept).getByRole('button').all(), mina.getByRole('button', { name: '＋新增' })]);
    await mina.screenshot({ path: test.info().outputPath('5-list-mobile.png'), fullPage: true });
  } finally {
    await bridge.revoke();
  }
});

test('the states of 記憶: empty, adding, loading, failed and retried', async ({ browser }) => {
  const mina = await signIn(browser, 'mina');
  const tag = crypto.randomUUID().slice(0, 6);
  const agent = await personalAgent(mina, '空白助理 ' + tag);

  // Empty: one sentence and ＋新增.
  await openConversation(mina, agent);
  await openSettings(mina, 0);
  const empty = mina.locator('.memory-empty');
  await expect(empty).toContainText('還沒有記憶。');
  await inPicture(mina, empty);
  await mina.screenshot({ path: test.info().outputPath('6-empty.png') });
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
  await mina.goBack();
  await openSettings(mina, 0);
  const loading = mina.getByRole('table', { name: '記憶載入中' });
  await expect(loading).toHaveAttribute('aria-busy', 'true');
  await inPicture(mina, loading);
  await mina.screenshot({ path: test.info().outputPath('6-loading.png') });
  release();
  await expect(mina.getByRole('table', { name: '記憶' })).toBeVisible();
  await mina.unrouteAll();

  // Failed: one line and 重試; nothing of the server's text.
  await mina.route(listed(agent.id), route => route.fulfill({ status: 500, json: { error: 'internal' } }));
  await mina.goBack();
  await openSettings(mina, 0);
  const failed = mina.getByRole('alert').filter({ hasText: '記憶載入失敗' });
  await expect(failed).toBeVisible();
  await inPicture(mina, failed);
  await mina.screenshot({ path: test.info().outputPath('6-error.png') });
  await mina.unrouteAll();
  await failed.getByRole('button', { name: '重試' }).click();
  await expect(mina.getByRole('table', { name: '記憶' }).getByRole('row').filter({ hasText: body })).toBeVisible();
});

test('a list of notes below the window does not make the whole page taller than the window', async ({ browser }) => {
  const mina = await signIn(browser, 'mina');
  const tag = crypto.randomUUID().slice(0, 6);
  const agent = await personalAgent(mina, '版面助理 ' + tag);
  const body = `報價單一律用新台幣 ${tag}`;
  const saved = await mina.request.post(memoryApiPaths.list(agent.id), { data: memoryCreate.parse({ body }) });
  expect(saved.status(), await saved.text()).toBe(201);
  await mina.goto('/#/agent/' + agent.id);
  await mina.reload();
  const table = mina.getByRole('table', { name: '記憶' });
  const hidden = table.locator('thead .sr-only');
  // With and without the second column. At 740 pixels and less the page itself scrolls by design, so there is no such limit.
  for (const width of [1280, 800]) {
    await mina.setViewportSize({ width, height: 720 });
    await expect(mina.locator('.facts').filter({ hasText: '職責與規則' })).toBeVisible();
    await expect(table.getByRole('row').filter({ hasText: body })).toBeVisible();
    // There is something to hold: .main is longer than what it shows, and the header's hidden words are below the window.
    expect(await mina.locator('.main').evaluate(main => main.scrollHeight - main.clientHeight)).toBeGreaterThan(0);
    expect(await hidden.evaluate(words => words.getBoundingClientRect().bottom - window.innerHeight)).toBeGreaterThan(0);
    expect(await mina.evaluate(() => {
      const page = document.scrollingElement;
      return page ? page.scrollHeight - page.clientHeight : Number.NaN;
    }), `${String(width)} pixels wide`).toBeLessThanOrEqual(0);
  }
});

test('a two-digit number fits on the settings button', async ({ browser }) => {
  test.setTimeout(120_000);
  const mina = await signIn(browser, 'mina');
  const tag = crypto.randomUUID().slice(0, 6);
  const agent = await personalAgent(mina, '採購助理 ' + tag);
  const bridge = await minaBridge(mina, tag);
  try {
    // One piece of work may save this many notes, so ten take two.
    for (const round of [1, 2]) {
      const work = await bridge.run(agent.id, `第 ${String(round)} 次整理廠商 ${tag}`);
      for (let nth = 1; nth <= memoryTaskSaveMax; nth += 1) {
        const body = `第 ${String(round)} 次的廠商 ${String(nth)} ${tag}`;
        expect((await bridge.save(work.id, { body, tools_used: ['WebFetch'] })).status).toBe('pending');
      }
      await bridge.done(work.id);
    }
    const count = 2 * memoryTaskSaveMax;
    await openConversation(mina, agent);
    await numberFits(mina, String(count));
    await mina.screenshot({ path: test.info().outputPath('1-header-two-digits.png') });
    await mina.setViewportSize(phone);
    await numberFits(mina, String(count));
    await mina.screenshot({ path: test.info().outputPath('1-header-two-digits-mobile.png') });
    await openSettings(mina, count);
    await expect(waitingLine(mina)).toHaveText(`${String(count)} 則待你確認`);
  } finally {
    await bridge.revoke();
  }
});

test('someone else\'s Agent: its page says one sentence, with no number, and its notes are not asked for', async ({ browser }) => {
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

  // The owner reads it (empty); for Mina nothing is even asked.
  expect(memoryList.parse(await (await alice.request.get(memoryApiPaths.list(team.id))).json()).total).toBe(0);
  const asked: string[] = [];
  mina.on('request', request => { if (new URL(request.url()).pathname === memoryApiPaths.list(team.id)) asked.push(request.url()); });
  await openConversation(mina, team);
  await openSettings(mina, 0);
  const block = mina.getByRole('region', { name: '記憶', exact: true });
  await expect(block.getByRole('note')).toHaveText('只有這個 Agent 的主人看得到它的記憶。');
  await expect(block.getByRole('button')).toHaveCount(0);
  await expect(waitingLine(mina)).toHaveCount(0);
  await expect(mina.locator('.memory-totals, .memory-table, .settings-count')).toHaveCount(0);
  await block.scrollIntoViewIfNeeded();
  await mina.screenshot({ path: test.info().outputPath('7-not-the-owner.png') });
  // The server would say no, and it was never asked: not by the conversation, not by the page.
  expect((await mina.request.get(memoryApiPaths.list(team.id))).status()).toBe(404);
  expect(asked).toEqual([]);
});
