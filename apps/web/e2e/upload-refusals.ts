import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { attachmentLimitMessages } from '@brain-ripple/contracts/attachments';

/** Every upload limit, the name of its pictures, and what the person reads (the screens have their own copy of it). */
export const uploadRefusals = [
  { name: 'member-limit', code: 'UPLOAD_LIMIT_MEMBER', shown: attachmentLimitMessages.UPLOAD_LIMIT_MEMBER },
  { name: 'workspace-full', code: 'UPLOAD_LIMIT_WORKSPACE', shown: attachmentLimitMessages.UPLOAD_LIMIT_WORKSPACE },
] as const;

const widths = [['wide', 1280], ['narrow', 390]] as const;

/**
 * The refused file says the whole reason within the width of the page, with the text being written still in its box.
 * Checks and takes a picture at a desktop's width and at a phone's; CI keeps the pictures of test-results/.
 */
export async function showsRefusal(page: Page, picture: string, { file, reason, shown, box, draft }: {
  file: Locator; reason: Locator; shown: string; box: Locator; draft: string;
}) {
  for (const [size, width] of widths) {
    await page.setViewportSize({ width, height: 900 });
    await expect(reason).toHaveText(shown);
    await reason.scrollIntoViewIfNeeded();
    await expect(reason).toBeInViewport({ ratio: 0.95 });
    await expect.poll(() => reason.evaluate(node => {
      const { left, right } = node.getBoundingClientRect();
      return left >= 0 && right <= document.documentElement.clientWidth;
    }), 'the reason stays within the page').toBe(true);
    expect(await file.evaluate(node => node.scrollWidth <= node.clientWidth), 'nothing sticks out of the file').toBe(true);
    await expect(box).toHaveText(draft);
    await expect(box).toBeInViewport();
    await page.screenshot({ path: test.info().outputPath(`${picture}-${size}.png`), animations: 'disabled' });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
}
