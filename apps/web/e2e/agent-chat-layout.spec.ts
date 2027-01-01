import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import { agentCreate, agentDetail } from '@brain-ripple/contracts/agents';
import { channelCreate, channelRecord } from '@brain-ripple/contracts/chat';
import { dmApiPaths } from '@brain-ripple/contracts/dm';

import { category, openAgent, sidebar, signInHere } from './nav.ts';

const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const fixture = (name: string) => decodeURIComponent(new URL('./fixtures/s5a-files/' + name, import.meta.url).pathname);
const slow = { timeout: 15_000 };
const shot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(name + '.png') });

async function contrast(page: Page) {
  const result = await new AxeBuilder({ page }).withRules(['color-contrast']).analyze();
  return result.violations.flatMap(violation => violation.nodes.map(node => `${node.target.join(' ')}: ${node.failureSummary ?? ''}`));
}

/** The page with made-up data, the conversation open and the second column out of the way. */
async function openMock(page: Page, who: string | null) {
  await page.goto(configUrl('webUrl') + '/');
  await signInHere(page);
  await page.goto(configUrl('mockUrl'));
  if (who) {
    await openAgent(page, who);
  } else {
    await category(page, 'Agent');
    await sidebar(page).getByRole('button', { name: /^我的幕僚/ }).click();
  }
  await expect(page.getByRole('heading', { level: 1, name: who ? '私訊：' + who : '我的幕僚', exact: true })).toBeVisible();
  const close = sidebar(page).getByRole('button', { name: '收起' });
  if (await close.isVisible()) await close.click();
}

/** Every button and field of the composer is big enough to press, and nothing is wider than the window. */
async function fits(page: Page) {
  const small = await page.locator('.chat-header button:visible, .composer-box button:visible, .composer-box select:visible').evaluateAll(
    found => found.map(element => ({ name: element.getAttribute('aria-label') ?? element.textContent, box: element.getBoundingClientRect() }))
      .filter(({ box }) => box.width < 40 || box.height < 40 || box.left < 0 || box.right > window.innerWidth).map(({ name }) => name));
  expect(small).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

for (const [size, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const) {
  test(`the conversation with an Agent: title bar, messages, menus and stop fit (${size})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openMock(page, '研究助理');
    const form = page.getByRole('form', { name: '私訊 Agent' });
    await expect(page.getByRole('button', { name: 'Agent 設定，2 則記憶待確認', exact: true })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Agent 分頁' })).toHaveCount(0);
    await expect(form.getByRole('button', { name: '送出', exact: true })).toBeInViewport({ ratio: 1 });
    await fits(page);
    await shot(page, `1-empty-${size}`);

    const input = page.getByRole('textbox', { name: '給 Agent 的訊息' });
    await input.fill('幫我整理三點');
    await input.press('Enter');
    await expect(page.locator('.staff-staff').last()).toContainText('的回答（假資料）', slow);
    await expect(form.getByRole('button', { name: '送出', exact: true })).toBeVisible();
    // What the person wrote is on the right, the answer on the left with the Agent's picture.
    const [mine, answer, picture] = await Promise.all([page.locator('.staff-user > .body').last().boundingBox(),
      page.locator('.staff-staff > .body').last().boundingBox(), page.locator('.staff-staff .agent-avatar').last().boundingBox()]);
    expect(mine && answer && mine.x > answer.x).toBe(true);
    expect(picture && answer && picture.x + picture.width <= answer.x).toBe(true);
    await shot(page, `2-conversation-${size}`);

    await form.getByRole('button', { name: '加入內容' }).click();
    const add = form.getByRole('group', { name: '加入內容' });
    for (const name of ['附檔', '＋ 新對話', '打 / 看指令']) await expect(add.getByRole('button', { name, exact: true })).toBeVisible();
    await expect(add.getByLabel('背景頻道')).toBeInViewport({ ratio: 1 });
    await fits(page);
    expect(await contrast(page)).toEqual([]);
    await shot(page, `3-add-menu-${size}`);

    await form.getByRole('button', { name: '自動判斷權限' }).click();
    await expect(add).toBeHidden();
    const levels = form.getByRole('group', { name: '自動判斷權限' });
    await expect(levels).toContainText('只能調低，不能高於自動判斷的上限。A3 對外動作會跳核准卡；你先前允許過的工具或 App，可能不再問。');
    await levels.getByLabel('資料等級').selectOption('public');
    await fits(page);
    expect(await contrast(page)).toEqual([]);
    await shot(page, `4-levels-menu-${size}`);
    await levels.getByLabel('資料等級').selectOption('');
    await page.keyboard.press('Escape');

    await input.fill('[慢] 整理這週的會議');
    await input.press('Enter');
    const stop = form.getByRole('button', { name: '停止', exact: true });
    await expect(stop).toBeInViewport({ ratio: 1 });
    await expect(form.getByRole('button', { name: '排入' })).toBeVisible();
    await expect(form.getByRole('button', { name: '送出', exact: true })).toHaveCount(0);
    await fits(page);
    await shot(page, `5-working-${size}`);
    await stop.click();
    await expect(form.getByRole('button', { name: '送出', exact: true })).toBeVisible(slow);
  });

  test(`the conversation with 我的幕僚 looks the same and keeps its own choices (${size})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openMock(page, null);
    const form = page.getByRole('form', { name: '對幕僚說' });
    await expect(page.locator('.chat-header')).toContainText('替你分派、追進度');
    await expect(form.getByRole('button', { name: '送出', exact: true })).toBeInViewport({ ratio: 1 });
    await fits(page);
    await shot(page, `1-empty-${size}`);

    await form.getByRole('button', { name: '加入內容' }).click();
    await expect(form.getByLabel('背景頻道')).toBeVisible();
    await expect(form.getByLabel('主題')).toHaveCount(0);
    await form.getByLabel('背景頻道').selectOption({ index: 1 });
    await expect(form.getByLabel('主題')).toBeVisible();
    await fits(page);
    await shot(page, `2-add-menu-${size}`);
    await page.keyboard.press('Escape');
    await expect(form.getByText('背景頻道：#')).toBeVisible();
    await form.getByRole('button', { name: '移除背景' }).click();
    await expect(form.getByText('背景頻道：#')).toHaveCount(0);

    await form.getByRole('button', { name: '自動判斷權限' }).click();
    await form.getByLabel('動作等級').selectOption('A0');
    expect(await contrast(page)).toEqual([]);
    await shot(page, `3-levels-menu-${size}`);
    await page.keyboard.press('Escape');
    await expect(form.getByRole('button', { name: /^動作最高到 A0/ })).toBeVisible();
    await fits(page);
  });
}

test('a conversation with a confidential file says before sending that the personal AI account is used, with every menu closed', async ({ page }) => {
  await openMock(page, '研究助理');
  const form = page.getByRole('form', { name: '私訊 Agent' });
  const notice = form.getByText('將送到你的個人 AI 帳號');
  await expect(notice).toHaveCount(0);
  await page.getByLabel('選擇附檔').setInputFiles([fixture('機密-報價.md')]);
  await expect(notice).toBeVisible(slow);
  await expect(form.getByRole('group', { name: '加入內容' })).toBeHidden();
  await expect(form.getByRole('group', { name: '自動判斷權限' })).toBeHidden();
  await shot(page, 'confidential-notice');
  // The file is one line with its level, its state and the button that removes it, at either width.
  const file = form.getByRole('list', { name: '附檔' }).getByRole('listitem').filter({ hasText: '機密-報價.md' });
  await expect(file).toContainText('已上傳', slow);
  for (const [size, width, height] of [['desktop', 1280, 720], ['phone', 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await expect.poll(async () => (await file.boundingBox())?.height ?? Infinity).toBeLessThanOrEqual(44);
    await shot(page, 'attached-file-' + size);
  }
  // Send keeps its colour while there is nothing to send, only fainter, and is at full strength with text.
  const send = form.locator('.send-button');
  const colour = () => send.evaluate(button => getComputedStyle(button).backgroundColor);
  await expect(send).toBeDisabled();
  await expect(send).toHaveCSS('opacity', '0.45');
  const faint = await colour();
  await form.getByRole('textbox').fill('整理這份報價');
  await expect(send).toBeEnabled();
  await expect(send).toHaveCSS('opacity', '1');
  await expect.poll(colour).toBe(faint);
  await shot(page, 'ready-to-send-phone');
});

test('the composer menus work with the keyboard alone, and what was chosen can be taken back beside the box', async ({ page }) => {
  await openMock(page, '研究助理');
  const form = page.getByRole('form', { name: '私訊 Agent' });
  const trigger = form.getByRole('button', { name: '加入內容' });
  const panel = form.getByRole('group', { name: '加入內容' });
  await trigger.focus();
  await page.keyboard.press('Enter');
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Tab');
  await expect(panel.getByRole('button', { name: '附檔' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(trigger).toBeFocused();

  // Moving on with Tab closes it too.
  await page.keyboard.press('Enter');
  await panel.getByLabel('背景頻道').focus();
  await page.keyboard.press('Tab');
  await expect(panel).toBeHidden();
  await expect(form.getByRole('button', { name: '自動判斷權限' })).toBeFocused();

  await trigger.click();
  await panel.getByRole('button', { name: '＋ 新對話' }).click();
  await expect(panel).toBeHidden();
  await expect(form.getByText('下一則不帶前面的對話')).toBeVisible();
  await form.getByRole('button', { name: '取消新對話' }).click();
  await expect(form.getByText('下一則不帶前面的對話')).toHaveCount(0);

  // 「/」 from the menu only fits an empty box: typed text is never replaced.
  await trigger.click();
  await panel.getByRole('button', { name: '打 / 看指令' }).click();
  await expect(form.getByRole('list', { name: '指令' })).toBeVisible();
  await page.getByRole('textbox', { name: '給 Agent 的訊息' }).fill('先寫一句');
  await trigger.click();
  await expect(panel.getByRole('button', { name: '打 / 看指令' })).toBeDisabled();
});

test('what is sent did not change: the same fields and defaults, and a limit only when the person lowered it', async ({ page }) => {
  await page.goto('/?as=frank');
  await signInHere(page);
  const tag = crypto.randomUUID().slice(0, 6);
  const room = await page.request.post('/api/channels', { data: channelCreate.parse({ name: 'Layout ' + tag, visibility: 'private', member_ids: [] }) });
  expect(room.status()).toBe(201);
  const channel = channelRecord.parse(await room.json());
  const created = await page.request.post('/api/agents', { data: agentCreate.parse({
    name: 'Layout ' + tag, kind: 'personal', runtime: 'bridge', model: { engine: 'claude', model: '' },
    system_prompt: '本機測試用。', capability: { summary: '本機測試' }, scope: {},
  }) });
  expect(created.status()).toBe(201);
  const agent = agentDetail.parse(await created.json());
  await page.reload();

  // Keeps each request and refuses it, so the text and the choices stay in the composer for the next one.
  const sent: unknown[] = [];
  const keep = (path: string) => page.route(url => url.pathname === path, async route => {
    if (route.request().method() !== 'POST') { await route.fallback(); return; }
    sent.push(route.request().postDataJSON());
    await route.fulfill({ status: 500, json: {} });
  });
  await keep(dmApiPaths.messages(agent.id));
  await keep(agentApiPaths.staffRequests);
  const send = async (form: ReturnType<Page['getByRole']>) => {
    const before = sent.length;
    await form.getByRole('button', { name: '送出', exact: true }).click();
    await expect.poll(() => sent.length).toBe(before + 1);
    await expect(form.getByRole('button', { name: '送出', exact: true })).toBeEnabled();
    return sent.at(-1);
  };
  const number: unknown = expect.any(String);

  await openAgent(page, agent.name);
  const dm = page.getByRole('form', { name: '私訊 Agent' });
  await page.getByRole('textbox', { name: '給 Agent 的訊息' }).fill('第一則');
  expect(await send(dm)).toEqual({ client_key: number, body: '第一則', attachment_ids: [], conversation: 'continue' });
  await dm.getByRole('button', { name: '自動判斷權限' }).click();
  await dm.getByLabel('動作上限').selectOption('A0');
  await dm.getByLabel('資料等級').selectOption('public');
  await dm.getByRole('button', { name: '加入內容' }).click();
  await dm.getByLabel('背景頻道').selectOption(channel.id);
  await dm.getByRole('button', { name: '＋ 新對話' }).click();
  expect(await send(dm)).toEqual({ client_key: number, body: '第一則', attachment_ids: [], conversation: 'new', advanced: {
    action_level: 'A0', data_level: 'public', context: { message_ids: [], source_ids: [], channel_id: channel.id },
  } });

  await category(page, 'Agent');
  await sidebar(page).getByRole('button', { name: /^我的幕僚/ }).click();
  const staff = page.getByRole('form', { name: '對幕僚說' });
  await page.getByRole('textbox', { name: '給幕僚的訊息' }).fill('第二則');
  expect(await send(staff)).toEqual({ client_key: number, body: '第二則', context: { message_ids: [], source_ids: [] } });
  await staff.getByRole('button', { name: '自動判斷權限' }).click();
  await staff.getByLabel('動作等級').selectOption('A0');
  await staff.getByLabel('資料等級').selectOption('public');
  await staff.getByRole('button', { name: '加入內容' }).click();
  await staff.getByLabel('背景頻道').selectOption(channel.id);
  await staff.getByLabel('主題').fill('預算');
  expect(await send(staff)).toEqual({ client_key: number, body: '第二則', action_level: 'A0', data_level: 'public',
    context: { message_ids: [], source_ids: [], channel_id: channel.id, topic: '預算' } });
});
