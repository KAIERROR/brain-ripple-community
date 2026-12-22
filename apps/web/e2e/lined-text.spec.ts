// The text of a work item and of a decision keeps its lines, and a line too long for its place goes on further in.
// Measured in the page, at a desktop width and at a phone's: only the start of a line may stand at the left edge.
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { decisionRecord, workItemRecord } from '@brain-ripple/contracts/work-graph';

import { signInHere } from './nav.ts';

const sizes = [{ size: 'wide', width: 1280, height: 900 }, { size: 'narrow', width: 390, height: 844 }] as const;
const gap = ' '.repeat(400);
const lines = [
  '備註：', '> 範例備註', '',
  'Fake alice · 2026-01-02T00:00:00.000Z', '> 第一段' + gap + 'Fake end of the line', '> ' + '這一行很長，會折成好幾行。'.repeat(12), '',
  'Fake' + gap + 'Fake end of the name', '> 第二段', '',
  '來自 #範例頻道',
];

/** The rows a person sees of each line of the text: what stands there, and how far from the left edge it starts. */
const rowsOf = (text: Locator) => text.evaluate((element) => {
  const edge = element.getBoundingClientRect().left;
  const range = document.createRange();
  return [...element.children].map((line) => {
    const node = line.firstChild;
    const rows: { text: string; from: number; top: number }[] = [];
    if (!(node instanceof Text)) return { height: line.getBoundingClientRect().height, rows };
    let at = 0;
    for (const letter of node.data) {
      if (letter.trim() !== '') {
        range.setStart(node, at);
        range.setEnd(node, at + letter.length);
        const place = range.getBoundingClientRect();
        const row = rows.at(-1);
        // A row's letters may differ a little in height (another font), never by half a line.
        if (row === undefined || place.top > row.top + place.height / 2) rows.push({ text: letter, from: place.left - edge, top: place.top });
        else row.text += letter;
      }
      at += letter.length;
    }
    return { height: line.getBoundingClientRect().height, rows };
  });
});

/** The place is waited for first: a text that is not shown line by line then fails here soon, not at the end of the test's time. */
async function keepsItsLines(place: Locator) {
  await expect(place).toBeVisible({ timeout: 15_000 });
  const text = place.locator('.lined-text');
  await expect(text).toHaveCount(1, { timeout: 5_000 });
  await expect(text).toBeVisible();
  await text.scrollIntoViewIfNeeded();
  const shown = await rowsOf(text);
  expect(shown.map(line => line.rows.map(row => row.text).join(''))).toEqual(lines.map(line => line.replace(/\s/gu, '')));
  for (const [index, { height, rows: [first, ...rest] }] of shown.entries()) {
    expect(height, `line ${String(index + 1)} has a height`).toBeGreaterThan(8);
    if (first) expect(Math.abs(first.from), `line ${String(index + 1)} starts at the left edge`).toBeLessThan(2);
    for (const row of rest) expect(row.from, `「${row.text}」 goes on further in`).toBeGreaterThan(12);
  }
  // Both gaps really push what follows them to a new row; without that the checks above say little.
  for (const index of [4, 7]) expect(shown[index]?.rows.slice(1).some(row => row.text.startsWith('Fake'))).toBe(true);
}

/** The same text in the drawer of the work graph. */
async function keepsItsLinesInTheGraph(page: Page, title: string) {
  await page.goto('/#/graph');
  await page.getByRole('table', { name: '工作圖物件' }).getByRole('button', { name: title, exact: true }).click({ timeout: 15_000 });
  await keepsItsLines(page.getByRole('complementary', { name: title, exact: true }));
}

async function signedIn(page: Page) {
  await page.goto('/?as=alice');
  await signInHere(page);
  const session = (await (await page.request.get('/api/auth/get-session')).json()) as { user: { id: string } };
  return session.user.id;
}
const picture = async (page: Page, name: string) => { await page.screenshot({ path: test.info().outputPath(name + '.png') }); };

test.beforeEach(() => { test.setTimeout(60_000); });

for (const { size, width, height } of sizes) {
  test.describe(size, () => {
    test.use({ viewport: { width, height } });

    test(`${size}: a work item keeps its lines on the home page, in the list and in the graph, and long ones go on further in`, async ({ page }) => {
      const me = await signedIn(page);
      const title = '分行驗證 ' + crypto.randomUUID().slice(0, 8);
      const created = await page.request.post('/api/work-items', { data: { title, description: lines.join('\n'), owner_id: me } });
      expect(created.status(), await created.text()).toBe(201);
      const { id } = workItemRecord.parse(await created.json());

      await page.goto('/#/home');
      await page.reload();
      const tabs = page.getByRole('navigation', { name: '首頁的三欄' });
      const doing = page.getByRole('region', { name: /^進行中/ });
      if (size === 'narrow') await tabs.getByRole('button', { name: /^進行中/ }).click();
      const card = doing.getByRole('article', { name: '工作項：' + title });
      await card.locator('.work-row > summary').click({ timeout: 15_000 });
      await keepsItsLines(card);
      await picture(page, 'lined-text-card-' + size);

      await page.goto('/#/work-items/all');
      const row = page.getByRole('table', { name: '工作項列表' }).getByRole('row').filter({ hasText: title });
      await keepsItsLines(row);
      await picture(page, 'lined-text-list-' + size);

      await keepsItsLinesInTheGraph(page, title);
      await picture(page, 'lined-text-graph-work-' + size);

      // Other tests count what is on this person's home page.
      expect((await page.request.patch(`/api/work-items/${id}/status`, { data: { status: 'cancelled' } })).status()).toBe(200);
    });

    test(`${size}: a decision keeps the lines of its background in the list, on its page and in the graph`, async ({ page }) => {
      const me = await signedIn(page);
      const title = '分行決策 ' + crypto.randomUUID().slice(0, 8);
      const created = await page.request.post('/api/decisions', {
        // Nothing decided yet: the graph then shows the background.
        data: { title, context: lines.join('\n'), decision: '', decided_by: me },
      });
      expect(created.status(), await created.text()).toBe(201);
      const { id } = decisionRecord.parse(await created.json());

      await page.goto('/#/work-items/all');
      await page.getByRole('navigation', { name: '工作項和決策' }).getByRole('button', { name: '決策', exact: true }).click({ timeout: 15_000 });
      const row = page.getByRole('table', { name: '決策列表' }).getByRole('row').filter({ hasText: title });
      await keepsItsLines(row);
      await picture(page, 'lined-text-decisions-' + size);

      await page.goto('/#/decision/' + id);
      await expect(page.getByRole('heading', { name: title, level: 1 })).toBeVisible();
      await keepsItsLines(page.locator('.facts'));
      await picture(page, 'lined-text-decision-' + size);

      await keepsItsLinesInTheGraph(page, title);
      await picture(page, 'lined-text-graph-decision-' + size);
    });
  });
}
