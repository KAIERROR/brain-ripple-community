import { expect } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { bridgeList, bridgePaths } from '@brain-ripple/contracts/bridge';

export async function desktopApp(browser: Browser, contexts: BrowserContext[], fake: Fake) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto('/?as=bob');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(page.getByText('Bell Tech', { exact: true })).toBeVisible();
  await context.addInitScript(fakeApp, fake);
  await page.goto('/?as=bob#/settings');
  await page.reload();
  await expect(page.getByRole('heading', { name: '設定：Brain Bridge' })).toBeVisible();
  return page;
}

export interface Fake { phase?: string; refuse?: string; login?: string }

/** window.isTauri and __TAURI_INTERNALS__.invoke, what @tauri-apps/api calls; every call is kept in __desktopCalls. */
export function fakeApp(fake: Fake) {
  const calls: { command: string; args: unknown }[] = [];
  Object.assign(window, {
    isTauri: true,
    __desktopCalls: calls,
    __TAURI_INTERNALS__: {
      transformCallback: () => 0,
      invoke: (command: string, args: unknown) => {
        calls.push({ command, args });
        if (command === 'desktop_protocol') return Promise.resolve(3);
        if (command === 'bridge_status') return Promise.resolve({ phase: fake.phase ?? 'not_paired', running: 0 });
        // Tauri rejects with the command's Err value, a plain string (bridge.rs, lib.rs).
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        if (command === 'bridge_connect') return fake.refuse ? Promise.reject(fake.refuse) : Promise.resolve(null);
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        if (command === 'desktop_login_start') return fake.login ? Promise.reject(fake.login) : Promise.resolve(null);
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        return Promise.reject('not in this fake');
      },
    },
  });
}

export const everyBridge = async (page: Page) => bridgeList.parse(await (await page.request.get(bridgePaths.pair)).json()).items;
// A revoked Bridge stays in the list with revoked_at set.
