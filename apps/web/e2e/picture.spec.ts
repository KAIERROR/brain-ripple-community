import { existsSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { picture } from './picture.ts';

const button = '<button style="position: absolute; left: 100px; top: 100px; width: 200px; height: 40px">Save</button>';
const cover = (style: string) => `<div class="cover" style="position: fixed; background: white; ${style}"></div>`;
const save = (page: Page) => page.getByRole('button', { name: 'Save' });
const saved = (name: string) => existsSync(test.info().outputPath(`${name}.png`));

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
});

test('a picture is saved when what it is about is whole on the screen', async ({ page }) => {
  // The cover lies beside the button, not over it.
  await page.setContent(button + cover('left: 0; top: 0; width: 90px; height: 844px'));
  await picture(page, 'whole', [save(page)]);
  expect(saved('whole')).toBe(true);
});

const refused = [
  { name: 'under-a-sidebar', why: 'is covered', body: button + cover('inset: 0') },
  { name: 'one-side-covered', why: 'is covered', body: button + cover('left: 0; top: 0; width: 110px; height: 844px') },
  // Each of these lies over one point only, so each point is needed.
  { name: 'middle-covered', why: 'is covered', body: button + cover('left: 190px; top: 112px; width: 20px; height: 16px') },
  { name: 'top-covered', why: 'is covered', body: button + cover('left: 190px; top: 96px; width: 20px; height: 10px') },
  { name: 'bottom-covered', why: 'is covered', body: button + cover('left: 190px; top: 134px; width: 20px; height: 10px') },
  { name: 'right-covered', why: 'is covered', body: button + cover('left: 290px; top: 112px; width: 20px; height: 16px') },
  { name: 'past-the-window', why: 'toBeInViewport', body: button.replace('left: 100px', 'left: 300px') },
  {
    name: 'cut-by-a-scrolling-box',
    why: 'toBeInViewport',
    body: `<div style="position: relative; width: 390px; height: 120px; overflow: auto">${button}</div>`,
  },
];

for (const { name, why, body } of refused) {
  test(`no picture is saved: ${name}`, async ({ page }) => {
    await page.setContent(body);
    // Playwright itself calls the button visible in every one of these.
    await expect(save(page)).toBeVisible();
    await expect(picture(page, name, [save(page)], { timeout: 500 })).rejects.toThrow(why);
    expect(saved(name)).toBe(false);
  });
}

test('every one of the things shown is looked at, not only the first', async ({ page }) => {
  await page.setContent(`<h1>Settings</h1>${button}${cover('left: 0; top: 90px; width: 390px; height: 60px')}`);
  await expect(picture(page, 'second-covered', [page.getByRole('heading'), save(page)], { timeout: 500 })).rejects.toThrow('is covered');
  expect(saved('second-covered')).toBe(false);
});
