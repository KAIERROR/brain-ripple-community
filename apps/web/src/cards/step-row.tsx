// The steps an Agent took, one row each: how the step stands, and under it why and when. Used in the Agent DM and on a
// task card. Only what the server says is shown; 「done」 means that the step ended, not that it reached what it was for.
import type { TaskStatus } from '@brain-ripple/contracts/a2a';
import type { StepState, StepWaitingFor } from '@brain-ripple/contracts/bridge';
import { shownStepState, stepReasonLabels } from '@brain-ripple/contracts/dm';

import type { LiveStep } from '../agent-thread/thread-model.ts';
import { when } from './card-rules.ts';

const marks: Record<StepState, string> = { running: '◌', done: '✓', denied: '⊘', failed: '✕', interrupted: '■', waiting: '⏸' };
const words: Record<Exclude<StepState, 'done' | 'waiting'>, string> = { running: '進行中', denied: '被拒絕', failed: '失敗', interrupted: '被中斷' };
const waitingWords: Record<StepWaitingFor, string> = { approval: '等你核准', decision: '等你決定', takeover: '等人接手瀏覽器' };
/** What is counted next to the number of steps, and keeps the list open. */
const special = { failed: '失敗', denied: '被拒絕', interrupted: '被中斷', waiting: '等待中' } as const;
type Special = keyof typeof special;

/** How many of the steps failed, were refused, were interrupted or wait, in words; empty when none. */
export function specialSteps(steps: readonly LiveStep[], task: TaskStatus): string {
  const states = steps.map(step => shownStepState(step.state, task));
  return (Object.keys(special) as Special[]).flatMap(state => {
    const count = states.filter(item => item === state).length;
    return count > 0 ? [`${String(count)} 個${special[state]}`] : [];
  }).join('、');
}
export function stepsSummary(steps: readonly LiveStep[], task: TaskStatus): string {
  return [`${String(steps.length)} 個步驟`, specialSteps(steps, task)].filter(Boolean).join('，');
}

function StepRow({ step, task, onSeeCard }: { step: LiveStep; task: TaskStatus; onSeeCard: (() => void) | undefined }) {
  const state = shownStepState(step.state, task);
  const word = state === 'waiting' ? (step.waiting_for ? waitingWords[step.waiting_for] : '等待中')
    : state === null || state === 'done' ? '' : words[state];
  // The last thing known of a step that was still going on is when it began or began to wait.
  const at = step.state === 'running' ? step.at : step.state_at ?? step.at;
  return (
    <li className={'tool-step ' + (state ?? 'unknown')}>
      <details>
        <summary>
          <span className="tool-step-mark" aria-hidden="true">{state ? marks[state] : '·'}</span>
          <span className="tool-step-label">{step.label}</span>
          {word && <span className="tool-step-word">{word}</span>}
          {state === 'done' && <span className="sr-only">結束</span>}
        </summary>
        {(state === 'denied' || state === 'failed' || state === 'interrupted') && (
          <p>{step.reason ? `原因：${stepReasonLabels[step.reason]}` : '沒有說明原因。'}{state === 'interrupted' && '已做完的動作不會復原。'}</p>
        )}
        <p>{step.state === 'running' ? '開始時間：' : '時間：'}<time dateTime={at}>{when(at)}</time></p>
      </details>
      {onSeeCard && <button type="button" className="tool-step-card" onClick={onSeeCard}>看核准卡</button>}
    </li>
  );
}

/** `seeCard`: gives what 「看核准卡」 does for an approval card that is on the screen and still waits; otherwise nothing. */
export function StepRows({ steps, task, seeCard }: {
  steps: readonly LiveStep[]; task: TaskStatus; seeCard?: (approvalId: string) => (() => void) | undefined;
}) {
  return (
    <ol className="tool-steps" aria-label="步驟">
      {steps.map(step => {
        const card = shownStepState(step.state, task) === 'waiting' && step.waiting_for === 'approval' ? step.approval_id : undefined;
        return <StepRow key={step.seq} step={step} task={task} onSeeCard={card === undefined ? undefined : seeCard?.(card)} />;
      })}
    </ol>
  );
}

/** The steps could not be read. The button stays while they are read again, so the focus does too. */
export function StepsNotRead({ reading, onRetry }: { reading: boolean; onRetry: () => void }) {
  return (
    <p className="muted tool-steps-problem" role="status">
      {reading ? '正在讀取步驟…' : '步驟暫時讀不到。'}
      <button type="button" aria-disabled={reading} onClick={() => { if (!reading) onRetry(); }}>重試</button>
    </p>
  );
}
