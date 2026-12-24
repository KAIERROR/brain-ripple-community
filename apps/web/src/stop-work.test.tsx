import type { KeyboardEvent, ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { defaultTierLabels } from '@brain-ripple/contracts/members';

import type { StopAction, StopScope, StopState } from './stop-work.tsx';

const tauri = vi.hoisted(() => ({ invoke: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>() }));
// The app answers the version check (desktop-ipc.tsx) with the same version; other calls go to the mock.
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => true,
  invoke: (cmd: string, args?: unknown) => cmd === 'desktop_protocol' ? import('./desktop-ipc.tsx').then(ipc => ipc.DESKTOP_PROTOCOL) : tauri.invoke(cmd, args),
}));

const { everyoneQuestion, myRunningCount, nextStop, pressedTooSoon, stopFailure, stopRefused, stopShown, stoppedWords, StopWorkView } =
  await import('./stop-work.tsx');
const { ApiFailure } = await import('./api.ts');
const { rememberTierNames } = await import('./tier-names.ts');
const { HumanPressRefused } = await import('./human-press.ts');
const { RunRing } = await import('./nav/rail.tsx');

const press = { detail: 1, timeStamp: 1_000, clientX: 30, clientY: 12, currentTarget: { getBoundingClientRect: () => ({ left: 10, top: 5, width: 80, height: 24 }) } };
interface Props {
  children?: ReactNode; className?: string; disabled?: boolean; onClick?: (event: typeof press) => void;
  onKeyDown?: (event: Pick<KeyboardEvent, 'repeat' | 'key' | 'preventDefault'>) => void; role?: string;
}

/** The first element for which `fits` holds, in the tree a view returned. */
function find(tree: ReactNode, fits: (element: ReactElement<Props>) => boolean): Props | undefined {
  if (Array.isArray(tree)) return tree.map(item => find(item as ReactNode, fits)).find(Boolean);
  if (!tree || typeof tree !== 'object' || !('props' in tree)) return undefined;
  const element = tree as ReactElement<Props>;
  return fits(element) ? element.props : find(element.props.children, fits);
}
/** The <button> whose text starts with `name` (a choice has a small line below its name). */
const button = (tree: ReactNode, name: string) => find(tree, element => element.type === 'button'
  && (Array.isArray(element.props.children) ? (element.props.children as ReactNode[])[0] : element.props.children) === name);

const view = (state: StopState, isCore = true, tooSoon = () => false) => {
  const onAction = vi.fn<(action: StopAction) => void>();
  const onSend = vi.fn<(scope: StopScope, human: Promise<void>) => void>();
  return { tree: StopWorkView({ state, isCore, onAction, onSend, tooSoon }), onAction, onSend };
};
const html = (state: StopState, isCore = true) => renderToStaticMarkup(view(state, isCore).tree);
/** The text of the one button that takes the keyboard when the panel opens. */
const focused = (markup: string) => [...markup.matchAll(/<button[^>]*autofocus=""[^>]*>([^<]+)/g)].map(match => match[1]);

beforeEach(() => {
  tauri.invoke.mockReset();
  // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
  tauri.invoke.mockImplementation(cmd => cmd === 'confirm_human_click' ? Promise.reject({ code: 'not_human', message: '這個點擊不是真人操作，已拒絕。' }) : Promise.resolve(false));
});

describe('the steps', () => {
  test('my own work stops from the menu: two presses', () => {
    const menu = nextStop({ step: 'idle' }, { type: 'toggle' });
    expect(menu).toEqual({ step: 'menu' });
    expect(nextStop(menu, { type: 'send', scope: 'mine' })).toMatchObject({ step: 'stopping', scope: 'mine' });
  });

  test('everyone\'s work never stops from the menu, only from the question after it', () => {
    const menu: StopState = { step: 'menu' };
    expect(nextStop(menu, { type: 'send', scope: 'tenant' })).toBe(menu);
    const asked = nextStop(menu, { type: 'ask-everyone' });
    expect(asked).toEqual({ step: 'confirm', count: 'loading' });
    expect(nextStop(asked, { type: 'send', scope: 'tenant' })).toMatchObject({ step: 'stopping', scope: 'tenant' });
  });

  test('nothing is sent from a closed panel, and a request on its way is neither closed nor sent twice', () => {
    const idle: StopState = { step: 'idle' };
    for (const scope of ['mine', 'tenant'] as const) expect(nextStop(idle, { type: 'send', scope })).toBe(idle);
    const stopping: StopState = { step: 'stopping', scope: 'mine', count: 'unknown' };
    for (const action of [{ type: 'close' }, { type: 'toggle' }, { type: 'send', scope: 'mine' }, { type: 'send', scope: 'tenant' }] as const) {
      expect(nextStop(stopping, action)).toBe(stopping);
    }
  });

  test('a failure is a failure, not 0 stopped', () => {
    const stopping: StopState = { step: 'stopping', scope: 'tenant', count: 3 };
    expect(nextStop(stopping, { type: 'failed', message: '連不上伺服器' })).toEqual({ step: 'error', message: '連不上伺服器' });
    expect(nextStop(stopping, { type: 'stopped', count: 2, complete: true })).toEqual({ step: 'done', count: 2, complete: true });
  });
});

describe('the panels', () => {
  test('「停止」 shows for the core tier in every step, and never for anyone else', () => {
    const steps: StopState[] = [{ step: 'idle' }, { step: 'menu' }, { step: 'confirm', count: 4 }, { step: 'done', count: 1, complete: true }, { step: 'error', message: '失敗' }];
    for (const step of steps) {
      expect(html(step), step.step).toContain('aria-label="停止 Agent 工作"');
      expect(html(step, false), step.step).toBe('');
    }
  });

  test('the menu and the question give the keyboard to 取消, never to a button that stops', () => {
    expect(focused(html({ step: 'menu' }))).toEqual(['取消']);
    expect(focused(html({ step: 'confirm', count: 4 }))).toEqual(['取消']);
  });

  test('the question says how many, from the server', () => {
    expect(html({ step: 'confirm', count: 4 })).toContain('確定停止全公司約 4 件執行中的工作？');
    expect(everyoneQuestion(0).title).toContain('0 件');
  });

  test('a number that is not known is said so, never shown as a number', () => {
    for (const count of ['loading', 'unknown'] as const) {
      const { title, note } = everyoneQuestion(count);
      expect(title + note).not.toMatch(/\d/);
      expect(note).toContain(count === 'loading' ? '正在讀取件數' : '讀不到件數');
      // Not knowing the number never blocks the stop.
      expect(button(view({ step: 'confirm', count }).tree, '確定停全公司')?.disabled).toBe(false);
    }
  });

  test('every button that sends is off while the request is on its way', () => {
    for (const scope of ['mine', 'tenant'] as const) {
      const { tree } = view({ step: 'stopping', scope, count: 3 });
      expect(button(tree, '停止中…')?.disabled, scope).toBe(true);
      expect(button(tree, '取消')?.disabled, scope).toBe(true);
    }
  });

  test('the result is the server\'s number; a failure says why and no number', () => {
    expect(html({ step: 'done', count: 3, complete: true })).toMatch(/role="status">已停止 3 件</);
    const failed = html({ step: 'error', message: '連不上伺服器' });
    expect(failed).toMatch(/role="alert">連不上伺服器</);
    expect(failed).not.toContain('已停止');
  });

  test('a stop that is not complete asks for another press instead of reading like a plain success', () => {
    const state = nextStop({ step: 'stopping', scope: 'mine', count: 'unknown' }, { type: 'stopped', count: 2, complete: false });
    expect(state).toEqual({ step: 'done', count: 2, complete: false });
    const incomplete = html(state);
    expect(incomplete).toContain('<p class="stop-panel" role="alert">停止沒有全部完成，請再按一次。已停止 2 件</p>');
    expect(incomplete).not.toContain('role="status"');
    // The schedules it did pause are named here too.
    expect(html({ step: 'done', count: 2, pausedSchedules: 1, complete: false }))
      .toContain('role="alert">停止沒有全部完成，請再按一次。已停止 2 件，也暫停了 1 個排程。');
    // The button to press again is right there, and the press opens the choice again.
    expect(incomplete).toContain('aria-label="停止 Agent 工作"');
    expect(nextStop(state, { type: 'toggle' })).toEqual({ step: 'menu' });
  });

  test('both ways of stopping say schedules pause too, and who turns them back on', () => {
    expect(html({ step: 'menu' })).toContain('我所有執行中的工作，也暫停我和我 Agent 的排程');
    for (const count of [4, 'loading', 'unknown'] as const) {
      expect(html({ step: 'confirm', count }), String(count)).toContain('全公司的排程也會暫停，要由設定的人各自恢復。');
    }
  });

  test('the result names the schedules the server paused, and only a number it gave', () => {
    expect(nextStop({ step: 'stopping', scope: 'mine', count: 'unknown' }, { type: 'stopped', count: 1, pausedSchedules: 2, complete: true }))
      .toEqual({ step: 'done', count: 1, pausedSchedules: 2, complete: true });
    expect(html({ step: 'done', count: 3, pausedSchedules: 2, complete: true })).toMatch(/role="status">已停止 3 件，也暫停了 2 個排程。設定的人要到「排程」頁按「恢復」。</);
    // No schedule paused, or a server that does not say: nothing about schedules, never 「0 個排程」.
    expect(stoppedWords(3, 0)).toBe('已停止 3 件');
    expect(stoppedWords(3)).toBe('已停止 3 件');
  });

  test('both sending buttons hand on the app\'s refusal, never a press that is let through', async () => {
    for (const [state, name, scope, action] of [
      [{ step: 'menu' }, '停我的', 'mine', 'stop'], [{ step: 'confirm', count: 4 }, '確定停全公司', 'tenant', 'stop_all'],
    ] as const) {
      const { tree, onSend } = view(state);
      button(tree, name)?.onClick?.(press);
      expect(onSend, name).toHaveBeenCalledOnce();
      expect(onSend.mock.calls[0]?.[0]).toBe(scope);
      await expect(onSend.mock.calls[0]?.[1]).rejects.toBeInstanceOf(HumanPressRefused);
      expect(tauri.invoke).toHaveBeenCalledWith('confirm_human_click', expect.objectContaining({ action }));
      tauri.invoke.mockClear();
    }
  });

  test('停全公司 in the menu sends nothing: it only asks', () => {
    const { tree, onAction, onSend } = view({ step: 'menu' });
    button(tree, '停全公司')?.onClick?.(press);
    expect(onAction).toHaveBeenCalledWith({ type: 'ask-everyone' });
    expect(onSend).not.toHaveBeenCalled();
  });

  test('a press on 確定停全公司 that came too soon sends nothing and asks the app nothing', () => {
    const { tree, onAction, onSend } = view({ step: 'confirm', count: 4 }, true, () => true);
    button(tree, '確定停全公司')?.onClick?.(press);
    expect(onSend).not.toHaveBeenCalled();
    expect(onAction).not.toHaveBeenCalled();
    expect(tauri.invoke).not.toHaveBeenCalled();
  });

  test('the second press of a double press never answers the question, however slow it is', () => {
    expect(pressedTooSoon({ detail: 2, timeStamp: 1_900 }, 1_000)).toBe(true);
    expect(pressedTooSoon({ detail: 1, timeStamp: 1_900 }, 1_000)).toBe(false);
  });

  test('a press in the first half second of the question, or with no question, does not answer it', () => {
    expect(pressedTooSoon({ detail: 1, timeStamp: 1_499 }, 1_000)).toBe(true);
    expect(pressedTooSoon({ detail: 0, timeStamp: 1_499 }, 1_000), 'a key').toBe(true);
    expect(pressedTooSoon({ detail: 1, timeStamp: 1_900 }, Infinity)).toBe(true);
    expect(pressedTooSoon({ detail: 1, timeStamp: 1_500 }, 1_000)).toBe(false);
    expect(pressedTooSoon({ detail: 0, timeStamp: 1_500 }, 1_000), 'a key').toBe(false);
  });

  test('both choices in the menu are red, and only 停我的 is filled', () => {
    const { tree } = view({ step: 'menu' });
    expect(button(tree, '停我的')?.className).toBe('stop-choice danger');
    expect(button(tree, '停全公司')?.className).toBe('stop-choice danger outline');
  });

  test('an Enter still held down from opening a panel presses nothing in it', () => {
    for (const [state, role] of [[{ step: 'menu' }, 'dialog'], [{ step: 'confirm', count: 4 }, 'alertdialog']] as const) {
      const panel = find(view(state).tree, element => element.props.role === role);
      const held = { repeat: true, key: 'Enter', preventDefault: vi.fn() };
      panel?.onKeyDown?.(held);
      expect(held.preventDefault, role).toHaveBeenCalledOnce();
      const fresh = { repeat: false, key: 'Enter', preventDefault: vi.fn() };
      panel?.onKeyDown?.(fresh);
      expect(fresh.preventDefault, role).not.toHaveBeenCalled();
    }
  });
});

describe('my running count', () => {
  const tasks = [{ status: 'running' }, { status: 'queued' }, { status: 'running' }] as const;
  const ring = (running: Parameters<typeof RunRing>[0]['running'], quotaOut = false) =>
    renderToStaticMarkup(<RunRing running={running} quotaOut={quotaOut} onOpen={vi.fn()} />);

  test('a list that is loading or could not be read is not 0', () => {
    expect(myRunningCount('ok', tasks)).toBe(2);
    expect(myRunningCount('ok', [])).toBe(0);
    expect(myRunningCount('loading', [])).toBe('loading');
    expect(myRunningCount('failed', [])).toBe('unknown');
  });

  test('the ring says it counts mine, and goes away only for a real 0', () => {
    expect(ring(2)).toContain('>我的<');
    expect(ring(2)).toContain('aria-label="你的執行中工作 2 件"');
    expect(ring(0)).toBe('');
    expect(ring('loading')).toContain('件數讀取中');
    expect(ring('unknown')).toContain('件數讀不到');
    expect(ring(0, true)).toContain('有 AI 帳號額度用完');
  });
});

describe('before the page knows who I am', () => {
  test('「停止」 shows while who I am is still being read, for whatever role the defaults say', () => {
    expect(stopShown('loading', false)).toBe(true);
    expect(html({ step: 'idle' }, stopShown('loading', false))).toContain('aria-label="停止 Agent 工作"');
  });

  test('「停止」 shows when who I am could not be read', () => {
    expect(stopShown('failed', false)).toBe(true);
    expect(html({ step: 'idle' }, stopShown('failed', false))).toContain('aria-label="停止 Agent 工作"');
  });

  test('「停止」 stays away from someone known to be an ordinary member, and stays for the core tier', () => {
    expect(stopShown('ok', false)).toBe(false);
    expect(html({ step: 'idle' }, stopShown('ok', false))).toBe('');
    expect(stopShown('ok', true)).toBe(true);
  });

  test('a refusal from the server says only the core tier may stop and nothing stopped; other failures keep their reason', () => {
    expect(stopFailure(new ApiFailure(403))).toBe(stopRefused());
    expect(stopRefused()).toContain(`只有${defaultTierLabels.core}`);
    expect(stopRefused()).toContain('沒有停掉任何工作');
    expect(stopFailure(new ApiFailure(503))).toBe('服務暫時忙碌，請稍後再試。');
    expect(html({ step: 'error', message: stopFailure(new ApiFailure(403)) })).toContain(`role="alert">${stopRefused()}<`);
  });

  test('the refusal names the core tier the way this workspace calls it', () => {
    rememberTierNames({ tier_labels: { ...defaultTierLabels, core: '核心小組' }, hidden_tiers: [], admin_user_id: null });
    try {
      expect(stopFailure(new ApiFailure(403))).toBe('只有核心小組可以停止 Agent 工作，這次沒有停掉任何工作。');
    } finally {
      rememberTierNames(undefined);
    }
  });
});
