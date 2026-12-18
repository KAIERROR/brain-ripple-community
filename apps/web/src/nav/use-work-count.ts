import { useEffect, useState } from 'react';

import type { GraphApi } from '../graph-api.ts';
import type { Section } from './nav-model.ts';

/** How many unfinished work items are mine; undefined when it could not be read. */
export async function readWorkCount(graph: GraphApi): Promise<number | undefined> {
  try { return (await graph({ type: 'work_item', status: 'unfinished', mine: true, limit: 1 })).total; } catch { return undefined; }
}

/** The count on 「工作」. Work items send no live event, so it is read again when the person moves to another category and
 *  when the tab comes back to the front. A failed read keeps the last number. */
export function useWorkCount(graph: GraphApi | undefined, section: Section): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!graph) return;
    let latest = 0;
    const read = () => {
      latest += 1;
      const mine = latest;
      void readWorkCount(graph).then((value) => { if (value !== undefined && mine === latest) setCount(value); });
    };
    read();
    // Coming back to the tab fires both visibilitychange and focus: one read for both (sidebar-api.ts).
    let last = Date.now();
    const reread = () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < 1000) return;
      last = Date.now();
      read();
    };
    window.addEventListener('focus', reread);
    document.addEventListener('visibilitychange', reread);
    return () => {
      latest = -1;
      window.removeEventListener('focus', reread);
      document.removeEventListener('visibilitychange', reread);
    };
  }, [graph, section]);
  return count;
}
