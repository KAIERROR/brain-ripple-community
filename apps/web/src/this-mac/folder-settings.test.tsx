// The folder settings, rendered and clicked, with an App that answers as the test says. FAKE data only.
import type { DesktopCommand, DesktopOutput } from '@brain-ripple/contracts/desktop';
import { act } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { button, FakeElement, installFakeDom, press } from '../agent-thread/fake-dom.ts';
import type { DesktopApi } from './desktop-api.ts';
import { innerFolderText, notNotedText, restartBeforeText, restartNowText, restartText } from './folder-words.ts';
import type { Stopping } from './folder-words.ts';

const page = installFakeDom();
// With some buttons the page sends the App where they were pressed; this page has no layout.
Object.assign(FakeElement.prototype, { getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }) });
const { createRoot } = await import('react-dom/client');
const { FolderSettings } = await import('./folders.tsx');
const { DesktopFailure } = await import('./desktop-api.ts');

type Folder = DesktopOutput<'folders_list'>['items'][number];
const folder = (id: string, path: string): Folder => ({
  id, path, name: path.split('/').at(-1) ?? '', access: 'read_write', max_data_level: 'internal', agents: 'staff', synced_cloud: false, status: 'ok',
  last_used: null, created_at: '2026-12-05T01:00:00.000Z',
});
const work = folder('fld_work', '/Users/fake/work');
const plan = folder('fld_plan', '/Users/fake/work/plan');
const draft = folder('fld_draft', '/Users/fake/work/plan/draft');
const late = (more: Partial<Stopping> = {}): Stopping => ({ id: plan.id, name: plan.name, change: 'revoked', since: new Date().toISOString(), ...more });
const mayStill = '現在可能還在讀寫這個資料夾';
const notSeen = '目前找不到之前的工作還在使用「plan」。';
const looksAgain = '這一頁開著時會自己重新檢查';

let close = () => { /* set by open */ };
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] }); });
afterEach(() => { act(() => { close(); }); close = () => { /* closed */ }; vi.useRealTimers(); });

const settled = () => new Promise(resolve => { setTimeout(resolve, 5); });

/** The settings with an App that has these folders. `revoke`: its answers to 撤銷, in order: a refusal, or the tasks. */
async function open(folders: Folder[], { stopping, revoke = [] }: { stopping?: Stopping[]; revoke?: (string | string[] | Promise<string[]>)[] } = {}) {
  const mac = { folders, stopping, listed: 0, list: undefined as (() => Promise<unknown>) | undefined, revoked: [] as unknown[], added: {} as object };
  const answers: Partial<Record<DesktopCommand, (input: { id?: string; all?: boolean }) => Promise<unknown>>> = {
    folders_list: () => {
      mac.listed += 1;
      return mac.list?.() ?? Promise.resolve({ items: mac.folders, ...(mac.stopping && { stopping: mac.stopping }) });
    },
    folders_saved: () => Promise.resolve({ items: mac.folders.map(each => ({ ...each, status: 'not_read' })) }),
    folder_revoke: input => {
      mac.revoked.push(input);
      const answer = revoke.shift() ?? [];
      if (answer !== 'in_use') mac.folders = mac.folders.filter(each => !input.all && each.id !== input.id);
      return typeof answer === 'string' ? Promise.reject(new DesktopFailure(answer))
        : Promise.resolve(answer).then(tasks => ({ revoked: 1, stopped_task_ids: tasks }));
    },
    folder_pick: () => Promise.resolve({ picked: { path: draft.path, synced_cloud: false, refusal: null } }),
    folder_add: () => Promise.resolve({ ...draft, ...mac.added }),
  };
  const desktop = { call: (command: DesktopCommand, input: { id?: string; all?: boolean }) => answers[command]?.(input) } as unknown as DesktopApi;
  const box = page.createElement('div');
  page.body.appendChild(box);
  const root = createRoot(box as unknown as Element);
  close = () => { root.unmount(); page.body.removeChild(box); };
  await act(async () => { root.render(<FolderSettings desktop={desktop} />); await settled(); });
  return {
    mac,
    text: () => box.textContent,
    press: (name: string, nth = 0) => act(async () => { press(button(box, name, nth)); await settled(); }),
    /** Lets time go by in the steps in which the page may read the list again. */
    wait: async (seconds: number) => {
      for (let passed = 0; passed < seconds; passed += 3) await act(async () => { vi.advanceTimersByTime(3000); await settled(); });
    },
    disabled: (name: string) => button(box, name).disabled,
  };
}

test('no task uses the folder: it says what is revoked and what makes sure of it, not that it works at once', async () => {
  const at = await open([plan]);
  await at.press('撤銷');
  expect(at.text()).toContain('已撤銷，新的工作不能再用。' + restartBeforeText);
  expect(at.text()).not.toContain('立即生效');
  expect(at.mac.revoked).toEqual([{ id: plan.id, all: false, confirm: false }]);
});

test('a task uses the folder: it asks first, then says that the task was asked to stop', async () => {
  const at = await open([plan], { revoke: ['in_use', ['tsk_1', 'tsk_2']] });
  await at.press('撤銷');
  expect(at.text()).toContain('正在使用「plan」。撤銷後會要求它們停下來，已寫出的檔案不會收回。' + restartText);
  expect(at.text()).toContain(plan.path);
  await at.press('要求停下並撤銷');
  expect(at.mac.revoked).toEqual([{ id: plan.id, all: false, confirm: false }, { id: plan.id, all: false, confirm: true }]);
  expect(at.text()).toContain('已撤銷，新的工作不能再用。已要求 2 件正在使用的工作停下來。');
  expect(at.text()).not.toContain(plan.path);
});

test('while the tasks are asked to stop, the change cannot be asked for a second time', async () => {
  const at = await open([plan], { revoke: ['in_use', new Promise(() => undefined)] });
  await at.press('撤銷');
  await at.press('要求停下並撤銷');
  expect(at.disabled('正在要求工作停下來…')).toBe(true);
});

test('a task has not stopped: the question goes away, and the page says so until the task is not seen any more', async () => {
  const at = await open([plan], { revoke: ['in_use', 'still_stopping'] });
  await at.press('撤銷');
  at.mac.stopping = [late()];
  await at.press('要求停下並撤銷');
  expect(at.text()).not.toContain('要求停下並撤銷');
  expect(at.text()).not.toContain(plan.path);
  expect(at.text()).toContain('「plan」已經撤銷，新的工作不能再用。但還有工作沒有停下來，' + mayStill);
  expect(at.text()).not.toContain('沒有完成');
  expect(at.text()).not.toContain('連線');

  await at.wait(3);
  expect(at.text()).toContain(mayStill);
  at.mac.stopping = undefined;
  await at.wait(3);
  expect(at.text()).not.toContain(mayStill);
  expect(at.text()).toContain(notSeen + restartBeforeText);
});

test('it stopped before the list was read: it says what is revoked', async () => {
  const at = await open([plan], { revoke: ['still_stopping'] });
  await at.press('撤銷');
  expect(at.text()).toContain('已撤銷，新的工作不能再用。' + restartBeforeText);
});

test('a task has not stopped and the list cannot be read: it still says that the task may be using the folder', async () => {
  const at = await open([plan], { revoke: ['still_stopping'] });
  at.mac.list = () => Promise.reject(new DesktopFailure('bridge_offline'));
  await at.press('撤銷');
  expect(at.text()).toContain('設定已經改了，但無法確認之前的工作是否停下來了，可能還在讀寫這個資料夾。' + restartText);
  expect(at.text()).not.toContain(looksAgain);
});

test('a task has not stopped and there is no note of the folder: it says that too, whatever the list says next', async () => {
  const at = await open([plan], { revoke: ['in_use', 'still_stopping_not_noted'] });
  await at.press('撤銷');
  at.mac.stopping = [late()];
  await at.press('要求停下並撤銷');
  expect(at.text()).not.toContain('要求停下並撤銷');
  expect(at.text()).toContain(mayStill);
  expect(at.text()).toContain(notNotedText);
  at.mac.stopping = undefined;
  await at.wait(3);
  expect(at.text()).not.toContain(mayStill);
  expect(at.text()).toContain(notNotedText);
});

test('it stopped before the list was read and there is no note of the folder: it says what is revoked, and that', async () => {
  const at = await open([plan], { revoke: ['still_stopping_not_noted'] });
  await at.press('撤銷');
  expect(at.text()).toContain('已撤銷，新的工作不能再用。' + restartBeforeText + '但' + notNotedText);
});

test('the list is read again every 3 seconds only while a task has not stopped', async () => {
  const at = await open([plan]);
  await at.wait(9);
  expect(at.mac.listed).toBe(1);
  act(() => { close(); });
  const other = await open([], { stopping: [late()] });
  await other.wait(9);
  expect(other.mac.listed).toBe(4);
  other.mac.stopping = undefined;
  await other.wait(3);
  await other.wait(9);
  expect(other.mac.listed).toBe(5);
});

test('a read that fails keeps what the page says about the task', async () => {
  const at = await open([], { stopping: [late()] });
  at.mac.list = () => Promise.reject(new DesktopFailure('bridge_offline'));
  await at.wait(3);
  expect(at.text()).toContain(mayStill);
});

test('of two reads at the same time, the one asked for last is shown', async () => {
  const at = await open([], { stopping: [late()] });
  let answerOld: (list: unknown) => void = () => undefined;
  at.mac.list = () => new Promise(resolve => { answerOld = resolve; });
  await at.wait(3);
  at.mac.list = undefined;
  at.mac.stopping = [late({ restart_needed: true })];
  await at.wait(3);
  expect(at.text()).toContain(restartNowText);
  await act(async () => { answerOld({ items: [] }); await settled(); });
  expect(at.text()).toContain(restartNowText);
  expect(at.text()).not.toContain(notSeen);
});

test('opened more than a minute after the stop began: it asks for a restart of the Mac at once, never of the App', async () => {
  const at = await open([], { stopping: [late({ since: new Date(Date.now() - 61_000).toISOString() })] });
  expect(at.text()).toContain(restartNowText);
  expect(at.text()).not.toMatch(/Brain Ripple/);
});

test('nobody can tell whether one of the tasks stopped: it says so, and not that the page looks again', async () => {
  const at = await open([], { stopping: [late()] });
  expect(at.text()).toContain(looksAgain);
  // The App says it once for the folder, and not for how many of its tasks.
  at.mac.stopping = [late({ restart_needed: true })];
  await at.wait(3);
  expect(at.text()).toContain('但無法確認之前的工作是否停下來了，可能還在讀寫這個資料夾。' + restartNowText);
  expect(at.text()).not.toContain(looksAgain);
  expect(at.text()).not.toContain('還有工作沒有停下來');
});

test('no time is given: the minute counts from when the page first saw it', async () => {
  const at = await open([], { stopping: [{ id: plan.id, name: plan.name, change: 'revoked' }] });
  await at.wait(57);
  expect(at.text()).toContain(mayStill);
  expect(at.text()).not.toContain(restartNowText);
  await at.wait(3);
  expect(at.text()).toContain(restartNowText);
});

test('the folder goes on under a newer id: it is not said to be out of use', async () => {
  const at = await open([], { stopping: [late()] });
  at.mac.stopping = [late({ id: 'fld_newer' })];
  await at.wait(3);
  expect(at.text()).toContain(mayStill);
  expect(at.text()).not.toContain(notSeen);
});

test('folders around it are authorized: it names the closest one and says that its settings count', async () => {
  const at = await open([work, plan, draft]);
  await at.press('撤銷', 2);
  expect(at.text()).toContain('它在「plan」裡面，會照「plan」的設定使用。' + restartBeforeText);
  expect(at.text()).not.toContain('新的工作不能再用');
  expect(at.text()).not.toContain(innerFolderText);
});

test('a folder inside it is authorized: it says that this one can still be used', async () => {
  const at = await open([work, plan]);
  await at.press('撤銷');
  expect(at.text()).toContain('已撤銷，新的工作不能再用。' + restartBeforeText + innerFolderText);
});

test('no folder inside it is authorized: it says nothing about one', async () => {
  const at = await open([plan, folder('fld_other', '/Users/fake/work/planning')]);
  await at.press('撤銷');
  expect(at.text()).toContain('已撤銷，新的工作不能再用。');
  expect(at.text()).not.toContain(innerFolderText);
});

test('a folder inside it is authorized and the task was slow: it still says so when the task is not seen any more', async () => {
  const at = await open([draft], { stopping: [late({ inner_granted: true })] });
  expect(at.text()).toContain(innerFolderText);
  at.mac.stopping = undefined;
  await at.wait(3);
  expect(at.text()).toContain(notSeen);
  expect(at.text()).toContain(innerFolderText);
});

test.each([
  ['a task has more in the folder around it', { outer_wider: 'in_use' }, `已授權。正在跑的工作還是照原來的設定，新的設定從下一件工作開始。${restartBeforeText}`],
  ['the folder around it gives more, and no task has it', { outer_wider: 'unused' }, `已授權。${restartBeforeText}`],
  ['no folder around it gives more', {}, '已授權。'],
] as const)('a folder is added, %s', async (_when, added, said) => {
  const at = await open([work]);
  at.mac.added = added;
  await at.press('加入資料夾…');
  await at.press('授權');
  expect(at.text()).toContain(said);
  expect(at.text().includes('重新開機')).toBe(said.includes('重新開機'));
  expect(at.text().includes('下一件工作')).toBe(said.includes('下一件工作'));
});

const cannot = '你現在的身分不能用這台 Mac 上的資料夾';
const noEffect = '這些授權和工具現在沒有作用。身分改回來以後會再生效，不想留的可以先撤銷或關掉。';
/** The App answers with these folders and with what became of the local work of a person who may not use it. */
const answers = (right: object) => () => Promise.resolve({ items: [plan], ...right });

test('the person may not use local work: the folders stay on the page and can be revoked, and it says what became of the work until they may again', async () => {
  const at = await open([plan]);
  expect(at.text()).not.toContain(cannot);
  act(() => { close(); });
  const other = await open([plan], { stopping: [late()] });
  other.mac.list = answers({ withdrawn: 'stopping' });
  await other.wait(3);
  expect(other.text()).toContain(cannot + '，但還有本機工作沒有停下來');
  expect(other.text()).toContain(noEffect);
  expect(other.text()).toContain(plan.path);
  expect(other.disabled('撤銷')).toBe(false);
  // Nothing on the list is still stopping, and the page goes on reading it.
  other.mac.list = answers({ withdrawn: 'stopped' });
  await other.wait(3);
  expect(other.text()).toContain(cannot + '，本機工作已經停止。');
  expect(other.text()).toContain(noEffect);
  other.mac.list = answers({});
  await other.wait(3);
  expect(other.text()).not.toContain(cannot);
  expect(other.text()).not.toContain(noEffect);
  expect(other.text()).toContain(plan.path);
});

test('the minute after which it asks for a restart is counted from when the page first saw that the work goes on', async () => {
  const at = await open([plan], { stopping: [late()] });
  at.mac.list = answers({ withdrawn: 'stopping' });
  await at.wait(3);
  await at.wait(57);
  expect(at.text()).toContain('現在可能還在讀寫。我們會繼續停止它。');
  expect(at.text()).not.toContain('請把這台 Mac 重新開機。');
  await at.wait(3);
  expect(at.text()).toContain('我們會繼續停止它。請把這台 Mac 重新開機。');
});

test('they may again while earlier work goes on: it tells of the work, and not that the authorizations have no effect', async () => {
  const at = await open([plan], { stopping: [late()] });
  at.mac.list = answers({ withdrawn: 'stopping', given_back: true });
  await at.wait(3);
  expect(at.text()).toContain('之前的本機工作還沒停下來');
  expect(at.text()).not.toContain(cannot);
  expect(at.text()).not.toContain(noEffect);
});
