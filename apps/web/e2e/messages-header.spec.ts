import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { category, channelMore, inTopics, messageAdd, newTopic, pickTopic, sidebar, signInHere, topicList } from './nav.ts';

// playwright.config.ts metadata: the main page (the only origin the sign-in fixture trusts) and the mock page.
const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const messages = (page: Page) => page.getByRole('list', { name: '訊息' });
const shot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(name) });

/** Text below 4.5:1 against what is behind it, in the parts named. */
async function lowContrast(page: Page, ...parts: string[]) {
  let builder = new AxeBuilder({ page }).withRules(['color-contrast']);
  for (const part of parts) builder = builder.include(part);
  const result = await builder.analyze();
  return result.violations.flatMap(violation => violation.nodes.map(node => `${node.target.join(' ')}: ${node.failureSummary ?? ''}`));
}

/** How far the text runs past its box: above 0 means it is cut. */
const cutBy = (item: Locator) => item.evaluate(node => node.scrollWidth - node.clientWidth);

/** How much narrower a title is than its words. A part of a pixel already ends it in 「…」, and scrollWidth rounds that away. */
const narrowerThanWords = (item: Locator) => item.evaluate(node => {
  const whole = node.cloneNode(true) as HTMLElement;
  whole.style.cssText = 'position: absolute; visibility: hidden; width: max-content; max-width: none';
  // Before it, not after: a style may ask what comes right after the title.
  node.before(whole);
  const missing = whole.getBoundingClientRect().width - node.getBoundingClientRect().width;
  whole.remove();
  return missing;
});

/** How far a box runs past the left and the right of the screen, as the page stood before anything scrolled it sideways. */
const pastScreen = (item: Locator) => item.evaluate(node => {
  const box = node.getBoundingClientRect();
  let scrolled = window.scrollX;
  for (let parent = node.parentElement; parent; parent = parent.parentElement) {
    if (parent !== document.documentElement && parent !== document.body) scrolled += parent.scrollLeft;
  }
  return { left: Math.max(0, -(box.left + scrolled)), right: Math.max(0, box.right + scrolled - window.innerWidth) };
});

/** Below 1100 px the second column opens over the page when 「訊息」 is clicked; it is closed to see the conversation. */
async function closeColumn(page: Page) {
  const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
  if (await close.isVisible()) await close.click();
}

for (const width of [720, 1120]) {
  test(`頻道標題列與輸入框（${String(width)} 寬）：⋯ 打開、鎖住的訊息、全部主題裡打字各留一張圖；灰字對比 4.5:1 以上；主題名太長時只截主題（假資料）`, async ({ page }) => {
    test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '只在本機預覽的假資料提供。');
    await page.setViewportSize({ width, height: 900 });
    await page.goto(configUrl('webUrl') + '/');
    await signInHere(page);
    await page.goto(configUrl('mockUrl'));
    await category(page, '訊息');
    await closeColumn(page);
    const title = page.getByRole('heading', { name: '# 產品' });
    await expect(title).toBeVisible();

    // 全部主題: a locked Agent reply shows its tag, and typing says under the box which topic the message goes to.
    await pickTopic(page, '全部主題');
    const locked = messages(page).locator('li.message', { hasText: '這題涉及金額，我不能自動回。已請負責人確認' });
    await expect(locked.locator('.meta')).toContainText('🔒 鎖住：金額');
    await locked.scrollIntoViewIfNeeded();
    await page.getByRole('textbox', { name: '訊息' }).fill('看一下這段');
    await expect(page.locator('.composer .destination')).toHaveText(/^送到主題「.+」$/);
    await shot(page, `messages-${String(width)}-all-topics-typing.png`);
    expect(await lowContrast(page, '.conversation-header', '.composer', '.agent-message')).toEqual([]);

    // ⋯ open: what 「Agent 自動發言」 is and what it means here, readable.
    const more = await channelMore(page);
    await expect(more.getByRole('note')).toContainText('Agent 自動發言（還沒開放）：開');
    await expect(more.getByRole('note')).toContainText('這個功能還沒開放，Agent 只在被 @ 時回覆。要關掉請到頻道設定。');
    await shot(page, `messages-${String(width)}-more-open.png`);
    expect(await lowContrast(page, '.conversation-header')).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(more).toHaveCount(0);

    // A topic name too long for the row: the topic is cut, the channel's name and the words at the end stay whole.
    await newTopic(page, '這是一個名字非常非常長的主題，用來看標題列放不下時先截掉哪一段，頻道名稱和右邊的字都要完整');
    expect(await cutBy(page.locator('.topic-menu-open .label')), 'the topic is cut').toBeGreaterThan(0);
    expect(await narrowerThanWords(title), 'the channel name is cut').toBeLessThan(0.01);
    for (const item of await page.locator('.conversation-header .header-end > *').all()) {
      expect(await cutBy(item), 'a word at the end of the row is cut').toBeLessThanOrEqual(0);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 'the page runs past the screen').toBeLessThanOrEqual(0);
    await shot(page, `messages-${String(width)}-long-topic.png`);
  });
}

for (const width of [390, 720, 1120]) {
  test(`⋯ 選單打開時外框在畫面內（${String(width)} 寬，假資料）`, async ({ page }) => {
    test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '只在本機預覽的假資料提供。');
    await page.setViewportSize({ width, height: 900 });
    await page.goto(configUrl('webUrl') + '/');
    await signInHere(page);
    await page.goto(configUrl('mockUrl'));
    await category(page, '訊息');
    await closeColumn(page);
    await expect(page.getByRole('heading', { name: '# 產品' })).toBeVisible();
    const more = await channelMore(page);
    await expect(more.getByRole('button', { name: '頻道設定' })).toBeVisible();
    await shot(page, `messages-${String(width)}-more-in-screen.png`);
    expect(await pastScreen(more), 'the menu runs past the screen').toEqual({ left: 0, right: 0 });
  });
}

test('主題清單打開時外框在畫面內（320、390、720、1120 寬，假資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '只在本機預覽的假資料提供。');
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(configUrl('webUrl') + '/');
  await signInHere(page);
  await page.goto(configUrl('mockUrl'));
  await category(page, '訊息');
  await closeColumn(page);
  await expect(page.getByRole('heading', { name: '# 產品' })).toBeVisible();
  // A short topic keeps its button beside the channel's name, which is where the list would start too far right.
  await pickTopic(page, '全部主題');
  for (const width of [320, 390, 720, 1120]) {
    await page.setViewportSize({ width, height: 900 });
    await inTopics(page, async list => {
      await shot(page, `messages-${String(width)}-topics-in-screen.png`);
      expect(await pastScreen(list), `the topic list runs past the screen at ${String(width)} wide`).toEqual({ left: 0, right: 0 });
    });
  }
});

/** Where the topic list stands against its button: `left` is 0 when both start at the same place, `gap` is the space between them. */
async function fromButton(page: Page, list: Locator) {
  const button = await page.getByRole('button', { name: /^主題：/ }).evaluate(node => {
    const { left, bottom } = node.getBoundingClientRect();
    return { left, bottom };
  });
  return list.evaluate((node, from) => {
    const box = node.getBoundingClientRect();
    return { left: Math.abs(box.left - from.left), gap: box.top - from.bottom };
  }, button);
}

test('頻道名很長時，主題清單仍在按鈕正下方而且不超出畫面（760、1120 寬，假資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '只在本機預覽的假資料提供。');
  await page.setViewportSize({ width: 760, height: 900 });
  await page.goto(configUrl('webUrl') + '/');
  await signInHere(page);
  await page.goto(configUrl('mockUrl'));
  await category(page, '訊息');
  await closeColumn(page);
  const directlyUnder = async (list: Locator, name: string, width: number) => {
    const { left, gap } = await fromButton(page, list);
    expect(left, `${name}: the list starts away from its button at ${String(width)} wide`).toBeLessThan(1);
    expect(gap, `${name}: the list covers its button at ${String(width)} wide`).toBeGreaterThanOrEqual(0);
    expect(gap, `${name}: the list is far below its button at ${String(width)} wide`).toBeLessThan(8);
  };

  // A short name: nothing is cut and the list opens right under its button.
  const short = page.getByRole('heading', { name: '# 產品' });
  await expect(short).toBeVisible();
  await pickTopic(page, '全部主題');
  for (const width of [760, 1120]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await narrowerThanWords(short), `the short channel name is cut at ${String(width)} wide`).toBeLessThan(0.01);
    await inTopics(page, list => directlyUnder(list, 'short name', width));
  }

  // 30 characters, and no 「Agent 自動發言」 in the row, so the name has the most room to push the button to the right.
  const long = '客戶成功與產品設計每週同步討論以及跨部門專案進度追蹤公告頻道';
  await page.setViewportSize({ width: 1120, height: 900 });
  await (await messageAdd(page)).getByRole('button', { name: '建立頻道' }).click();
  await page.getByLabel('名稱').fill(long);
  await page.getByRole('button', { name: '建立頻道', exact: true }).click();
  const title = page.getByRole('heading', { name: '# ' + long });
  await expect(title).toBeVisible();
  await expect(page.locator('.conversation-header .auto-speak')).toHaveCount(0);
  for (const width of [1120, 760]) {
    await page.setViewportSize({ width, height: 900 });
    await closeColumn(page);
    await inTopics(page, async list => {
      await shot(page, `messages-${String(width)}-long-channel-topics.png`);
      expect(await pastScreen(list), `the topic list runs past the screen at ${String(width)} wide`).toEqual({ left: 0, right: 0 });
      await directlyUnder(list, 'long name', width);
    });
  }
  await expect(title, 'the whole name shows when the pointer rests on the cut one').toHaveAttribute('title', '# ' + long);
});

test('主題很多時，主題清單不長過畫面，而且捲得到最後一個（390、1120 寬，假資料）', async ({ page }) => {
  test.skip(process.env['PLAYWRIGHT_USE_DEMO'] === '1', '只在本機預覽的假資料提供。');
  const height = 600;
  await page.setViewportSize({ width: 1120, height });
  await page.goto(configUrl('webUrl') + '/');
  await signInHere(page);
  await page.goto(configUrl('mockUrl'));
  await category(page, '訊息');
  await expect(page.getByRole('heading', { name: '# 產品' })).toBeVisible();
  for (let index = 1; index <= 12; index += 1) {
    const topic = `議題 ${String(index)}`;
    await newTopic(page, topic);
    await page.getByRole('textbox', { name: '訊息', exact: true }).fill(`${topic} 的第一則`);
    await page.getByRole('button', { name: '送出', exact: true }).click();
    await expect(messages(page).getByText(`${topic} 的第一則`)).toBeVisible();
  }
  await pickTopic(page, '全部主題');
  for (const width of [1120, 390]) {
    await page.setViewportSize({ width, height });
    await closeColumn(page);
    const list = await topicList(page);
    await expect(list.getByRole('button', { name: /^議題 \d+/ })).toHaveCount(12);
    await shot(page, `messages-${String(width)}-many-topics.png`);
    // How far the list ends below the screen, before anything scrolls.
    const below = await list.evaluate(node => node.getBoundingClientRect().bottom - window.innerHeight);
    expect(below, `the topic list runs past the bottom of the screen at ${String(width)} wide`).toBeLessThanOrEqual(0);
    const last = list.getByRole('button').last();
    await expect(last).toHaveText('＋ 新主題…');
    await expect(last).not.toBeInViewport();
    await list.hover();
    await page.mouse.wheel(0, 5000);
    await expect(last).toBeInViewport({ ratio: 1 });
    await shot(page, `messages-${String(width)}-many-topics-end.png`);
    await page.getByRole('button', { name: /^主題：/ }).click();
    await expect(list).toHaveCount(0);
  }
});
