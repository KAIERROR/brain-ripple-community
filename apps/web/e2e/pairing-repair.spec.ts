import { desktopKeyRepairText } from '@brain-ripple/contracts/desktop';
import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { DESKTOP_PROTOCOL } from '../src/desktop-ipc.tsx';
import { closeContexts } from './close-contexts.ts';
import { desktopApp, desktopCalls, desktopHome } from './desktop-fake.ts';
import { sidebar } from './nav.ts';
import { picture } from './picture.ts';

const contexts: BrowserContext[] = [];
test.afterEach(() => closeContexts(contexts));

const repairNote = '這台 Mac 需要重新配對。配對好之前，「允許 AI 操作電腦」會一直關著。請從選單「Brain Ripple → 伺服器與桌面設定…」按「中斷配對」，再重新配對。';

test('the App pairing note explains its disabled switch at both widths', async ({ browser }) => {
  const page = await desktopHome(browser, contexts, {
    phase: 'running', repairNeeded: true,
    computerUse: { status: { supported: true, screen_recording: 'granted', accessibility: 'granted',
      enabled: false, browser: 'agent_profile' }, apps: [] },
  });
  const settings = page.getByRole('region', { name: '讓 AI 操作電腦和瀏覽器' });
  const note = settings.getByRole('note').filter({ hasText: repairNote });
  const toggle = settings.getByRole('switch', { name: '允許 AI 操作電腦' });
  await expect(note).toHaveText(repairNote);
  await expect(toggle).toBeDisabled();
  await expect(toggle).not.toBeChecked();
  for (const [size, width] of [['wide', 1280], ['narrow', 390]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await note.scrollIntoViewIfNeeded();
    await picture(page, `app-pairing-repair-${size}`, [note, toggle]);
  }
});

test('the server Computer Use tab shows the pairing note at both widths without reading the switch', async ({ browser }) => {
  const page = await desktopApp(browser, contexts, { repairNeeded: true });
  const mac = page.getByRole('region', { name: '這台 Mac' });
  await mac.getByRole('button', { name: '讓 AI 操作電腦', exact: true }).click();
  const settings = mac.getByRole('region', { name: '讓 AI 操作電腦和瀏覽器' });
  const note = settings.getByRole('note').filter({ hasText: repairNote });
  await expect(note).toHaveText(repairNote);
  await page.setViewportSize({ width: 1280, height: 900 });
  await note.scrollIntoViewIfNeeded();
  await picture(page, 'server-pairing-repair-wide', [note]);
  await page.setViewportSize({ width: 390, height: 844 });
  // 「收起」 shows only while an open second column lies over the page.
  const close = sidebar(page).getByRole('button', { name: '收起', exact: true });
  if (await close.isVisible()) await close.click();
  await note.scrollIntoViewIfNeeded();
  await picture(page, 'server-pairing-repair-narrow', [note]);
  expect((await desktopCalls(page)).map(call => call.command)).not.toContain('computer_use_get');
});

interface FakeNotch { repairNeeded: boolean; height: number }

/** The notch in a window of the size that the app gives it collapsed: on a MacBook with a notch when wide, without one when narrow. */
async function openNotch(browser: Browser, size: 'wide' | 'narrow', running: number, repairNeeded: boolean) {
  const context = await browser.newContext({ viewport: { width: size === 'wide' ? 479 : 300, height: 32 } });
  contexts.push(context);
  await context.addInitScript(({ protocol, hasNotch, workCount, repair }) => {
    const view = { expanded: false, content: 'full', has_notch: hasNotch, approve_here: true };
    const fake: FakeNotch = { repairNeeded: repair, height: 0 };
    Object.assign(window, {
      isTauri: true,
      __BRAIN_RIPPLE_SURFACE__: 'notch',
      __fakeNotch: fake,
      __TAURI_INTERNALS__: {
        transformCallback: () => 0,
        invoke: (command: string, args?: { height?: number }) => {
          if (command === 'desktop_protocol') return Promise.resolve(protocol);
          if (command === 'notch_view') return Promise.resolve(view);
          if (command === 'notch_expand') return Promise.resolve({ ...view, expanded: true });
          if (command === 'notch_resize') fake.height = args?.height ?? 0;
          if (command === 'bridge_status') return Promise.resolve({ phase: 'running', running: workCount });
          if (command === 'this_bridge') return Promise.resolve({ bridge_id: 'brg_fake', repair_needed: fake.repairNeeded });
          if (command === 'plugin:event|listen') return Promise.resolve(1);
          return Promise.resolve(null);
        },
      },
    });
  }, { protocol: DESKTOP_PROTOCOL, hasNotch: size === 'wide', workCount: running, repair: repairNeeded });
  const page = await context.newPage();
  await page.goto('/');
  const card = page.getByRole('region', { name: 'Brain Ripple 狀態' });
  return {
    page, card,
    bar: page.getByRole('button', { name: '展開 Brain Ripple 狀態' }),
    note: card.getByText(desktopKeyRepairText, { exact: true }),
    buttons: [card.getByRole('button', { name: '在 App 中看', exact: true }), card.getByRole('button', { name: '收起', exact: true })] as const,
  };
}

/** Gives the expanded window the size that the app gives it (`frame` in notch.rs) for a height the page asked for. */
const expandedWindow = (page: Page, size: 'wide' | 'narrow', asked: number) => page.setViewportSize({
  width: size === 'wide' ? 479 : 460,
  height: Math.min(Math.max(asked, 120), 560) + (size === 'wide' ? 32 : 0),
});

/** The height the page last asked for, once the browser has drawn what is on the page now. */
const askedHeight = (page: Page) => page.evaluate(() => new Promise<number>(resolve => {
  requestAnimationFrame(() => {
    requestAnimationFrame(() => { resolve((window as unknown as { __fakeNotch: FakeNotch }).__fakeNotch.height); });
  });
}));

const setRepairNeeded = (page: Page, needed: boolean) => page.evaluate(value => {
  (window as unknown as { __fakeNotch: FakeNotch }).__fakeNotch.repairNeeded = value;
}, needed);

for (const { size, running } of [
  { size: 'wide', running: 0 }, { size: 'narrow', running: 0 },
  { size: 'wide', running: 2 }, { size: 'narrow', running: 2 },
] as const) {
  const state = running === 0 ? 'idle' : 'busy';
  test(`the ${size} ${state} notch shows the right line in each view while pairing needs repair`, async ({ browser }) => {
    const { page, bar, card, note, buttons } = await openNotch(browser, size, running, true);
    const line = running === 0 ? desktopKeyRepairText : `${String(running)} 件工作進行中`;
    await expect(bar).toHaveText(line);
    await picture(page, `notch-pairing-repair-${state}-collapsed-${size}`, [bar]);
    await bar.click();
    await expandedWindow(page, size, 0);
    await expect(note).toBeVisible();
    await expect(card.getByText(line, { exact: true })).toBeVisible();
    await expandedWindow(page, size, await askedHeight(page));
    for (const button of buttons) await expect(button).toBeInViewport({ ratio: 1 });
    await picture(page, `notch-pairing-repair-${state}-expanded-${size}`, [card, ...buttons]);
  });
}

test('the expanded notch asks for more height when the pairing line appears and for less when it goes', async ({ browser }) => {
  const { page, bar, note, buttons } = await openNotch(browser, 'narrow', 2, false);
  await expect(bar).toHaveText('2 件工作進行中');
  await bar.click();
  await expandedWindow(page, 'narrow', 0);
  await expect(buttons[1]).toBeVisible();
  const short = await askedHeight(page);
  await expandedWindow(page, 'narrow', short);
  for (const button of buttons) await expect(button).toBeInViewport({ ratio: 1 });

  // The page reads the pairing state every 3 seconds.
  await setRepairNeeded(page, true);
  await expect(note).toBeVisible({ timeout: 10_000 });
  const tall = await askedHeight(page);
  expect(tall).toBeGreaterThan(short);
  await expandedWindow(page, 'narrow', tall);
  for (const button of buttons) await expect(button).toBeInViewport({ ratio: 1 });

  await setRepairNeeded(page, false);
  await expect(note).toHaveCount(0, { timeout: 10_000 });
  expect(await askedHeight(page)).toBe(short);
});
