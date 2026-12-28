import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { agentApiPaths, staffRequestResult } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { bridgePairResult, bridgePaths } from '@brain-ripple/contracts/bridge';
import { dmApiPaths, dmSend, dmSendResult } from '@brain-ripple/contracts/dm';

import { closeContexts } from './close-contexts.ts';
import { asDesktopApp, everyBridge } from './desktop-fake.ts';
import { rail, sidebar, signInHere } from './nav.ts';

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
    start: '這台裝置接不了 AI。要 AI 替你做事，需要一台 Apple 晶片的 Mac（macOS 13.3 以上），在那台 Mac 裝 App 並連接。沒有的話先跳過，聊天、檔案、知識庫照常能用。',
    home: '還沒有能跑 AI 的電腦，Agent 現在不能替你做事。需要一台裝好 App 並連接的 Apple 晶片 Mac。',
    settings: 'Agent 在你自己的 Apple 晶片 Mac 上執行，用你的 AI 帳號。這台裝置不能接；要連接，請到那台 Mac 打開 App 的「設定」。',
    work: '現在做不了：你還沒有接上能跑 AI 的電腦。需要一台 Apple 晶片的 Mac，在那台 Mac 裝 App、登入並連接。這件工作先留著，接上以後會自動開始；不想做了可以按「停止」。',
  },
  mac: {
    start: '還沒有連接電腦。Apple 晶片的 Mac（macOS 13.3 以上）請下載 Mac App，在 App 裡連接。Intel Mac 不能用，先跳過就好。',
    home: '還沒有連接電腦，Agent 現在不能替你做事。',
    settings: '連接你的電腦後，Agent 會在你的電腦上，用你自己的 AI 帳號執行。帳號密碼不會離開你的電腦。只有 Apple 晶片的 Mac 能接。',
    work: '現在做不了：你還沒有接上能跑 AI 的電腦。Apple 晶片的 Mac 請下載 Mac App 來連接；Intel Mac 目前不能用。這件工作先留著，接上以後會自動開始；不想做了可以按「停止」。',
  },
  app: {
    start: '還沒有連接電腦。登入 Claude 或 Codex 後，到設定連接這台電腦。',
    home: '還沒有連線的電腦，Agent 工作會先等著。到設定連接這台電腦',
    settings: '連接你的電腦後，Agent 會在你的電腦上，用你自己的 AI 帳號執行。帳號密碼不會離開你的電腦。',
    work: '現在做不了：你還沒有接上能跑 AI 的電腦。到「設定」連接這台電腦。這件工作先留著，接上以後會自動開始；不想做了可以按「停止」。',
  },
} as const;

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

/** An Agent of her own, with one piece of work asked through the 幕僚 and one in its own conversation. */
async function askTwice(page: Page) {
  const tag = crypto.randomUUID().slice(0, 6);
  const created = await page.request.post('/api/agents', { data: agentCreate.parse({
    name: '整理助理 ' + tag, kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: '' },
    system_prompt: '本機測試用。', capability: { summary: '整理清單' }, scope: {},
  }) });
  expect(created.status(), await created.text()).toBe(201);
  const agent = agentDetail.parse(await created.json());
  const asked = await page.request.post(agentApiPaths.staffRequests, { data: { body: `@[${agent.name}](${agent.id}) 整理這週的待辦 ${tag}` } });
  expect(asked.status(), await asked.text()).toBe(201);
  const work = staffRequestResult.parse(await asked.json()).task;
  if (!work) throw new Error('the 幕僚 made no work of the request');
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
async function openPage(page: Page, hash: string) {
  await page.goto('/' + hash);
  await page.reload();
  // The join notice has a heading too while it is being checked; the rail is there only once the workspace is.
  await expect(rail(page)).toBeVisible(slow);
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible(slow);
  const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
  if (await close.isVisible()) await close.click();
}

/** On a phone the home page shows one column at a time. */
async function openHome(page: Page) {
  await openPage(page, '#/');
  const tab = page.getByRole('navigation', { name: '首頁的三欄' }).getByRole('button', { name: /^進行中/ });
  if (page.viewportSize()?.width === narrow.width) await tab.click();
}

async function picture(page: Page, name: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), name + ' fits the width').toBe(true);
  await page.screenshot({ path: test.info().outputPath(name + '.png') });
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
    test.setTimeout(90_000);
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
      await connect.getByRole('button', { name: '重新檢查連線' }).scrollIntoViewIfNeeded();
    }
    await picture(page, 'start-' + name);

    await openPage(page, '#/settings');
    await expect(page.locator('.settings > .section-header + p')).toHaveText(said.settings, slow);
    const here = device === 'other' ? 0 : 1;
    await expect(page.getByRole('form', { name: '連接這台電腦' })).toHaveCount(here);
    await expect(page.getByRole('heading', { name: '連接我的 AI' })).toHaveCount(here);
    await expect(page.getByRole('heading', { name: '已連線的電腦' })).toHaveCount(1);
    await picture(page, 'settings-' + name);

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
      await card.locator('.task-reason').scrollIntoViewIfNeeded();
      await picture(page, 'work-' + name);

      await openPage(page, '#/agent-dm/' + agent.id);
      await expect(page.locator(`.turn[data-task="${talk.id}"] .notice`)).toHaveText(said.work, slow);
      await expect(page.getByRole('button', { name: '停止', exact: true })).toBeVisible();
      await picture(page, 'conversation-' + name);
    } finally {
      await cancel(page, [work.id, talk.id]);
    }
  });
}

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
