// Two reads of the Agent lists overlap: one asked for earlier that fails after a newer one answered does not undo it.
// FAKE data only; the API is a stub whose first open-task read fails when the test says so.
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';

import { installFakeDom } from './agent-thread/fake-dom.ts';
import type { AgentsApi } from './agents-api.ts';

const page = installFakeDom();
const { createRoot } = await import('react-dom/client');
const { useAgents } = await import('./use-agents.ts');

type Agents = ReturnType<typeof useAgents>;

let close = () => { /* set by open */ };
afterEach(() => { act(() => { close(); }); close = () => { /* closed */ }; });

/** Lets the pending reads and the state they set settle. */
const settled = () => act(async () => { await new Promise(resolve => { setTimeout(resolve, 10); }); });

/** The hook on a stub API: the first read of the open tasks waits for `failFirst`, every later one answers at once. */
async function open() {
  let failFirst: (problem: Error) => void = () => { throw new Error('the first read has not started'); };
  let taskReads = 0;
  const api = {
    me: () => Promise.resolve({ tenant_role: 'member', permissions: undefined, tier: undefined }),
    agents: () => Promise.resolve([]),
    tasks: () => {
      taskReads += 1;
      return taskReads === 1 ? new Promise<never>((_resolve, reject) => { failFirst = reject; }) : Promise.resolve([]);
    },
    approvals: () => Promise.resolve([]),
    staffMessages: () => Promise.resolve({ items: [] }),
    bridges: () => Promise.resolve([]),
  } as unknown as AgentsApi;
  const fail = vi.fn();
  const chat = { subscribe: () => () => undefined, resync: 0, fail } as unknown as Parameters<typeof useAgents>[1];
  const state: { now?: Agents } = {};
  function Probe() {
    state.now = useAgents(api, chat);
    return null;
  }
  const box = page.createElement('div');
  page.body.appendChild(box);
  const root = createRoot(box as unknown as Element);
  close = () => { root.unmount(); page.body.removeChild(box); };
  act(() => { root.render(<Probe />); });
  await settled();
  const now = () => {
    if (!state.now) throw new Error('the hook has not rendered');
    return state.now;
  };
  return { now, fail, failFirst: (problem: Error) => { failFirst(problem); } };
}

test('an older read that fails after a newer read answered keeps the open tasks read and reports nothing', async () => {
  const { now, fail, failFirst } = await open();
  expect(now().openTasksRead).toBe('loading');
  await act(async () => { await now().refresh(); });
  expect(now().openTasksRead).toBe('ok');
  failFirst(new Error('the older read failed late'));
  await settled();
  expect(now().openTasksRead).toBe('ok');
  expect(fail).not.toHaveBeenCalled();
});

test('the only read failing still says the open tasks could not be read, and reports it', async () => {
  const { now, fail, failFirst } = await open();
  failFirst(new Error('the read failed'));
  await settled();
  expect(now().openTasksRead).toBe('failed');
  expect(fail).toHaveBeenCalledTimes(1);
});
