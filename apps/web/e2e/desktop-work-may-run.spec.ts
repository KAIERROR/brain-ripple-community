import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import { desktopApp, desktopCalls, desktopHome, desktopNotch } from './desktop-fake.ts';
import type { Fake } from './desktop-fake.ts';
import { closeContexts } from './close-contexts.ts';
import { picture } from './picture.ts';

const contexts: BrowserContext[] = [];
test.afterEach(() => closeContexts(contexts));

// Written out and not imported: people have to read these very words.
const mayRun = '這台電腦的連線已停止。之前的本機工作可能還在讀寫檔案。請把這台 Mac 重新開機，才能確定停了。';
/** FAKE DATA: the server refuses this Mac's pairing while its Bridge runs, and nobody has seen the local work end. */
const refused: Fake = {
  phase: 'running', workMayRun: true, server: 'https://brain.example.test',
  computerUse: {
    status: { screen_recording: 'granted', accessibility: 'granted', enabled: false, browser: 'agent_profile', supported: true }, apps: [],
  },
  settings: {
    launch_at_login: false, restore_workspace: true, hold_to_quit: 'when_busy', menu_bar: true, keep_awake: false, keep_awake_on_battery: false,
    notch: { show: true, show_when_idle: false, external_displays: false, approve_in_notch: true, hide_when_sharing: true },
  },
  folders: { items: [] },
};

/** The state of the connection says it, whole and within the width of the window; then the picture. */
async function tells(page: Page, name: string) {
  const said = page.getByRole('status').filter({ hasText: '這台電腦' });
  await expect(said).toHaveText(mayRun);
  await said.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
  expect(await said.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
  await picture(page, name, [said]);
}

for (const [size, width] of [['wide', 1280], ['narrow', 390]] as const) {
  // Taller than a real screen, so that the bars at the top and the bottom cover nothing of the text.
  const viewport = { width, height: 1600 };

  test(`桌面版：之前的本機工作可能還在跑，設定頁請人重新開機（${size}）`, async ({ browser }) => {
    const page = await desktopApp(browser, contexts, refused);
    await page.setViewportSize(viewport);
    await tells(page, `settings-work-may-run-${size}`);
  });

  test(`桌面版：之前的本機工作可能還在跑，App 自己的頁請人重新開機（${size}）`, async ({ browser }) => {
    const page = await desktopHome(browser, contexts, refused);
    await page.setViewportSize(viewport);
    await tells(page, `home-work-may-run-${size}`);
  });
}

test('桌面版：之前的本機工作可能還在跑，瀏海收合時說短句，展開說全句', async ({ browser }) => {
  // The sizes that the app gives this window on the MacBook of the tests in notch.rs.
  const page = await desktopNotch(browser, contexts, refused, { width: 479, height: 32 });
  const bar = page.getByRole('button', { name: '展開 Brain Ripple 狀態', exact: true });
  await expect(bar).toHaveText('本機工作可能沒停，請重新開機');
  expect(await bar.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
  await picture(page, 'notch-work-may-run-collapsed', [bar]);

  await bar.click();
  const card = page.getByRole('region', { name: 'Brain Ripple 狀態', exact: true });
  const said = card.getByRole('paragraph');
  const buttons = [card.getByRole('button', { name: '在 App 中看', exact: true }), card.getByRole('button', { name: '收起', exact: true })];
  // The app gives the open window the height that the page asks for, below the camera housing (`frame` in notch.rs).
  await expect(async () => {
    const asked = (await desktopCalls(page)).filter(call => call.command === 'notch_resize').at(-1)?.args as { height: number } | undefined;
    expect(asked).toBeDefined();
    await page.setViewportSize({ width: 479, height: Math.min(Math.max(asked?.height ?? 0, 120), 560) + 32 });
    for (const button of buttons) await expect(button).toBeInViewport({ ratio: 1, timeout: 500 });
  }).toPass({ timeout: 15_000 });
  await expect(said).toHaveText(mayRun);
  await picture(page, 'notch-work-may-run-expanded', [said, ...buttons]);
});
