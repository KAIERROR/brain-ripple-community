import { expect } from '@playwright/test';
import type { Locator, Page, TestInfo } from '@playwright/test';
import { sidebar } from './nav.ts';

/** Pictures of the page at desktop and phone width, with `shown` in view and nothing over it. */
export async function shownAtBothWidths(page: Page, shown: Locator, testInfo: TestInfo, name: string) {
  const desktop = page.viewportSize() ?? { width: 1280, height: 720 };
  for (const [size, file] of [[desktop, name], [{ width: 390, height: 844 }, name + '-phone']] as const) {
    await page.setViewportSize(size);
    // At phone width an open second column lies over the page; 「收起」 shows only when there is one to close.
    const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
    if (await close.isVisible()) await close.click();
    await shown.scrollIntoViewIfNeeded();
    await expect(shown).toBeInViewport({ ratio: 1 });
    // A trial click only checks that a click would land on it, so that nothing lies over it.
    await shown.click({ trial: true });
    await page.screenshot({ path: testInfo.outputPath(file + '.png') });
  }
  await page.setViewportSize(desktop);
}
