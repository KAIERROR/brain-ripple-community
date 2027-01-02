import { expect } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { bridgeList, bridgePaths } from '@brain-ripple/contracts/bridge';
import type { DesktopOutput } from '@brain-ripple/contracts/desktop';
import { DESKTOP_PROTOCOL } from '../src/desktop-ipc.tsx';
import type { DesktopSettings } from '../src/desktop-settings.tsx';
import { rail } from './nav.ts';

export async function desktopApp(browser: Browser, contexts: BrowserContext[], fake: Fake) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto('/?as=bob');
  await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
  await expect(rail(page)).toBeVisible();
  await asDesktopApp(context, fake);
  await page.goto('/?as=bob#/settings');
  await page.reload();
  // Level 1: the side panel's own section title says 設定 too.
  await expect(page.getByRole('heading', { name: '設定', exact: true, level: 1 })).toBeVisible();
  return page;
}

export async function desktopHome(browser: Browser, contexts: BrowserContext[], fake: Fake) {
  const context = await browser.newContext();
  contexts.push(context);
  await asDesktopApp(context, fake);
  const page = await context.newPage();
  let swapped = 0;
  await page.route('**/assets/*.js', async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace(/(["'`])tauri:\1/g, () => { swapped += 1; return '"http:"'; });
    await route.fulfill({ response, body });
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Brain Ripple', exact: true, level: 1 })).toBeVisible();
  expect(swapped, 'the one tauri: check in desktopHomeAt').toBe(1);
  return page;
}

/** The window at the camera housing: the app sets its name before the page starts (notch_panel.rs SURFACE_SCRIPT). */
export async function desktopNotch(browser: Browser, contexts: BrowserContext[], fake: Fake, viewport: { width: number; height: number }) {
  const context = await browser.newContext({ viewport });
  contexts.push(context);
  await asDesktopApp(context, { ...fake, notch: true });
  const page = await context.newPage();
  await page.goto('/');
  return page;
}

/** The commands the page sent to the app, in order. */
export const desktopCalls = (page: Page) =>
  page.evaluate(() => (window as unknown as { __desktopCalls: { command: string; args: unknown }[] }).__desktopCalls);

export interface Fake {
  /** `workMayRun`: the server refuses the pairing, and local work from before may not have ended (bridge.rs `set`). */
  phase?: string; workMayRun?: boolean; keysLeft?: boolean; refuse?: string; login?: string; server?: string; kept?: string[];
  computerUse?: DesktopOutput<'computer_use_get'>;
  /** The folder that keeps a local task from starting, which only the app's own page may ask for (desktopHome). */
  blockedFolder?: { why: string; path: string };
  settings?: DesktopSettings;
  repairNeeded?: boolean;
  /** The page is the window at the camera housing, on a Mac that has one (desktopNotch). */
  notch?: boolean;
  /** The Agent's own browser on this Mac; pressing its buttons moves it on, or fails with refusePress. */
  agentBrowser?: 'agent' | 'stopped' | 'person'; refusePress?: string;
  /** The folders of this Mac, and whether it could not write down that one was taken back. */
  folders?: DesktopOutput<'folders_list'>['items']; revokeNotNoted?: true;
  /** The statuses of the folders do not come: folders_list waits until __failFolders() is called. */
  statusesWait?: true;
}

/** Every page this context opens from now on is inside the faked app, of the same protocol version as the page. */
export const asDesktopApp = (context: BrowserContext, fake: Fake) =>
  context.addInitScript(fakeApp, { ...fake, protocol: DESKTOP_PROTOCOL });

/** window.isTauri and __TAURI_INTERNALS__.invoke, what @tauri-apps/api calls; every call is kept in __desktopCalls.
 *  Runs in the page, so it reads nothing from this file. */
function fakeApp(fake: Fake & { protocol: number }) {
  const calls: { command: string; args: unknown }[] = [];
  let phase = fake.phase ?? 'not_paired';
  let server = fake.server;
  let agentBrowser = fake.agentBrowser;
  let expanded = false;
  const notchView = () => Promise.resolve({ expanded, content: 'full', has_notch: true, approve_here: false });
  let folders = fake.folders;
  const connection = () => Promise.resolve(server
    ? { url: server, host: new URL(server).host, phase: 'connected' } : { url: null, host: null, phase: 'none' });
  Object.assign(window, {
    isTauri: true,
    __desktopCalls: calls,
    ...(fake.notch && { __BRAIN_RIPPLE_SURFACE__: 'notch' }),
    __TAURI_INTERNALS__: {
      transformCallback: () => 0,
      invoke: (command: string, args: unknown) => {
        calls.push({ command, args });
        if (command === 'desktop_protocol') return Promise.resolve(fake.protocol);
        if (command === 'bridge_status') {
          return Promise.resolve({ phase, running: 0, keys_left: fake.keysLeft ?? false, work_may_run: fake.workMayRun ?? false });
        }
        if (command === 'this_bridge' && fake.repairNeeded !== undefined) {
          return Promise.resolve({ bridge_id: 'brg_fake', repair_needed: fake.repairNeeded });
        }
        // Only for the app's own page (desktopHome): the server's page may not call these (server.rs REMOTE_COMMANDS).
        if (command === 'server_connection' && server) return connection();
        if (command === 'bridge_kept' && fake.kept) return Promise.resolve(fake.kept);
        if (command === 'computer_use_get' && fake.computerUse) return Promise.resolve(fake.computerUse);
        if (command === 'bridge_blocked' && fake.blockedFolder) return Promise.resolve(fake.blockedFolder);
        if (command === 'desktop_settings' && fake.settings) return Promise.resolve(fake.settings);
        if (fake.notch && command === 'notch_view') return notchView();
        if (fake.notch && (command === 'notch_expand' || command === 'notch_collapse')) {
          expanded = command === 'notch_expand';
          return notchView();
        }
        if (fake.notch && (command === 'notch_report' || command === 'notch_resize')) return Promise.resolve(null);
        // listen() of @tauri-apps/api/event: the number of the listener.
        if (fake.notch && command === 'plugin:event|listen') return Promise.resolve(1);
        // Both delete the token, so the Mac is not paired afterwards (lib.rs).
        if (command === 'bridge_disconnect') { phase = 'not_paired'; return Promise.resolve(null); }
        if (command === 'set_server_url') {
          server = (args as { url: string }).url;
          phase = 'not_paired';
          return connection();
        }
        if (command === 'agent_browser_state' && agentBrowser) return Promise.resolve({ state: agentBrowser });
        if (command === 'agent_browser_press' && agentBrowser) {
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
          if (fake.refusePress) return Promise.reject(fake.refusePress);
          agentBrowser = (args as { input: { op: string } }).input.op === 'take_over' ? 'person' : 'agent';
          return Promise.resolve({ state: agentBrowser });
        }
        if (command === 'folders_saved' && folders) return Promise.resolve({ items: folders.map(folder => ({ ...folder, status: 'not_read' })) });
        if (command === 'folders_list' && folders) return !fake.statusesWait ? Promise.resolve({ items: folders }) : new Promise((_, reject) => {
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
          Object.assign(window, { __failFolders: () => { reject('bridge_offline'); } });
        });
        if (command === 'folder_revoke' && folders) {
          const { id } = (args as { input: { id?: string } }).input;
          const kept = folders.filter(folder => id !== undefined && folder.id !== id);
          const revoked = folders.length - kept.length;
          folders = kept;
          return Promise.resolve({ revoked, stopped_task_ids: [], ...(fake.revokeNotNoted && { not_noted: true }) });
        }
        if (command === 'desktop_key_new') return Promise.resolve({ desktop_key: 'K'.repeat(43) });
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
