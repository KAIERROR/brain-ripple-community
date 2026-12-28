import { desktopKeyRepairText } from '@brain-ripple/contracts/desktop';
import { expect, test } from '@playwright/test';
import type { BrowserContext } from '@playwright/test';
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
  await sidebar(page).getByRole('button', { name: '收起', exact: true }).click();
  await note.scrollIntoViewIfNeeded();
  await picture(page, 'server-pairing-repair-narrow', [note]);
  expect((await desktopCalls(page)).map(call => call.command)).not.toContain('computer_use_get');
});

for (const { size, running } of [
  { size: 'wide', running: 0 }, { size: 'narrow', running: 0 },
  { size: 'wide', running: 2 }, { size: 'narrow', running: 2 },
] as const) {
  const state = running === 0 ? 'idle' : 'busy';
  test(`the ${size} ${state} notch shows the right line in each view while pairing needs repair`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: size === 'wide' ? 479 : 300, height: 32 } });
    contexts.push(context);
    await context.addInitScript(({ protocol, hasNotch, workCount }) => {
      const view = { expanded: false, content: 'full', has_notch: hasNotch, approve_here: true };
      Object.assign(window, {
        isTauri: true,
        __BRAIN_RIPPLE_SURFACE__: 'notch',
        __TAURI_INTERNALS__: {
          transformCallback: () => 0,
          invoke: (command: string) => {
            if (command === 'desktop_protocol') return Promise.resolve(protocol);
            if (command === 'notch_view') return Promise.resolve(view);
            if (command === 'notch_expand') return Promise.resolve({ ...view, expanded: true });
            if (command === 'bridge_status') return Promise.resolve({ phase: 'running', running: workCount });
            if (command === 'this_bridge') return Promise.resolve({ bridge_id: 'brg_fake', repair_needed: true });
            if (command === 'plugin:event|listen') return Promise.resolve(1);
            return Promise.resolve(null);
          },
        },
      });
    }, { protocol: DESKTOP_PROTOCOL, hasNotch: size === 'wide', workCount: running });
    const page = await context.newPage();
    await page.goto('/');
    const bar = page.getByRole('button', { name: '展開 Brain Ripple 狀態' });
    const line = running === 0 ? desktopKeyRepairText : `${String(running)} 件工作進行中`;
    await expect(bar).toHaveText(line);
    await picture(page, `notch-pairing-repair-${state}-collapsed-${size}`, [bar]);
    await bar.click();
    await page.setViewportSize({ width: size === 'wide' ? 479 : 460, height: 180 });
    const card = page.getByRole('region', { name: 'Brain Ripple 狀態' });
    await expect(card.getByText(desktopKeyRepairText, { exact: true })).toBeVisible();
    await expect(card.getByText(line, { exact: true })).toBeVisible();
    await picture(page, `notch-pairing-repair-${state}-expanded-${size}`, [card]);
  });
}
