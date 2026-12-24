import type * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';

import type * as Api from './api.ts';

const asked = vi.hoisted(() => vi.fn(() => Promise.resolve({ needed: true })));
vi.mock('./api.ts', async original => ({ ...await original<typeof Api>(), request: asked }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: vi.fn() }));

// The effect of one card that stays on screen, run as React runs it: at first, then when a dependency changed.
let last: readonly unknown[] | undefined;
vi.mock('react', async original => ({
  ...await original<typeof React>(),
  useEffect: (effect: () => unknown, deps?: readonly unknown[]) => {
    if (!last || !deps || deps.some((dep, index) => !Object.is(dep, last?.[index]))) effect();
    last = deps;
  },
}));

const { useProofNeededCheck } = await import('./human-press.ts');

function Card({ waiting }: { waiting: boolean | string }) {
  useProofNeededCheck(waiting);
  return null;
}
/** Renders the card again and says how often the server has been asked so far. */
const askedAfter = (waiting: boolean | string) => {
  renderToStaticMarkup(<Card waiting={waiting} />);
  return asked.mock.calls.length;
};

test('卡片變成在等人時再問一次要不要證明；清單裡在等的那幾筆變了也再問', () => {
  expect(askedAfter(false)).toBe(0);
  expect(askedAfter(true)).toBe(1);
  expect(askedAfter(true)).toBe(1);
  expect(askedAfter(false)).toBe(1);
  expect(askedAfter(true)).toBe(2);
  expect(askedAfter('')).toBe(2);
  expect(askedAfter('tch_1')).toBe(3);
  expect(askedAfter('tch_1')).toBe(3);
  expect(askedAfter('tch_1,tch_2')).toBe(4);
});
