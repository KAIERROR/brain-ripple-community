import type * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';

import type * as Api from '../api.ts';

const asked = vi.hoisted(() => vi.fn(() => Promise.resolve({ needed: true })));
vi.mock('../api.ts', async original => ({ ...await original<typeof Api>(), request: asked }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: vi.fn() }));

// A server render runs no effects: they are kept here and run after it, as React does once the card is on screen.
const effects = vi.hoisted((): (() => unknown)[] => []);
vi.mock('react', async original => ({
  ...await original<typeof React>(),
  useEffect: (effect: () => unknown) => { effects.push(effect); },
}));

const { InlineDecision } = await import('./inline-decision.tsx');

type Status = Parameters<typeof InlineDecision>[0]['status'];

/** Puts the card on screen and says how often the server has been asked so far. */
const askedAfter = (status: Status, canDecide: boolean) => {
  renderToStaticMarkup(<InlineDecision kind="approval" card={{ id: 'apr_1', created_at: '2026-12-16T01:02:03.456Z' }}
    title="對外寄出郵件" caption="寄給客戶" status={status} canDecide={canDecide}
    choices={[{ value: 'approve', label: '核准這一次', description: '只核准這一次' }]} onDecide={() => Promise.resolve()} />);
  for (const effect of effects.splice(0)) effect();
  return asked.mock.calls.length;
};

test('a card in a conversation asks whether to sign once it waits for this person, not otherwise', () => {
  expect(askedAfter('pending', false)).toBe(0);
  expect(askedAfter('approved', true)).toBe(0);
  expect(askedAfter('pending', true)).toBe(1);
});
