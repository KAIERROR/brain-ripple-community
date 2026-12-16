// One line of progress on a task card that opens into its steps (執行步驟摺疊).
// Structure rewritten from CopilotKit/OpenBot app/src/components/needs-you/board-row.tsx
// (commit 9f7af11c75467aad3889711806622cd57e676260, MIT License, Copyright (c) 2026 CopilotKit): a row keeps one
// line of where it stands and what opens under it (`more`) opens in place beneath the row. Rewritten for plain
// React (no react-query, no motion): a real button with aria-expanded opens the list; the steps come from
// task_events (GET /api/tasks/:id/events) and only for the original asker.
import { useContext, useEffect, useId, useState } from 'react';
import type { AgentTask } from '@brain-ripple/contracts/a2a';

import { notOpenYet, S5aContext } from '../s5a-api.ts';
import type { TaskStreamEvent } from '../s5a-api.ts';
import { canSeeSteps, progressLine } from './card-rules.ts';

type Steps = { state: 'loading' } | { state: 'ready'; steps: Extract<TaskStreamEvent, { type: 'step' }>[] } | { state: 'closed' | 'failed' };

export function TaskProgress({ task }: { task: AgentTask }) {
  const s5a = useContext(S5aContext);
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [steps, setSteps] = useState<Steps>({ state: 'loading' });
  const visible = s5a ? canSeeSteps(task, s5a.me) : false;
  const api = s5a?.api;

  // Reload while open whenever the task moves on (its progress line or status changes).
  useEffect(() => {
    if (!open || !api || !visible) return;
    let active = true;
    api.taskSteps(task.id).then(items => {
      if (active) setSteps({ state: 'ready', steps: items.flatMap(item => item.type === 'step' ? [item] : []) });
    }, (problem: unknown) => {
      if (active) setSteps({ state: notOpenYet(problem) ? 'closed' : 'failed' });
    });
    return () => { active = false; };
  }, [api, open, visible, task.id, task.progress, task.status]);

  return (
    <div className="task-progress">
      <p><span className="muted">目前進度：</span>{progressLine(task)}</p>
      {visible && (
        <button type="button" className="link" aria-expanded={open} aria-controls={listId}
          onClick={() => { setOpen(!open); }}>{open ? '收起步驟' : '展開步驟'}</button>
      )}
      {visible && open && (
        <div id={listId}>
          {steps.state === 'loading' && <p className="muted" role="status">正在讀取步驟…</p>}
          {steps.state === 'closed' && <p className="muted">步驟紀錄還沒開放。</p>}
          {steps.state === 'failed' && <p className="muted">目前讀不到步驟，請稍後再試。</p>}
          {steps.state === 'ready' && (steps.steps.length === 0
            ? <p className="muted">還沒有步驟。</p>
            : <ol className="steps" aria-label="步驟">{steps.steps.map(step => <li key={step.seq}>{step.label}</li>)}</ol>)}
        </div>
      )}
    </div>
  );
}
