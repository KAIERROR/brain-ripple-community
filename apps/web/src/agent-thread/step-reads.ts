// Reads the steps of the turns of an Agent DM from the server. Realtime is best effort: what was missed while the page was
// closed or offline is only on the server, and the state of a step can change after the step itself was read. So a turn is
// always read from its first event, page by page, one turn after another.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { finalTaskStatuses } from '@brain-ripple/contracts/a2a';
import type { AgentTask, TaskStatus } from '@brain-ripple/contracts/a2a';

import type { DmApi } from './dm-api.ts';
import { applyCatchUp, emptyLive } from './thread-model.ts';
import type { Live } from './thread-model.ts';

type LiveMap = ReadonlyMap<string, Live>;
export interface TurnRead {
  state: 'reading' | 'ready' | 'failed';
  /** The person opened the steps of this turn: it says so when there are none. */
  opened: boolean;
  /** The reading before this one failed. */
  again: boolean;
}

const hasEnded = (task: AgentTask) => finalTaskStatuses.includes(task.status);
function holds(live: Live = emptyLive) { return live.steps.length > 0 || live.pieces.length > 0; }

/** `turns`: the tasks of the conversation, newest first. `current`: the newest one. */
export function useTurnReads({ dm, turns, current, tasks, live, setLive, resync }: {
  dm: DmApi; turns: readonly string[]; current: string | undefined; tasks: ReadonlyMap<string, AgentTask>;
  live: LiveMap; setLive: Dispatch<SetStateAction<LiveMap>>; resync: number;
}) {
  const [reads, setReads] = useState<ReadonlyMap<string, TurnRead>>(new Map());
  const firstSync = useRef(resync);
  /** Where each turn stood when it was last asked for. */
  const asked = useRef(new Map<string, { status: TaskStatus; resync: number }>());
  const queue = useRef<string[]>([]);
  /** The reading that goes on, if any. Another value: that one stops. */
  const working = useRef<symbol>(undefined);
  const now = useRef({ tasks, live, current });
  useEffect(() => { now.current = { tasks, live, current }; });

  const note = useCallback((id: string, state: TurnRead['state'], opened = false) => {
    setReads(found => {
      const before = found.get(id);
      return new Map(found).set(id, {
        state, opened: opened || before?.opened === true, again: state === 'reading' && (before?.state === 'failed' || before?.again === true),
      });
    });
  }, []);

  const work = useCallback(async () => {
    if (working.current) return;
    const mine = Symbol('reading');
    working.current = mine;
    const goesOn = () => working.current === mine;
    const readOne = async (id: string, stepsOnly: boolean) => {
      for (let after = 0; ;) {
        const page = await dm.events(id, after);
        if (!goesOn()) return;
        setLive(state => applyCatchUp(state, id, page.items, stepsOnly));
        const last = page.items.at(-1)?.seq ?? after;
        if (!page.has_more || last <= after || now.current.tasks.get(id)?.output_removed) return;
        after = last;
      }
    };
    for (let id = queue.current.shift(); id !== undefined; id = queue.current.shift()) {
      const task = now.current.tasks.get(id);
      if (!task || task.output_removed) continue;
      // What an earlier turn wrote before it was stopped does not come back: only its steps do.
      const stepsOnly = id !== now.current.current && hasEnded(task) && !now.current.live.get(id)?.pieces.length;
      note(id, 'reading');
      let state: TurnRead['state'] = 'ready';
      try { await readOne(id, stepsOnly); } catch { state = 'failed'; }
      if (!goesOn()) return;
      note(id, state);
    }
    working.current = undefined;
  }, [dm, note, setLive]);

  // Leaving the conversation stops the reading.
  useEffect(() => {
    const marks = asked.current;
    return () => { working.current = undefined; queue.current = []; marks.clear(); };
  }, [dm]);

  useEffect(() => {
    const due = turns.filter(id => {
      const task = tasks.get(id);
      if (!task || task.output_removed) return false;
      const before = asked.current.get(id);
      if (before) return before.status !== task.status || before.resync !== resync;
      return id === current || !hasEnded(task) || (resync !== firstSync.current && holds(now.current.live.get(id)));
    });
    for (const id of due) {
      const task = tasks.get(id);
      if (task) asked.current.set(id, { status: task.status, resync });
    }
    const waiting = new Set([...due, ...queue.current]);
    queue.current = turns.filter(id => waiting.has(id));
    if (queue.current.length > 0) void work();
  }, [current, resync, tasks, turns, work]);

  /** The person opened the steps of a turn, or asked to read them again: it is the next one. */
  const read = useCallback((id: string) => {
    const task = now.current.tasks.get(id);
    if (!task) return;
    note(id, 'reading', true);
    if (queue.current.includes(id)) return; // it is read soon anyway
    asked.current.set(id, { status: task.status, resync });
    queue.current.unshift(id);
    void work();
  }, [note, resync, work]);

  return { reads, read };
}
