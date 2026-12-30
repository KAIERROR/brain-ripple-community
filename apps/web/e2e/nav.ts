import { expect } from '@playwright/test';
import type { Locator, Page, TestInfo } from '@playwright/test';

export const sidebar = (page: Page) => page.getByRole('navigation', { name: '工作區' });
export const rail = (page: Page) => page.getByRole('group', { name: '大類' });

/** Resolves when the service answers `path`; ask before the action that sends the request. */
export const answered = (page: Page, path: string) => page.waitForResponse(response => new URL(response.url()).pathname === path);

/**
 * Fixture sign-in on a page showing the button. It is a chain of API calls ending with the join notice check, which a
 * loaded machine stretches past an expect's 5 s, so wait for that last answer before looking for the shell.
 */
export async function signInHere(page: Page) {
  const joined = answered(page, '/api/notice');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await joined;
  await expect(rail(page)).toBeVisible();
}

/** A button's whole name; a count may follow it. */
export const named = (label: string) => new RegExp('^' + label + '(\\s*（|$)');

/** Click a rail button: 首頁, Agent, 訊息, 更多 or 設定, or a category this person has pinned. */
export async function category(page: Page, label: string) {
  await rail(page).getByRole('button', { name: named(label) }).click();
}

/** Open the conversation with an Agent from the Agent list. */
export async function openAgent(page: Page, name: string) {
  await category(page, 'Agent');
  await sidebar(page).getByRole('button', { name, exact: true }).click();
}

/** A channel's topic menu in its title, opened: 全部主題, each topic with its unread count, then 「＋ 新主題…」. */
export async function topicList(page: Page) {
  const list = page.getByRole('group', { name: '選主題' });
  if (!await list.isVisible()) await page.getByRole('button', { name: /^主題：/ }).click();
  await expect(list).toBeVisible();
  return list;
}

/** A check on the topic menu's list, opened for it and closed after, so the open list lies over nothing the test clicks next. */
export async function inTopics(page: Page, check: (list: Locator) => Promise<unknown>) {
  const list = await topicList(page);
  try {
    await check(list);
  } finally {
    if (await list.isVisible()) await page.getByRole('button', { name: /^主題：/ }).click();
  }
}

/** Opens a topic of the channel shown from its title's menu; the name may start the button, before its unread count. */
export async function pickTopic(page: Page, name: string | RegExp) {
  await (await topicList(page)).getByRole('button', { name: typeof name === 'string' ? new RegExp('^' + name.replace(/[.*+?^${}()|[\]\\#]/g, '\\$&') + '(\\s|$)') : name }).click();
}

/** Starts a topic not in the list yet: 「＋ 新主題…」 in the title's menu, then its name and Enter. */
export async function newTopic(page: Page, name: string) {
  await (await topicList(page)).getByRole('button', { name: '＋ 新主題…' }).click();
  const field = page.getByRole('textbox', { name: '新主題的名稱' });
  await field.fill(name);
  await field.press('Enter');
  await expect(page.getByRole('button', { name: /^主題：/ }).locator('.label')).toHaveText('主題：' + name);
}

/** A channel's 「⋯」 at the end of its title, opened: what 「Agent 自動發言」 is, then 邀同事 and 頻道設定. */
export async function channelMore(page: Page) {
  const list = page.getByRole('group', { name: '頻道的更多選項' });
  if (!await list.isVisible()) await page.getByRole('button', { name: /^更多選項，Agent 自動發言/ }).click();
  await expect(list).toBeVisible();
  return list;
}

/** The one 「＋」 beside the search box of 訊息, opened: 建立頻道, 新私訊, 瀏覽公開頻道. */
export async function messageAdd(page: Page) {
  const list = page.getByRole('group', { name: '新增頻道或私訊' });
  if (!await list.isVisible()) await page.getByRole('button', { name: '新增頻道或私訊' }).click();
  await expect(list).toBeVisible();
  return list;
}

/** The folded group of archived channels at the end of 訊息, unfolded. */
export async function archivedChannels(page: Page) {
  const group = sidebar(page).locator('details.archived-channels');
  if (await group.getAttribute('open') === null) await group.locator('summary').click();
  await expect(group).toHaveAttribute('open', '');
  return group;
}

export const moreList = (page: Page) => page.getByRole('list', { name: '更多項目' });

/** Open 「更多」 (unless it is open: a second click closes it) and click a row: 排程, 知識庫, 資料表, 技能庫 or 決策紀錄. They are
 *  there whether pinned or not; 工作 is there only for who pinned it. */
export async function fromMore(page: Page, label: string) {
  if (!await moreList(page).isVisible()) await category(page, '更多');
  await moreList(page).getByRole('button', { name: named(label) }).click();
}

/** 「篩選」 of the Agent list: 全部 or 未讀, then Escape closes the menu. */
export async function showAgents(page: Page, which: '全部' | '未讀') {
  const filter = sidebar(page).locator('details.agent-filter');
  await filter.locator('summary').click();
  await filter.getByRole('group', { name: '顯示哪些 Agent' }).getByRole('button', { name: new RegExp('^' + which) }).click();
  await page.keyboard.press('Escape');
  await expect(filter).not.toHaveAttribute('open');
}

/** Open 我負責的工作項 as someone who has not pinned 工作: the link at the end of the home page, then the second column. */
export async function openWork(page: Page) {
  await category(page, '首頁');
  await page.getByRole('link', { name: '全部工作項和決策' }).click();
  await sidebar(page).getByRole('button', { name: '我負責的工作項' }).click();
}

/** Pictures of a question at both widths. The phone is taller than a real one, so the bar at the bottom covers nothing.
 * `take` saves one of them; pass `picture` of picture.ts to check first that nothing lies over the question. */
export async function questionAtBothWidths(page: Page, question: Locator, testInfo: TestInfo, name: string,
  take: (file: string) => Promise<unknown> = file => page.screenshot({ path: testInfo.outputPath(file + '.png') })) {
  const desktop = page.viewportSize() ?? { width: 1280, height: 720 };
  for (const [size, file] of [[desktop, name], [{ width: 390, height: 1300 }, name + '-phone']] as const) {
    await page.setViewportSize(size);
    // At phone width an open second column lies over the page; 「收起」 shows only when there is one to close.
    const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
    if (await close.isVisible()) await close.click();
    // To the middle: scrolled to an edge, a part of a pixel stays outside and the question never counts as fully in view.
    await question.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
    await expect(question).toBeInViewport({ ratio: 1 });
    // In view is not enough, something may lie over it: a trial click only checks that the button would get the click.
    await question.getByRole('button').first().click({ trial: true });
    await take(file);
  }
  await page.setViewportSize(desktop);
}

/** The page takes the device it is open on for a Mac, whatever the tests run on. Ask before the page is opened. */
export const onAMac = (page: Page) => page.addInitScript(() => {
  Object.defineProperty(navigator, 'userAgent', { get: () => 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' });
});
