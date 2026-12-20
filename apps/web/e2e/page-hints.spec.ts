import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import { category, fromMore, openAgent, rail, sidebar, signInHere } from './nav.ts';

const configUrl = (key: 'webUrl' | 'mockUrl') => String((test.info().config.metadata as Record<string, unknown>)[key]);
const shot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(name + '.png') });
const hints = (page: Page) => page.locator('.page-hint');

/** On a phone the second column opens over the page. */
async function closeColumn(page: Page) {
  const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
  if (await close.isVisible()) await close.click();
}

/** The link is at the end of the last column of the home page; a phone shows one column at a time. */
async function openAllWork(page: Page) {
  await category(page, '首頁');
  await closeColumn(page);
  const waiting = page.getByRole('navigation', { name: '首頁的三欄' }).getByRole('button', { name: /^等待中/ });
  if (await waiting.isVisible()) await waiting.click();
  await page.getByRole('link', { name: '全部工作項和決策' }).click();
}

/** Every section with its line, how a person gets there, and the heading of the page that opens. */
const sections = [
  { file: 'home', heading: '首頁', hint: '等你決定的事、正在進行的工作，都列在這一頁。', open: (page: Page) => category(page, '首頁') },
  { file: 'agent', heading: '私訊：寫作助理', hint: '在這裡和你的 Agent 說話，或新增一個。', open: (page: Page) => openAgent(page, '寫作助理') },
  { file: 'messages', heading: '# 產品', hint: '在這裡和同事用頻道、私訊討論。', open: (page: Page) => category(page, '訊息') },
  { file: 'schedules', heading: '排程', hint: '在這裡安排 Agent 在固定時間做的事。', open: (page: Page) => fromMore(page, '排程') },
  { file: 'knowledge', heading: '知識庫', hint: '在這裡看 Agent 回答時會查的公司文件。', open: (page: Page) => fromMore(page, '知識庫') },
  { file: 'tables', heading: '資料表', hint: '在這裡和同事一起填、一起查資料表。', open: (page: Page) => fromMore(page, '資料表') },
  { file: 'work', heading: '工作項', hint: '在這裡看工作的進度，和做過的決定。', open: openAllWork },
];

async function open(page: Page, section: typeof sections[number]) {
  await section.open(page);
  await expect(page.getByRole('heading', { level: 1, name: section.heading, exact: true })).toBeVisible();
  await closeColumn(page);
}

for (const [size, viewport] of [['desktop', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844 }]] as const) {
  test.describe(size, () => {
    test.use({ viewport });

    test(`${size}: every section says what it is for the first time only, in full and apart from the page`, async ({ page }) => {
      // Two full loads of the app, then every section twice.
      test.info().setTimeout(test.info().timeout + 45_000);
      await page.goto(configUrl('webUrl') + '/');
      await signInHere(page);
      // The page with made-up data. It is another origin, so nothing was seen there yet.
      await page.goto(configUrl('mockUrl'));
      await expect(rail(page)).toBeVisible();

      for (const section of sections) {
        if (section.file !== 'home') await open(page, section);
        await expect(hints(page)).toHaveCount(1);
        const line = hints(page).getByText(section.hint, { exact: true });
        await expect(line).toBeInViewport({ ratio: 1 });
        const close = hints(page).getByRole('button', { name: '關掉說明' });
        await expect(close).toBeInViewport({ ratio: 1 });
        // Nothing lies over the button: a trial click only checks that it would get the click.
        await close.click({ trial: true });
        const box = await close.boundingBox();
        expect(Math.min(box?.width ?? 0, box?.height ?? 0), section.file).toBeGreaterThanOrEqual(40);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), section.file).toBeLessThanOrEqual(0);
        // The page scrolls inside this box, so content that is too wide never widens the document.
        expect(await page.locator('.workspace > .main').evaluate(main => main.scrollWidth - main.clientWidth), section.file).toBeLessThanOrEqual(0);
        const { violations } = await new AxeBuilder({ page }).include('.page-hint').withRules(['color-contrast', 'button-name']).analyze();
        expect(violations.map(violation => violation.id), section.file).toEqual([]);
        await shot(page, `page-hint-${size}-${section.file}`);
      }

      // None of them was closed: having been there is enough.
      for (const section of sections) {
        await open(page, section);
        await expect(hints(page), section.file).toHaveCount(0);
      }
      await page.goto(configUrl('mockUrl'));
      await page.reload();
      await expect(page.getByRole('heading', { level: 1, name: '首頁', exact: true })).toBeVisible();
      await expect(hints(page)).toHaveCount(0);
    });

    test(`${size}: the staff conversation has its own first steps, and opening it does not use up the line about Agents`, async ({ page }) => {
      await page.goto(configUrl('webUrl') + '/');
      await signInHere(page);
      await page.goto(configUrl('mockUrl'));
      await category(page, 'Agent');
      await expect(page.getByRole('heading', { level: 1, name: '我的幕僚', exact: true })).toBeVisible();
      await expect(hints(page)).toHaveCount(0);
      await openAgent(page, '寫作助理');
      await expect(page.getByRole('heading', { level: 1, name: '私訊：寫作助理', exact: true })).toBeVisible();
      await closeColumn(page);
      const line = hints(page).getByText('在這裡和你的 Agent 說話，或新增一個。', { exact: true });
      await expect(line).toBeInViewport({ ratio: 1 });
      await hints(page).getByRole('button', { name: '關掉說明' }).click();
      await expect(hints(page)).toHaveCount(0);
      await shot(page, `page-hint-${size}-closed`);
    });
  });
}
