import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import { category, fromMore, moreList, rail, sidebar, signInHere } from './nav.ts';

const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const shot = async (page: Page, name: string) => { await page.screenshot({ path: test.info().outputPath(name + '.png') }); };
const onRail = (page: Page) => rail(page).locator('.rail-pins > button:visible .rail-label');
const inMore = (page: Page) => moreList(page).locator('.nav-item .label');
const pin = (page: Page, label: string) => moreList(page).getByRole('button', { name: '釘選到左側：' + label });
const unpin = (page: Page, label: string) => moreList(page).getByRole('button', { name: '取消釘選：' + label });

/** The page with made-up data: its pins are in this browser context only. Signing in happens on the main page. */
async function openMock(page: Page) {
  await page.goto(configUrl('webUrl') + '/');
  await signInHere(page);
  await page.goto(configUrl('mockUrl'));
  await expect(rail(page)).toBeVisible();
}

const screens = [
  { name: 'desktop', viewport: { width: 1440, height: 900 } },
  { name: 'phone', viewport: { width: 390, height: 844 } },
] as const;

/** Each row of 「更多」 with the address and the heading of the page it opens. */
const entries = [
  { label: '工作', hash: '#/work-items', heading: '我負責的工作項' },
  { label: '排程', hash: '#/schedules', heading: '排程' },
  { label: '知識庫', hash: '#/kb', heading: '知識庫' },
  { label: '技能庫', hash: '#/skills', heading: '我的技能' },
  { label: '決策紀錄', hash: '#/decisions', heading: '決策紀錄' },
];

for (const { name, viewport } of screens) {
  test.describe(name, () => {
    test.use({ viewport });

    test(`${name}: four entries on the bar, the other pages open from 「更多」`, async ({ page }) => {
      await openMock(page);
      await expect(onRail(page)).toHaveText(['首頁', 'Agent', '訊息', '更多']);
      await shot(page, name + '-home');

      await category(page, '更多');
      await expect(inMore(page)).toHaveText(entries.map(entry => entry.label));
      await shot(page, name + '-more');
      for (const { label, hash, heading } of entries) {
        await fromMore(page, label);
        await expect.poll(() => page.evaluate(() => location.hash)).toBe(hash);
        await expect(page.getByRole('heading', { name: heading, exact: true, level: 1 })).toBeVisible();
        await expect(moreList(page)).toHaveCount(0);
        await shot(page, name + '-open-' + hash.slice(2));
      }
    });

    test(`${name}: the bar and 「更多」 have names, list structure and enough contrast, with and without pins`, async ({ page }) => {
      await openMock(page);
      const problems = async () => (await new AxeBuilder({ page }).include('.nav-shell')
        .withRules(['color-contrast', 'button-name', 'list', 'listitem']).analyze())
        .violations.flatMap(violation => violation.nodes.map(node => `${violation.id} ${node.target.join(' ')}`));
      await category(page, '更多');
      await expect(moreList(page)).toBeVisible();
      expect(await problems()).toEqual([]);
      await pin(page, '工作').click();
      await expect(unpin(page, '工作')).toBeVisible();
      expect(await problems()).toEqual([]);
      await shot(page, name + '-accessibility');
    });
  });
}

test('desktop: pinned ones sit between 訊息 and 更多, can be reordered and unpinned, and survive a reload', async ({ page }) => {
  await openMock(page);
  await category(page, '更多');
  // Nothing else has a pin: not the fixed three, not 技能庫 or 決策紀錄.
  await expect(moreList(page).getByRole('button', { name: /^釘選到左側：/ })).toHaveCount(3);
  await pin(page, '知識庫').click();
  await pin(page, '工作').click();
  await expect(onRail(page)).toHaveText(['首頁', 'Agent', '訊息', '知識庫', '工作', '更多']);
  await moreList(page).getByRole('button', { name: '上移：工作' }).click();
  await expect(onRail(page)).toHaveText(['首頁', 'Agent', '訊息', '工作', '知識庫', '更多']);
  await shot(page, 'desktop-pinned');
  await page.reload();
  await expect(onRail(page)).toHaveText(['首頁', 'Agent', '訊息', '工作', '知識庫', '更多']);
  await category(page, '知識庫');
  await expect.poll(() => page.evaluate(() => location.hash)).toBe('#/kb');

  await category(page, '更多');
  await unpin(page, '工作').click();
  await unpin(page, '知識庫').click();
  await expect(onRail(page)).toHaveText(['首頁', 'Agent', '訊息', '更多']);
  await page.reload();
  await expect(onRail(page)).toHaveText(['首頁', 'Agent', '訊息', '更多']);
  await shot(page, 'desktop-unpinned');
});

test.describe('phone pins', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('phone: pinned ones go to the top of 「更多」, the bottom bar keeps its four entries', async ({ page }) => {
    await openMock(page);
    await category(page, '更多');
    await pin(page, '知識庫').click();
    await expect(inMore(page)).toHaveText(['知識庫', '工作', '排程', '技能庫', '決策紀錄']);
    await expect(onRail(page)).toHaveText(['首頁', 'Agent', '訊息', '更多']);
    await shot(page, 'phone-pinned');
    await page.reload();
    await expect(onRail(page)).toHaveText(['首頁', 'Agent', '訊息', '更多']);
    await category(page, '更多');
    await expect(inMore(page)).toHaveText(['知識庫', '工作', '排程', '技能庫', '決策紀錄']);
    await unpin(page, '知識庫').click();
    await expect(inMore(page)).toHaveText(['工作', '排程', '知識庫', '技能庫', '決策紀錄']);
    await shot(page, 'phone-unpinned');
  });
});

test('earlier addresses still open directly', async ({ page }) => {
  // Eight full loads of the app.
  test.info().setTimeout(test.info().timeout + 30_000);
  await openMock(page);
  const addresses = [
    ...entries,
    { hash: '#/work-items/claimable', heading: '可領取的工作項' },
    { hash: '#/graph', heading: '工作圖檢視' },
    { hash: '#/browse', heading: '公開頻道' },
  ];
  for (const { hash, heading } of addresses) {
    await page.goto(configUrl('mockUrl') + hash);
    await page.reload();
    await expect(page.getByRole('heading', { name: heading, exact: true, level: 1 })).toBeVisible();
    expect(await page.evaluate(() => location.hash)).toBe(hash);
  }
  await shot(page, 'earlier-address');
});

test('the number of my unfinished work items is on 「更多」, and on 工作 once it is pinned', async ({ page }) => {
  await page.goto('/?as=judy');
  await signInHere(page);
  await fromMore(page, '工作');
  const title = '選單數字-' + crypto.randomUUID().slice(0, 8);
  await page.getByRole('button', { name: '新增工作項' }).click();
  await page.getByRole('form', { name: '新增工作項' }).getByLabel('標題').fill(title);
  await page.getByRole('button', { name: '建立工作項' }).click();
  await expect(page.getByRole('row').filter({ hasText: title })).toBeVisible();

  const answer = await page.request.get('/api/graph?type=work_item&status=unfinished&mine=true&limit=1');
  expect(answer.status()).toBe(200);
  const { total } = await answer.json() as { total: number };
  expect(total).toBeGreaterThan(0);
  const counted = (label: string) => rail(page).getByRole('button', { name: new RegExp(`^${label}\\s*（${String(total)} 件）$`) });
  // Read again when the person moves to another category.
  await category(page, '首頁');
  await expect(counted('更多')).toBeVisible();
  await category(page, '更多');
  await expect(moreList(page).getByRole('button', { name: new RegExp(`^工作\\s*（${String(total)} 件）$`) })).toBeVisible();
  await shot(page, 'work-count-on-more');

  await pin(page, '工作').click();
  await expect(counted('工作')).toBeVisible();
  await expect(rail(page).getByRole('button', { name: '更多', exact: true })).toBeVisible();
  await shot(page, 'work-count-on-pinned');
  // The phone's bottom bar has no 工作, so the number is on 「更多」 there.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(counted('更多')).toBeVisible();
  await shot(page, 'work-count-phone');
  await unpin(page, '工作').click();
  await expect(pin(page, '工作')).toBeVisible();
});

test('「更多」 works with the keyboard alone, and pinning keeps the focus', async ({ page }) => {
  await openMock(page);
  await rail(page).getByRole('button', { name: /^更多/ }).focus();
  await page.keyboard.press('Enter');
  await expect(moreList(page)).toBeVisible();
  const schedules = moreList(page).getByRole('button', { name: '排程', exact: true });
  await schedules.focus();
  await page.keyboard.press('Tab');
  await expect(pin(page, '排程')).toBeFocused();
  await page.keyboard.press('Space');
  await expect(onRail(page)).toHaveText(['首頁', 'Agent', '訊息', '排程', '更多']);
  // The row went to the top of the list, and the focus with it.
  await expect(inMore(page)).toHaveText(['排程', '工作', '知識庫', '技能庫', '決策紀錄']);
  await expect(unpin(page, '排程')).toBeFocused();
  await shot(page, 'keyboard-pinned');
  await page.keyboard.press('Space');
  await expect(onRail(page)).toHaveText(['首頁', 'Agent', '訊息', '更多']);
  await expect(pin(page, '排程')).toBeFocused();

  await page.keyboard.press('Escape');
  await expect(moreList(page)).toHaveCount(0);
  await rail(page).getByRole('button', { name: /^更多/ }).focus();
  await page.keyboard.press('Enter');
  await moreList(page).getByRole('button', { name: '技能庫', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: '我的技能', level: 1 })).toBeVisible();
  // The page belongs to Agent, so that is the second column.
  await expect(sidebar(page).getByRole('heading', { name: 'Agent', exact: true, level: 2 })).toBeVisible();
});
