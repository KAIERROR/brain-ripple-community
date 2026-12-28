// The FAKE desktop has a folder whose task goes on after a revoke, and one where only a restart helps: the pictures of
// the settings page (e2e/this-mac.spec.ts) show both.
import { desktopCommands } from '@brain-ripple/contracts/desktop';
import { afterEach, expect, test, vi } from 'vitest';

import { DesktopFailure } from './desktop-api.ts';
import { createMockDesktop } from './mock-desktop.ts';
import type { FakeLocalWork } from './mock-desktop.ts';

afterEach(() => { vi.unstubAllGlobals(); });

const click = { detail: 1, x: 20, y: 10, rect: { left: 0, top: 0, width: 80, height: 24 } };
const now = '2026-12-28T04:00:00.000Z';
const refusal = async (work: Promise<unknown>) => {
  const problem: unknown = await work.then(() => undefined, (error: unknown) => error);
  return problem instanceof DesktopFailure ? problem.code : problem;
};

/** Adds the first two folders that the picker gives, and gives their ids. */
async function withTwo(access: 'read' | 'read_write') {
  const desktop = createMockDesktop(() => new Date(now));
  const ids: string[] = [];
  for (let round = 0; round < 2; round += 1) {
    const path = (await desktop.call('folder_pick', { click })).picked?.path ?? '';
    ids.push((await desktop.call('folder_add', { path, access, max_data_level: 'public', agents: 'staff', click })).id);
  }
  return { desktop, ids };
}

test('a folder added with write access is in use, and its task goes on after the revoke', async () => {
  const { desktop, ids } = await withTwo('read_write');
  const [first = '', second = ''] = ids;
  expect((await desktop.call('folders_list', {})).stopping).toEqual([]);
  for (const id of ids) {
    expect(await refusal(desktop.call('folder_revoke', { id, all: false, confirm: false }))).toBe('in_use');
    expect(await refusal(desktop.call('folder_revoke', { id, all: false, confirm: true }))).toBe('still_stopping');
  }
  const list = desktopCommands.folders_list.output.parse(await desktop.call('folders_list', {}));
  expect(list.items.map(folder => folder.id)).toEqual(['fld_mock_clients']);
  expect(list.stopping).toEqual([
    { id: first, name: '報價', change: 'revoked', since: now },
    { id: second, name: '會議紀錄', change: 'revoked', since: now, restart_needed: true },
  ]);
});

test('added again, the folder says so', async () => {
  const { desktop, ids } = await withTwo('read_write');
  const path = (await desktop.call('folders_list', {})).items.find(folder => folder.id === ids[0])?.path ?? '';
  expect(await refusal(desktop.call('folder_revoke', { id: ids[0] ?? '', all: false, confirm: true }))).toBe('still_stopping');
  await desktop.call('folder_add', { path, access: 'read', max_data_level: 'public', agents: 'staff', click });
  expect((await desktop.call('folders_list', {})).stopping).toMatchObject([{ name: '報價', authorized_again: true }]);
});

test('a folder that may only be read is not in use', async () => {
  const { desktop } = await withTwo('read');
  expect(await desktop.call('folder_revoke', { all: true, confirm: true })).toEqual({ revoked: 3, stopped_task_ids: ['tsk_mock_running'] });
  expect((await desktop.call('folders_list', {})).stopping).toEqual([]);
});

test('what a test puts on the window about earlier tasks is in the list, next to what was revoked here', async () => {
  const before = { id: 'fld_mock_before', name: '去年的提案', change: 'revoked', since: now, restart_needed: true, not_ended_cleanly: true } as const;
  const fake: FakeLocalWork = { stopping: [before], withdrawn: 'stopping', given_back: true };
  const { desktop, ids } = await withTwo('read_write');
  await refusal(desktop.call('folder_revoke', { id: ids[0] ?? '', all: false, confirm: true }));
  vi.stubGlobal('window', { __fakeLocalWork: fake });
  const list = desktopCommands.folders_list.output.parse(await desktop.call('folders_list', {}));
  expect(list).toMatchObject({ withdrawn: 'stopping', given_back: true });
  expect(list.stopping).toEqual([before, { id: ids[0], name: '報價', change: 'revoked', since: now }]);
  expect(list.items).toHaveLength(2);
});
