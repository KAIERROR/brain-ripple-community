// The Google Drive part of the settings page, running, on a server that does not use Google Drive. FAKE data only.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { driveApiPaths, driveOffMessage } from '@brain-ripple/contracts/drive';

import { openPage } from './test-page.ts';

let close: () => void = () => undefined;
// React looks for a page when it loads, so each test loads it after openPage.
beforeEach(() => { vi.resetModules(); });
// The page and the server stay until the next test puts its own in place: React may still finish work for the closed one.
afterEach(() => { close(); close = () => undefined; });

/** Opens that part for one person. `confirmed`: what Google says when the person ends the link. */
async function openDrive({ linked, confirmed = true }: { linked: boolean; confirmed?: boolean }) {
  const server = { linked, reads: 0, ended: 0 };
  vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
    if (path === driveApiPaths.link && init?.method === 'DELETE') {
      server.linked = false;
      server.ended += 1;
      return Promise.resolve(confirmed ? new Response(null, { status: 204 }) : Response.json({ google_confirmed: false }));
    }
    if (path !== driveApiPaths.status) return Promise.reject(new Error('Unexpected request: ' + path));
    server.reads += 1;
    return Promise.resolve(Response.json({ available: false, linked: server.linked, disabled: true }));
  });
  const page = openPage('#/settings');
  const { createRoot } = await import('react-dom/client');
  const { DriveSettings } = await import('./drive-settings.tsx');
  const root = createRoot(page.root);
  close = () => { root.unmount(); };
  root.render(<DriveSettings />);
  // The first read starts once the part is on the page.
  await vi.waitFor(() => { expect(server.reads).toBe(1); });
  return { page, server };
}

test('where Google Drive is not in use, a person without a link sees nothing about it, once its status is read', async () => {
  const { page } = await openDrive({ linked: false });
  await vi.waitFor(() => { expect(page.shown()).toBe(''); });
});

test('where Google Drive is not in use, ending an earlier link takes that part off the page', async () => {
  const { page, server } = await openDrive({ linked: true });
  await vi.waitFor(() => { expect(page.shown()).toContain(driveOffMessage); });
  expect(page.shown()).toContain('card-list');
  page.press('中斷連結');
  await vi.waitFor(() => { expect(page.shown()).toBe(''); });
  expect(server.ended).toBe(1);
});

test('where Google Drive is not in use, an end that Google did not confirm is still told', async () => {
  const { page, server } = await openDrive({ linked: true, confirmed: false });
  await vi.waitFor(() => { page.press('中斷連結'); });
  await vi.waitFor(() => { expect(server.reads).toBe(2); });
  await vi.waitFor(() => { expect(page.shown()).not.toContain('中斷連結'); });
  expect(page.shown()).toContain('這邊已刪除，Google 那邊沒有確認');
  expect(page.shown()).toContain('移除 Brain Ripple 的存取權');
  expect(page.shown()).not.toContain('card-list');
});
