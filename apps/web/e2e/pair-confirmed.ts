import { expect } from '@playwright/test';
import type { APIResponse, Page } from '@playwright/test';
import { bridgePairAsked, bridgePairResult, bridgePaths } from '@brain-ripple/contracts/bridge';

/** The person's own browser step: open the start address in a tab of theirs, then press the button on our page. */
export async function confirmInTab(page: Page, startAddress: string) {
  const tab = await page.context().newPage();
  await tab.goto(startAddress);
  await tab.getByRole('link', { name: '連接這台電腦' }).click();
  await expect(tab.getByText('確認好了')).toBeVisible();
  await tab.close();
}

/** The settings page is waiting for the browser step: confirm what it links to; the page then pairs on its own. */
export async function confirmShownPairing(page: Page) {
  const waiting = page.getByRole('region', { name: '在瀏覽器確認配對' });
  const href = await waiting.getByRole('link', { name: '在瀏覽器確認配對' }).getAttribute('href');
  expect(href).toBeTruthy();
  await confirmInTab(page, href ?? '');
  await expect(waiting).toHaveCount(0);
}

/**
 * Pairs a Bridge the way a person does: ask for the pairing, confirm it in a tab of their own browser, then send the
 * confirmed request. Returns the answer of POST /api/bridges, for the test to check and parse.
 * Unless told otherwise the pairing is then marked as seen: the other specs read this person's pages, and its notice has a spec of its own
 * (pairing-screens.spec.ts).
 */
export async function pairConfirmed(page: Page, device: { device_name: string; desktop_key?: string }, { seen = true } = {}): Promise<APIResponse> {
  const asked = await page.request.post(bridgePaths.confirmations, { data: device });
  expect(asked.status(), await asked.text()).toBe(201);
  const { id, secret, start_path: startPath } = bridgePairAsked.parse(await asked.json());
  await confirmInTab(page, startPath);
  const paired = await page.request.post(bridgePaths.pair, { data: { ...device, confirmation: { id, secret } } });
  if (seen && paired.status() === 201) {
    const read = await page.request.post(bridgePaths.seen(bridgePairResult.parse(await paired.json()).bridge.id), { data: {} });
    expect(read.status(), await read.text()).toBe(200);
  }
  return paired;
}
