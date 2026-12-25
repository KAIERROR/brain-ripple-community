import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

/** What lies over the middle of `element` or over the middle of one of its four sides; empty when nothing does. */
function coveredBy(element: Element): string[] {
  const box = element.getBoundingClientRect();
  const [middleX, middleY] = [box.x + box.width / 2, box.y + box.height / 2];
  // Two pixels in from each side, so that a rounded border or a part of a pixel does not count.
  const points: [string, number, number][] = [
    ['middle', middleX, middleY],
    ['top', middleX, box.top + 2],
    ['bottom', middleX, box.bottom - 2],
    ['left', box.left + 2, middleY],
    ['right', box.right - 2, middleY],
  ];
  return points.flatMap(([place, x, y]) => {
    const top = document.elementFromPoint(x, y);
    if (element.contains(top)) return [];
    return [`${place}: ${top ? `<${top.tagName.toLowerCase()} class="${top.getAttribute('class') ?? ''}">` : 'outside the window'}`];
  });
}

/**
 * Saves a picture of the window as `<name>.png`, but only once every one of `shown` is whole on the screen with nothing
 * lying over it. `toBeVisible` does not say that: it also passes for something under a sidebar or below the fold.
 *
 * It does not scroll; scroll first when a person would have to. It cannot see a cover that lets clicks through
 * (`pointer-events: none`), and it looks at five points, so a small cover between them goes unnoticed.
 */
export async function picture(page: Page, name: string, shown: readonly [Locator, ...Locator[]], options: { timeout?: number } = {}) {
  for (const target of shown) {
    await expect(target).toBeInViewport({ ratio: 1, ...options });
    await expect.poll(() => target.evaluate(coveredBy), { message: `${String(target)} is covered in the picture "${name}"`, ...options }).toEqual([]);
  }
  await page.screenshot({ path: test.info().outputPath(`${name}.png`) });
}
