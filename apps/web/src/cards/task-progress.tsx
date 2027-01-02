// The steps of a task, opened from its card (執行步驟摺疊).
// Structure rewritten from CopilotKit/OpenBot app/src/components/needs-you/board-row.tsx
// (commit 9f7af11c75467aad3889711806622cd57e676260, MIT License, Copyright (c) 2026 CopilotKit): a row keeps one
// line of where it stands and what opens under it (`more`) opens in place beneath the row. Rewritten for plain
// React (no react-query, no motion): a real button with aria-expanded opens the list; the steps come from
// task_events (GET /api/tasks/:id/events) and only for the original asker.
import { useContext, useEffect, useId, useRef, useState } from 'react';
import type { AgentTask } from '@brain-ripple/contracts/a2a';

import { notOpenYet, S5aContext } from '../s5a-api.ts';
import type { TaskStepsRead } from '../s5a-api.ts';
import { canSeeSteps } from './card-rules.ts';
import { StepRows, StepsNotRead } from './step-row.tsx';

interface Steps {
  state: 'loading' | 'ready' | 'closed' | 'failed';
  steps?: TaskStepsRead['steps'] | undefined;
  /** After a failure: they are being read again. */
  again?: boolean;
}

/** What was read, as far as it cannot change any more: a step that was going on or waiting is read again, for how it went on. */
function settled({ after, steps }: TaskStepsRead): TaskStepsRead {
  const open = steps.findIndex(step => step.state === 'running' || step.state === 'waiting');
  const first = steps[open];
  return first ? { after: first.seq - 1, steps: steps.slice(0, open) } : { after, steps: [...steps] };
}

export function TaskSteps({ task }: { task: AgentTask }) {
  const s5a = useContext(S5aContext);
  const listId = useId();
  const [open, setOpen] = useState(false);
  // What is read and shown belongs to one task, and no longer to it once its output was removed.
  const work = task.id + (task.output_removed ? ':removed' : '');
  const kept = useRef<TaskStepsRead & { work: string }>(null);
  const [last, setLast] = useState<{ work: string; steps: Steps }>();
  const [attempt, setAttempt] = useState(0);
  const steps: Steps = last?.work === work ? last.steps : { state: 'loading' };
  const visible = s5a ? canSeeSteps(task, s5a.me) : false;
  const api = s5a?.api;

  // Read on while open whenever the task moves on (its progress line or status changes), after the last step that has ended.
  useEffect(() => {
    if (!open || !api || !visible) return;
    let active = true;
    const before: TaskStepsRead & { work: string } = kept.current?.work === work ? kept.current : { work, after: 0, steps: [] };
    const read = { work, ...settled(before) };
    kept.current = read;
    api.taskSteps(task.id, read, () => active).then(() => {
      if (active) setLast({ work, steps: { state: 'ready', steps: [...read.steps] } });
    }, (problem: unknown) => {
      if (!active) return;
      const state = notOpenYet(problem) ? 'closed' : 'failed';
      // The steps that are on the page stay there.
      setLast(found => ({ work, steps: { state, steps: state === 'failed' && found?.work === work ? found.steps.steps : undefined } }));
    });
    return () => { active = false; };
  }, [api, attempt, open, visible, work, task.id, task.progress, task.status]);

  if (!visible) return null;
  return (
    <div className="task-progress">
      <button type="button" className="link" aria-expanded={open} aria-controls={listId}
        onClick={() => { setOpen(!open); }}>{open ? '收起步驟' : '展開步驟'}</button>
      {open && (
        <div id={listId}>
          {steps.state === 'loading' && <p className="muted" role="status">正在讀取步驟…</p>}
          {steps.state === 'closed' && <p className="muted">步驟紀錄還沒開放。</p>}
          {steps.state === 'ready' && steps.steps?.length === 0 && <p className="muted">還沒有步驟。</p>}
          {steps.steps && steps.steps.length > 0 && <StepRows steps={steps.steps} task={task.status} />}
          {steps.state === 'failed' && (
            <StepsNotRead reading={steps.again === true} onRetry={() => { setLast({ work, steps: { ...steps, again: true } }); setAttempt(attempt + 1); }} />
          )}
        </div>
      )}
    </div>
  );
}
