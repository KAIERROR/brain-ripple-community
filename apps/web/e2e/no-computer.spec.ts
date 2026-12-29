import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Locator, Page } from '@playwright/test';
import { agentApiPaths, staffMessagePage, staffRequestResult } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { bridgePairResult, bridgePaths } from '@brain-ripple/contracts/bridge';
import { dmApiPaths, dmSend, dmSendResult } from '@brain-ripple/contracts/dm';

import { closeContexts } from './close-contexts.ts';
import { asDesktopApp, everyBridge } from './desktop-fake.ts';
import { rail, sidebar, signInHere } from './nav.ts';
import { picture } from './picture.ts';

// Gina has no computer connected. Everything here is the server's own answer: her empty list, her Agent, her work.
// Only the device is made up: what the browser says it is, and for the App the commands it answers.
const slow = { timeout: 15_000 };
const contexts: BrowserContext[] = [];
test.afterEach(() => closeContexts(contexts));

const wide = { width: 1280, height: 800 };
const narrow = { width: 390, height: 844 };
const windows = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';

const words = {
  other: {
    start: '這台裝置接不了 AI。要 AI 替你做事，需要一台 Apple 晶片的 Mac（macOS 13.3 以上）和 Mac App；Mac App 目前還沒開放下載。可以先跳過，聊天、檔案、知識庫照常能用。',
    home: '還沒有能跑 AI 的電腦，Agent 現在不能替你做事。需要一台裝好 App 並連接的 Apple 晶片 Mac。',
    settings: 'Agent 在你自己的 Apple 晶片 Mac 上執行，用你的 AI 帳號。這台裝置不能接；連接要用 Mac App，目前還沒開放下載。',
    work: '現在做不了：你還沒有接上能跑 AI 的電腦。需要一台 Apple 晶片的 Mac 和 Mac App；Mac App 目前還沒開放下載。這件工作先留著，接上以後會自動開始；不想做了可以按「停止」。',
  },
  mac: {
    start: '還沒有連接電腦。連接要用 Mac App（限 Apple 晶片的 Mac，macOS 13.3 以上），目前還沒開放下載，先跳過就好。',
    home: '還沒有連接電腦，Agent 現在不能替你做事。',
    settings: '連接你的電腦後，Agent 會在你的電腦上，用你自己的 AI 帳號執行。帳號密碼不會離開你的電腦。只有 Apple 晶片的 Mac 能接。',
    work: '現在做不了：你還沒有接上能跑 AI 的電腦。連接要用 Apple 晶片 Mac 上的 Mac App，目前還沒開放下載。這件工作先留著，接上以後會自動開始；不想做了可以按「停止」。',
  },
  app: {
    start: '還沒有連接電腦。登入 Claude 或 Codex 後，到設定連接這台電腦。',
    home: '還沒有連線的電腦，Agent 工作會先等著。到設定連接這台電腦',
    settings: '連接你的電腦後，Agent 會在你的電腦上，用你自己的 AI 帳號執行。帳號密碼不會離開你的電腦。',
    work: '現在做不了：你還沒有接上能跑 AI 的電腦。到「設定」連接這台電腦。這件工作先留著，接上以後會自動開始；不想做了可以按「停止」。',
  },
} as const;
/** The Mac of this person is on, and nobody is signed in to an AI there. */
const noAiThere = '你的 Mac 已連線，但沒有可用的 AI。請在那台 Mac 登入 Claude 或 Codex。';

async function gina(browser: Browser, userAgent: string, viewport: { width: number; height: number }, app = false) {
  const context = await browser.newContext({ userAgent, viewport });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto('/?as=gina');
  await signInHere(page);
  // The App signs in through another window, so she is signed in before the page finds itself inside it.
  if (app) await asDesktopApp(context, {});
  expect((await everyBridge(page)).filter(bridge => !bridge.revoked_at)).toEqual([]);
  return page;
}

/** Work for this Agent, asked through the 幕僚. */
async function askStaff(page: Page, agent: { id: string; name: string }, about: string) {
  const asked = await page.request.post(agentApiPaths.staffRequests, { data: { body: `@[${agent.name}](${agent.id}) ${about}` } });
  expect(asked.status(), await asked.text()).toBe(201);
  const work = staffRequestResult.parse(await asked.json()).task;
  if (!work) throw new Error('the 幕僚 made no work of the request');
  return work;
}

/** An Agent of her own, with one piece of work asked through the 幕僚 and one in its own conversation. */
async function askTwice(page: Page) {
  const tag = crypto.randomUUID().slice(0, 6);
  const created = await page.request.post('/api/agents', { data: agentCreate.parse({
    name: '整理助理 ' + tag, kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: '' },
    system_prompt: '本機測試用。', capability: { summary: '整理清單' }, scope: {},
  }) });
  expect(created.status(), await created.text()).toBe(201);
  const agent = agentDetail.parse(await created.json());
  const work = await askStaff(page, agent, '整理這週的待辦 ' + tag);
  const said = await page.request.post(dmApiPaths.messages(agent.id), { data: dmSend.parse({ body: '整理會議紀錄 ' + tag }) });
  expect(said.status(), await said.text()).toBe(201);
  const talk = dmSendResult.parse(await said.json()).task;
  expect([work.status, talk.status]).toEqual(['waiting_bridge', 'waiting_bridge']);
  return { agent, work, talk };
}

async function cancel(page: Page, ids: readonly string[]) {
  for (const id of ids) expect((await page.request.post(agentApiPaths.cancelTask(id))).status()).toBe(200);
}

/** Opens a page of the workspace from its address, and on a phone puts the second column away. */
async function openPage(page: Page, hash: string, title = page.getByRole('heading', { level: 1 }).first()) {
  await page.goto('/' + hash);
  await page.reload();
  // The join notice has a heading too while it is being checked; the rail is there only once the workspace is.
  await expect(rail(page)).toBeVisible(slow);
  await expect(title).toBeVisible(slow);
  const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
  if (await close.isVisible()) await close.click();
}

/** On a phone the home page shows one column at a time. */
async function openHome(page: Page) {
  await openPage(page, '#/');
  const tab = page.getByRole('navigation', { name: '首頁的三欄' }).getByRole('button', { name: /^進行中/ });
  if (page.viewportSize()?.width === narrow.width) await tab.click();
}

/** The page with what I wait for, which has no heading of the first level. */
async function openWaiting(page: Page) {
  const waiting = page.getByRole('region', { name: '我在等：Agent 工作' });
  await openPage(page, '#/work-items/waiting', waiting.getByRole('heading', { name: '我在等', exact: true }));
  return waiting;
}

/**
 * Waits until the 幕僚 conversation is on the page as the server has it: each message, and the card of each of the latest
 * twenty pieces of work, which is as many as the page reads. The first steps are read apart from them. A scroll to those
 * steps before that may have nothing to scroll, so the list still counts as at its end, and goes on to its last words.
 */
async function conversationRead(page: Page) {
  const answer = await page.request.get(agentApiPaths.staffMessages);
  expect(answer.status(), await answer.text()).toBe(200);
  const { items } = staffMessagePage.parse(await answer.json());
  for (const { id } of items) await expect(page.locator(`.staff-messages .message[data-id="${id}"]`)).toHaveCount(1, slow);
  const work = [...new Set(items.flatMap(message => message.request_id && message.task_id ? [message.task_id] : []))];
  for (const id of work.slice(-20)) await expect(page.locator(`.staff-messages article[data-task="${id}"]`)).toHaveCount(1, slow);
}

/** Scrolls the first of `shown` to the middle, as a person would to read it, and saves the picture. */
async function shoot(page: Page, name: string, shown: readonly [Locator, ...Locator[]]) {
  await shown[0].evaluate(element => { element.scrollIntoView({ block: 'center', behavior: 'instant' }); });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), name + ' fits the width').toBe(true);
  await picture(page, name, shown);
}

for (const { name, device, userAgent, viewport } of [
  { name: 'windows', device: 'other', userAgent: windows, viewport: wide },
  { name: 'phone', device: 'other', userAgent: iphone, viewport: narrow },
  { name: 'mac', device: 'mac', userAgent: mac, viewport: wide },
  { name: 'mac-narrow', device: 'mac', userAgent: mac, viewport: narrow },
  { name: 'app', device: 'app', userAgent: mac, viewport: wide },
  { name: 'app-narrow', device: 'app', userAgent: mac, viewport: narrow },
] as const) {
  test(`no computer connected: what each page says (${name})`, async ({ browser }) => {
    test.setTimeout(150_000);
    const page = await gina(browser, userAgent, viewport, device === 'app');
    const said = words[device];

    await openPage(page, '#/staff');
    const step = page.getByRole('list', { name: '上手步驟' }).locator('[aria-current="step"]');
    await expect(step).toContainText('接上你的 AI', slow);
    const connect = page.locator('.start-connect');
    if (device === 'other') {
      await expect(step.getByRole('status')).toHaveText(said.start);
      await expect(step.getByRole('button')).toHaveText(['全部跳過', '重新檢查連線', '跳過']);
    } else {
      await step.getByRole('button', { name: '用 Claude／Codex 訂閱' }).click();
      await expect(connect.getByRole('heading', { name: '連接我的 AI' })).toBeVisible();
      await expect(connect.locator(':scope > [role="status"]')).toHaveText(said.start);
      await expect(connect.getByRole('button', { name: '到設定連接這台電腦' })).toHaveCount(device === 'app' ? 1 : 0);
    }
    await conversationRead(page);
    await shoot(page, 'start-' + name, [
      device === 'other' ? step.getByRole('status') : connect.locator(':scope > [role="status"]'),
      step.getByRole('button', { name: '重新檢查連線' }),
    ]);

    await openPage(page, '#/settings');
    await expect(page.locator('.settings > .section-header + p')).toHaveText(said.settings, slow);
    const here = device === 'other' ? 0 : 1;
    await expect(page.getByRole('form', { name: '連接這台電腦' })).toHaveCount(here);
    await expect(page.getByRole('heading', { name: '連接我的 AI' })).toHaveCount(here);
    await expect(page.getByRole('heading', { name: '已連線的電腦' })).toHaveCount(1);
    await shoot(page, 'settings-' + name, [page.locator('.settings > .section-header + p')]);

    const { agent, work, talk } = await askTwice(page);
    try {
      await openHome(page);
      const hint = page.locator('.board-hint');
      await expect(hint).toHaveText(said.home, slow);
      await expect(hint.getByRole('link')).toHaveCount(device === 'app' ? 1 : 0);
      const card = page.locator(`article[data-task="${work.id}"]`);
      await expect(card.locator('.task-status')).toHaveText('還不能做');
      await expect(card.locator('.task-reason')).toHaveText(said.work);
      await expect(card.getByRole('button', { name: /^停止工作：/ })).toBeVisible();
      await shoot(page, 'home-' + name, [hint]);
      await shoot(page, 'work-' + name, [card.locator('.task-reason'), card.getByRole('button', { name: /^停止工作：/ })]);

      await openPage(page, '#/agent-dm/' + agent.id);
      await expect(page.locator(`.turn[data-task="${talk.id}"] .notice`)).toHaveText(said.work, slow);
      await expect(page.getByRole('button', { name: '停止', exact: true })).toBeVisible();
      await shoot(page, 'conversation-' + name, [
        page.locator(`.turn[data-task="${talk.id}"] .notice`), page.getByRole('button', { name: '停止', exact: true }),
      ]);

      // The same card under the question, and the 幕僚's answer below it.
      await openPage(page, '#/staff');
      await expect(step).toContainText('接上你的 AI', slow);
      await expect(card.locator('.task-status')).toHaveText('還不能做', slow);
      await expect(card.locator('.task-reason')).toHaveText(said.work);
      const answer = page.locator('.staff-messages .message.staff-staff .body').filter({ hasText: agent.name });
      await expect(answer).toHaveText(`已交給 @${agent.name}。現在沒有連上你的電腦，工作先留著，連上後會自動開始。`);
      // To the answer, which is the end: from there the list goes along with the cards of earlier work that are still being read.
      await shoot(page, 'staff-card-' + name, [answer, card.locator('.task-reason'), card.getByRole('button', { name: /^停止工作：/ })]);

      // The Agent's own page has no button to stop work, so the sentence does not speak of one.
      await openPage(page, '#/agent/' + agent.id);
      await expect(page.locator('.facts .prompt')).toHaveText('本機測試用。', slow);
      await expect(card.locator('.task-status')).toHaveText('還不能做', slow);
      await expect(card.locator('.task-reason')).toHaveText(said.work.replace('；不想做了可以按「停止」。', '。'));
      await expect(card.getByRole('button', { name: /^停止工作：/ })).toHaveCount(0);
      await shoot(page, 'agent-page-' + name, [card.locator('.task-reason')]);

      const waiting = await openWaiting(page);
      const row = waiting.locator(`article[data-task="${work.id}"]`);
      await expect(row.locator('.task-status')).toHaveText('還不能做', slow);
      await expect(row.locator('.task-reason')).toHaveText(said.work);
      await shoot(page, 'waiting-' + name, [row.locator('.task-reason'), row.getByRole('button', { name: /^停止工作：/ })]);
    } finally {
      await cancel(page, [work.id, talk.id]);
    }
  });
}

test("the 幕僚's last answer stays in view when the cards of earlier work are read late", async ({ browser }) => {
  test.setTimeout(90_000);
  const page = await gina(browser, windows, wide);
  const { agent, work: first, talk } = await askTwice(page);
  const second = await askStaff(page, agent, '整理上週的待辦');
  await cancel(page, [first.id, second.id, talk.id]);
  const last = await askStaff(page, agent, '整理下週的待辦');
  // The answers to these reads wait until the conversation is open at its end.
  let send = () => { /* set below */ };
  const sent = new Promise<void>(resolve => { send = resolve; });
  const finished: string[] = [first.id, second.id].map(id => agentApiPaths.task(id));
  await page.route(url => finished.includes(url.pathname) || (url.pathname === agentApiPaths.tasks && url.searchParams.has('request_id')), async route => {
    await sent;
    await route.continue();
  });
  try {
    await openPage(page, '#/staff');
    await expect(page.getByRole('list', { name: '上手步驟' })).toBeVisible(slow);
    const card = (id: string) => page.locator(`.staff-messages article[data-task="${id}"]`);
    await expect(card(last.id).locator('.task-status')).toHaveText('還不能做', slow);
    for (const { id } of [first, second]) await expect(card(id)).toHaveCount(0);
    const question = page.locator('.staff-messages .message.staff-user').filter({ hasText: '整理上週的待辦' }).last();
    const answer = page.locator('.staff-messages .message.staff-staff .body').filter({ hasText: agent.name }).last();
    await answer.evaluate(element => { element.scrollIntoView({ block: 'center', behavior: 'instant' }); });
    await expect(answer).toBeInViewport({ ratio: 1 });
    // What comes under this question makes the list longer below what is in view.
    await expect(question).toBeInViewport({ ratio: 1 });

    send();
    for (const { id } of [first, second]) await expect(card(id).locator('.task-status')).toHaveText('已取消', slow);
    expect(await page.locator('.staff-messages').evaluate(list => list.scrollHeight > list.clientHeight)).toBe(true);
    await picture(page, 'staff-late-cards', [answer]);
  } finally {
    send();
    await cancel(page, [last.id]);
  }
});

test('connecting a computer, and revoking it: the card follows when she comes back to the window', async ({ browser }) => {
  test.setTimeout(60_000);
  const page = await gina(browser, windows, wide);
  const { work, talk } = await askTwice(page);
  let bridge = '';
  try {
    await openHome(page);
    const card = page.locator(`article[data-task="${work.id}"]`);
    await expect(card.locator('.task-status')).toHaveText('還不能做', slow);
    const back = () => page.evaluate(() => { window.dispatchEvent(new Event('focus')); });

    // Connected on the Mac, and it has not reported yet: her computer is off, as before.
    const paired = await page.request.post(bridgePaths.pair, { data: { device_name: '我的 Mac（假資料）' } });
    bridge = bridgePairResult.parse(await paired.json()).bridge.id;
    await back();
    await expect(card.locator('.task-status')).toHaveText('等待中', slow);
    await expect(card.locator('.task-reason')).toHaveText('等待中：你的電腦沒有連線，連上後會繼續。工作照常等待，不會取消。');
    await expect(page.locator('.board-hint')).toHaveCount(0);

    expect((await page.request.delete(bridgePaths.pair + '/' + bridge)).ok()).toBe(true);
    bridge = '';
    await back();
    await expect(card.locator('.task-status')).toHaveText('還不能做', slow);
    await expect(card.locator('.task-reason')).toHaveText(words.other.work);
  } finally {
    if (bridge) await page.request.delete(bridgePaths.pair + '/' + bridge);
    await cancel(page, [work.id, talk.id]);
  }
});

for (const { name, userAgent, viewport } of [
  { name: 'windows', userAgent: windows, viewport: wide },
  { name: 'phone', userAgent: iphone, viewport: narrow },
]) {
  test(`her Mac is on and has no AI to use: what to do there, seen from another device (${name})`, async ({ browser }) => {
    test.setTimeout(90_000);
    const page = await gina(browser, userAgent, viewport);
    const { work, talk } = await askTwice(page);
    let bridge = '';
    try {
      const answered = await page.request.post(bridgePaths.pair, { data: { device_name: '我的 Mac（假資料）' } });
      const paired = bridgePairResult.parse(await answered.json());
      bridge = paired.bridge.id;
      // The Mac counts as on for a few seconds after each report, so it reports again before every look.
      const shows = (sentence: Locator) => expect(async () => {
        const report = await page.request.post(bridgePaths.heartbeat, {
          headers: { authorization: 'Bearer ' + paired.token }, data: { accounts: [], running_task_ids: [] },
        });
        expect(report.status()).toBe(200);
        await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
        await expect(sentence).toHaveText(noAiThere, { timeout: 2_000 });
      }).toPass(slow);

      await openHome(page);
      const hint = page.locator('.board-hint');
      await shows(hint);
      // Nothing on this device can sign in for that Mac, so there is no link to the settings.
      await expect(hint.getByRole('link')).toHaveCount(0);
      await shoot(page, 'home-mac-no-ai-' + name, [hint]);

      const waiting = await openWaiting(page);
      const sentence = waiting.locator('.section-header + p');
      await shows(sentence);
      await expect(sentence.getByRole('link')).toHaveCount(0);
      await shoot(page, 'waiting-mac-no-ai-' + name, [sentence]);
    } finally {
      if (bridge) await page.request.delete(bridgePaths.pair + '/' + bridge);
      await cancel(page, [work.id, talk.id]);
    }
  });
}
