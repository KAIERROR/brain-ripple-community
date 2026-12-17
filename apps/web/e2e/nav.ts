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

/** Click a rail category: 首頁, Agent, 對話, 工作, 排程, 檔案, 更多 or 設定 (a count may follow the name). */
export async function category(page: Page, label: string) {
  await rail(page).getByRole('button', { name: new RegExp('^' + label + '(\\s*（|$)') }).click();
}

export async function fromMore(page: Page, label: string) {
  await category(page, '更多');
  await page.getByRole('list', { name: '全部大類' }).getByRole('button', { name: label, exact: true }).click();
}

/** Pictures of a question at both widths. The phone is taller than a real one, so the bar at the bottom covers nothing. */
export async function questionAtBothWidths(page: Page, question: Locator, testInfo: TestInfo, name: string) {
  const desktop = page.viewportSize() ?? { width: 1280, height: 720 };
  for (const [size, file] of [[desktop, name], [{ width: 390, height: 1300 }, name + '-phone']] as const) {
    await page.setViewportSize(size);
    // To the middle: scrolled to an edge, a part of a pixel stays outside and the question never counts as fully in view.
    await question.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
    await expect(question).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: testInfo.outputPath(file + '.png') });
  }
  await page.setViewportSize(desktop);
}
