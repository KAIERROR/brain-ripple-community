import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, Ref } from 'react';

import { failure } from './agents-views.tsx';
import { stopIncompleteText } from './agents-api.ts';
import { ApiFailure } from './api.ts';
import { pressedByHuman } from './human-press.ts';
import { tierName } from './tier-names.ts';
import type { AgentTask } from './agents-api.ts';
import type { AgentsState } from './use-agents.ts';

/** A number the server answered, or why there is none. Only a real 0 counts as 「nothing is running」. */
export type KnownCount = number | 'loading' | 'unknown';

/** My own running tasks. A list that is still loading or could not be read is never 0. */
export function myRunningCount(read: AgentsState['openTasksRead'], openTasks: readonly Pick<AgentTask, 'status'>[]): KnownCount {
  if (read !== 'ok') return read === 'failed' ? 'unknown' : 'loading';
  return openTasks.filter(task => task.status === 'running').length;
}

export type StopScope = 'mine' | 'tenant';
export type StopState =
  | { step: 'idle' }
  | { step: 'menu' }
  | { step: 'confirm'; count: KnownCount }
  | { step: 'stopping'; scope: StopScope; count: KnownCount }
  | { step: 'done'; count: number; pausedSchedules?: number | undefined; complete: boolean }
  | { step: 'error'; message: string };

export type StopAction =
  | { type: 'toggle' } | { type: 'close' } | { type: 'ask-everyone' } | { type: 'counted'; count: KnownCount }
  | { type: 'send'; scope: StopScope } | { type: 'stopped'; count: number; pausedSchedules?: number | undefined; complete: boolean }
  | { type: 'failed'; message: string };

/** My own work: 「停止」, 「停我的」. Everyone's: one more press, on the question that says how many. */
export function nextStop(state: StopState, action: StopAction): StopState {
  switch (action.type) {
    case 'stopped': return { step: 'done', count: action.count, pausedSchedules: action.pausedSchedules, complete: action.complete };
    case 'failed': return { step: 'error', message: action.message };
    case 'counted': return state.step === 'confirm' ? { step: 'confirm', count: action.count } : state;
    case 'ask-everyone': return state.step === 'menu' ? { step: 'confirm', count: 'loading' } : state;
    case 'send': {
      const from = action.scope === 'mine' ? 'menu' : 'confirm';
      if (state.step !== from) return state;
      return { step: 'stopping', scope: action.scope, count: state.step === 'confirm' ? state.count : 'unknown' };
    }
    case 'close': return state.step === 'stopping' ? state : { step: 'idle' };
    case 'toggle': {
      if (state.step === 'stopping') return state;
      return state.step === 'menu' || state.step === 'confirm' ? { step: 'idle' } : { step: 'menu' };
    }
  }
}

/** The question before everyone's work stops, with the number when the server gave one. */
export function everyoneQuestion(count: KnownCount): { title: string; note: string } {
  if (count === 'loading') return { title: '確定停止全公司所有執行中的工作？', note: '正在讀取件數…' };
  if (count === 'unknown') return { title: '確定停止全公司所有執行中的工作？', note: '現在讀不到件數，仍然可以停止。' };
  return {
    title: `確定停止全公司約 ${String(count)} 件執行中的工作？`,
    note: '這是剛才的件數，停完會顯示實際停了幾件。',
  };
}

/**
 * 「停止」 is hidden only from someone known to be outside the core tier. While who I am is still being read, or could
 * not be read, it shows: a core person must be able to stop work then too, and the server refuses everyone else.
 */
export function stopShown(identity: AgentsState['identity'], isCore: boolean) {
  return identity !== 'ok' || isCore;
}

/** The server said no: this person is not in the core tier, and none of the work stopped. The tier has this workspace's name. */
export const stopRefused = () => `只有${tierName('core')}可以停止 Agent 工作，這次沒有停掉任何工作。`;

export function stopFailure(problem: unknown) {
  return problem instanceof ApiFailure && problem.status === 403 ? stopRefused() : failure(problem);
}

/** What a stop paused besides work: the schedules it turned off stay off until each one's owner turns it back on. */
export const schedulesPausedNote = '全公司的排程也會暫停，要由設定的人各自恢復。';

/** The result, with the server's numbers. A server that does not say how many schedules it paused gets no schedule words. */
export function stoppedWords(count: number, pausedSchedules?: number): string {
  const tasks = `已停止 ${String(count)} 件`;
  if (pausedSchedules === undefined || pausedSchedules === 0) return tasks;
  return `${tasks}，也暫停了 ${String(pausedSchedules)} 個排程。設定的人要到「排程」頁按「恢復」。`;
}

/** How long the question must be there before a press on it counts. */
const QUESTION_SETTLES_MS = 500;

/** 「確定停全公司」 opens where 「停全公司」 was, so the second half of a double press would land on it. Times are `performance.now()`. */
export function pressedTooSoon(press: { detail: number; timeStamp: number }, shownAt: number): boolean {
  return press.detail > 1 || press.timeStamp - shownAt < QUESTION_SETTLES_MS;
}

export interface StopWorkViewProps {
  state: StopState;
  /** Core tier, or not known yet (see `stopShown`). Only the core tier may stop work this way; the server refuses everyone else. */
  isCore: boolean;
  onAction: (action: StopAction) => void;
  onSend: (scope: StopScope, human: Promise<void>) => void;
  /** Whether this press on the question came too fast to be an answer to it. */
  tooSoon: (press: { detail: number; timeStamp: number }) => boolean;
  trigger?: Ref<HTMLButtonElement>;
}

/** An Enter key that is still held down from opening a panel must not press a button in it. */
export const ignoreHeldEnter = (event: KeyboardEvent) => {
  if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
};

export function StopWorkView({ state, isCore, onAction, onSend, tooSoon, trigger }: StopWorkViewProps) {
  if (!isCore) return null;
  const busy = state.step === 'stopping';
  const everyone = state.step === 'confirm' || (state.step === 'stopping' && state.scope === 'tenant');
  const menu = state.step === 'menu' || (state.step === 'stopping' && state.scope === 'mine');
  const question = everyone ? everyoneQuestion(state.count) : undefined;
  return (
    <>
      <button type="button" className="danger stop-work" aria-label="停止 Agent 工作" aria-haspopup="dialog" aria-expanded={menu || everyone}
        ref={trigger} onClick={() => { onAction({ type: 'toggle' }); }}>停止</button>
      {menu && (
        <div key="menu" className="stop-panel" role="dialog" aria-labelledby="stop-panel-title" onKeyDown={ignoreHeldEnter}>
          <strong id="stop-panel-title">要停哪些 Agent 工作？</strong>
          <button type="button" className="stop-choice danger" disabled={busy} onClick={event => {
            const human = pressedByHuman('stop', event);
            onSend('mine', human);
          }}>{busy ? '停止中…' : '停我的'}<small>我所有執行中的工作，也暫停我和我 Agent 的排程</small></button>
          <button type="button" className="stop-choice danger outline" disabled={busy}
            onClick={() => { onAction({ type: 'ask-everyone' }); }}>停全公司<small>每個人的 Agent 工作都停</small></button>
          {/* Not 停我的: it also pauses schedules, and Return or Space stops it without Touch ID. */}
          <button type="button" autoFocus disabled={busy} onClick={() => { onAction({ type: 'close' }); }}>取消</button>
        </div>
      )}
      {question && (
        <div key="confirm" className="stop-panel everyone" role="alertdialog" aria-labelledby="stop-panel-title" aria-describedby="stop-panel-note"
          onKeyDown={ignoreHeldEnter}>
          <strong id="stop-panel-title">{question.title}</strong>
          <p id="stop-panel-note">包含同事的工作，停掉後要重新交辦。{schedulesPausedNote}<br />{question.note}</p>
          <button type="button" className="stop-choice danger outline" disabled={busy} onClick={event => {
            if (tooSoon(event)) return;
            const human = pressedByHuman('stop_all', event);
            onSend('tenant', human);
          }}>{busy ? '停止中…' : '確定停全公司'}</button>
          <button type="button" autoFocus disabled={busy} onClick={() => { onAction({ type: 'close' }); }}>取消</button>
        </div>
      )}
      {state.step === 'done' && state.complete && <p className="stop-panel" role="status">{stoppedWords(state.count, state.pausedSchedules)}</p>}
      {state.step === 'done' && !state.complete && (
        <p className="stop-panel" role="alert">{stopIncompleteText}。{stoppedWords(state.count, state.pausedSchedules)}</p>
      )}
      {state.step === 'error' && <p className="stop-panel" role="alert">{state.message}</p>}
    </>
  );
}

/** The one 「停止」 button of the rail (of the top bar on a phone). It never depends on how much is running. */
export function StopWork({ agents }: { agents: AgentsState }) {
  const [state, setState] = useState<StopState>({ step: 'idle' });
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  // No question on the screen: no press can be late enough.
  const questionShownAt = useRef(Infinity);
  const { api, refresh } = agents;
  const shown = stopShown(agents.identity, agents.isAdmin);
  const open = state.step !== 'idle';
  const asking = state.step === 'confirm';

  useEffect(() => {
    if (!open) return undefined;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !box.current?.contains(event.target)) setState(current => nextStop(current, { type: 'close' }));
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setState(current => nextStop(current, { type: 'close' }));
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  useEffect(() => {
    if (!asking) return undefined;
    questionShownAt.current = performance.now();
    let current = true;
    const counted = (count: KnownCount) => {
      if (!current) return;
      // The new words can move the buttons under a finger, so the question has to settle again.
      questionShownAt.current = performance.now();
      setState(shown => nextStop(shown, { type: 'counted', count }));
    };
    api.stopCount().then(counted, () => { counted('unknown'); });
    return () => { current = false; questionShownAt.current = Infinity; };
  }, [asking, api]);

  // The pressed button is gone with its panel: the keyboard goes back to 「停止」, unless it already went elsewhere.
  const before = useRef(state.step);
  useEffect(() => {
    const closed = before.current !== 'idle' && before.current !== state.step && !['menu', 'confirm', 'stopping'].includes(state.step);
    before.current = state.step;
    if (closed && (document.activeElement === null || document.activeElement === document.body)) trigger.current?.focus();
  }, [state.step]);

  const onSend = (scope: StopScope, human: Promise<void>) => {
    const next = nextStop(state, { type: 'send', scope });
    if (next === state) return;
    setState(next);
    human.then(() => api.stop(scope)).then(result => {
      setState(current => nextStop(current, { type: 'stopped', count: result.stopped_task_ids.length,
        pausedSchedules: result.paused_schedule_count, complete: result.complete }));
      void refresh();
    }, (problem: unknown) => {
      setState(current => nextStop(current, { type: 'failed', message: stopFailure(problem) }));
    });
  };
  return (
    <div className="stop-box" ref={box}>
      <StopWorkView state={state} isCore={shown} trigger={trigger} onSend={onSend}
        tooSoon={press => pressedTooSoon(press, questionShownAt.current)}
        onAction={action => { setState(current => nextStop(current, action)); }} />
    </div>
  );
}

