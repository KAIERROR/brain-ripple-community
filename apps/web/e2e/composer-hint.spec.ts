import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { openAgent, sidebar, signInHere } from './nav.ts';
import { closeContexts, go, opened, room, signIn } from './s6p-95-shared.ts';

test.afterEach(closeContexts);

const phone = { width: 390, height: 844 };
const shot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(name + '.png') });

/**
 * The hint in the empty box: how many lines it takes, whether the caret stands where it starts, and whether the box shows
 * all of it. A line is as high as the same words are when they may not wrap.
 */
const hint = (box: Locator) => box.evaluate(element => {
  const line = element.querySelector('p.is-editor-empty');
  const caret = line?.querySelector('br')?.getBoundingClientRect();
  if (!line || !caret) return null;
  const oneLine = document.createElement('div');
  oneLine.textContent = line.getAttribute('data-placeholder');
  const { fontFamily, fontSize, fontWeight, lineHeight } = getComputedStyle(line);
  Object.assign(oneLine.style, { position: 'absolute', visibility: 'hidden', whiteSpace: 'nowrap', fontFamily, fontSize, fontWeight, lineHeight });
  document.body.append(oneLine);
  const height = oneLine.getBoundingClientRect().height;
  oneLine.remove();
  const start = line.getBoundingClientRect();
  return {
    lines: Math.round(parseFloat(getComputedStyle(line, '::before').height) / height),
    caretAtStart: Math.abs(caret.left - start.left) <= 1 && caret.top - start.top < height / 2,
    whole: element.scrollHeight - element.clientHeight <= 1,
  };
});

for (const [size, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', phone]] as const) {
  test(`the hint in a channel's message box is whole, on one line (${size})`, async ({ browser }) => {
    const [alice, bob] = await Promise.all([signIn(browser, 'alice'), signIn(browser, 'bob')]);
    const channel = await room(alice, bob);
    await alice.setViewportSize(viewport);
    await go(alice, '#/channel/' + channel.id);
    await opened(alice);
    const box = alice.getByRole('textbox', { name: '訊息', exact: true });
    await expect(box).toBeInViewport({ ratio: 1 });
    // Both keys a person needs here are in the hint.
    await expect(box.locator('p')).toHaveAttribute('data-placeholder', /Enter.*@/);
    await expect.poll(() => hint(box)).toEqual({ lines: 1, caretAtStart: true, whole: true });
    await shot(alice, 'channel-hint-' + size);
  });
}

test('on a phone the message box for an Agent at work grows to show all of its longer hint, and shrinks when the person writes', async ({ page }) => {
  await page.setViewportSize(phone);
  const { webUrl, mockUrl } = test.info().config.metadata as Record<'webUrl' | 'mockUrl', string>;
  await page.goto(webUrl + '/');
  await signInHere(page);
  await page.goto(mockUrl);
  await openAgent(page, '研究助理');
  const close = sidebar(page).getByRole('button', { name: '收起' });
  if (await close.isVisible()) await close.click();

  const box = page.getByRole('textbox', { name: '給 Agent 的訊息' });
  await box.fill('[慢] 整理這週的會議');
  await box.press('Enter');
  await expect(page.getByRole('button', { name: '停止', exact: true })).toBeVisible();
  await expect(box.locator('p')).toHaveAttribute('data-placeholder', /補充指示/);
  await expect.poll(() => hint(box)).toEqual({ lines: 2, caretAtStart: true, whole: true });
  await expect(box).toBeInViewport({ ratio: 1 });
  await shot(page, 'agent-at-work-hint-phone');

  const height = async () => (await box.boundingBox())?.height ?? 0;
  const withHint = await height();
  await box.fill('也看預算');
  await expect.poll(height).toBeLessThan(withHint);
});
