import { useState } from 'react';
import { taskTimelineHiddenLabel, taskTimelineMemberLabel } from '@brain-ripple/contracts/a2a';
import type { TaskStatus, TaskTimeline, TaskTimelineParty } from '@brain-ripple/contracts/a2a';

import { ApiFailure } from './api.ts';
import { useLoad } from './hooks/use-resource.ts';
import { withRemovalWords } from './removal-words.ts';

const timeFormat = new Intl.DateTimeFormat('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

export interface TimelineApi { taskTimeline(taskId: string): Promise<TaskTimeline> }

export interface TimelineNames {
  /** The reader or an Agent they can see (never called for hidden ones or other people). */
  party: (party: Extract<TaskTimelineParty, { kind: 'user' | 'agent' }>) => string;
  status: (status: TaskStatus) => string;
}

/** The list itself (rendered on its own in tests). */
export function TimelineList({ timeline, names }: { timeline: TaskTimeline; names: TimelineNames }) {
  const label = (party: TaskTimelineParty) => party.kind === 'hidden' ? '一位你看不到的 Agent'
    : party.kind === 'member' ? taskTimelineMemberLabel : names.party(party);
  return (
    <ol className="task-timeline">
      {timeline.items.map((item, index) => (
        <li key={item.task_id ?? 'hidden-' + String(index)} className={'hop-' + String(item.hop)}
          aria-current={item.current ? 'true' : undefined}>
          <span className="who">
            {item.to.kind === 'hidden'
              ? <>{label(item.from)} {taskTimelineHiddenLabel}</>
              : <>{label(item.from)} → {label(item.to)}</>}
            {item.current && <span className="muted">（這項工作）</span>}
          </span>
          <span className="when">
            <time dateTime={item.created_at}>{timeFormat.format(new Date(item.created_at))}</time>
            {' · '}{names.status(item.status)}
          </span>
          {item.summary && <span className="sentence">「{withRemovalWords(item.summary)}」</span>}
        </li>
      ))}
    </ol>
  );
}

/**
 * The collapsed 「派工經過」. `version` changes when a task of the request changes; an open panel then reads again.
 */
export function TaskTimelinePanel({ api, taskId, version, names }: {
  api: TimelineApi; taskId: string; version: string; names: TimelineNames;
}) {
  const [open, setOpen] = useState(false);
  const [timeline, setTimeline] = useState<TaskTimeline>();
  const [error, setError] = useState('');
  // Read only while open; again when a task of the request changes (version).
  useLoad(open ? taskId + ':' + version : null, () => api.taskTimeline(taskId),
    value => { setTimeline(value); setError(''); },
    problem => { setError(problem instanceof ApiFailure ? problem.message : '目前無法讀取派工經過，請稍後再試。'); });
  return (
    <details className="task-timeline-panel" onToggle={event => { setOpen(event.currentTarget.open); }}>
      <summary>派工經過</summary>
      {error && <p className="error" role="alert">{error}</p>}
      {!timeline && !error && open && <p className="muted" role="status">載入中…</p>}
      {timeline && <TimelineList timeline={timeline} names={names} />}
    </details>
  );
}
