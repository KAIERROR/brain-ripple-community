import { expect, test, vi } from 'vitest';

import type { Approval } from './agents-api.ts';
import { readToolMac } from './use-agents.ts';

const card = (over: Partial<Approval> = {}) => ({ id: 'apr_1', action: 'mcp.notes.search', status: 'pending', ...over }) as Approval;
/** The cards on screen, changed the way React does it. */
function screen(...cards: Approval[]) {
  const on = { cards, change: (next: (current: Approval[]) => Approval[]) => { on.cards = next(on.cards); } };
  return on;
}

test('a live MCP card gets the Mac that opened it from the list, and nothing else from there', async () => {
  const on = screen(card({ id: 'apr_2', action: 'send' }), card());
  await readToolMac(card(), () => Promise.resolve([card({ detail: 'other words', allow_tool_bridge_id: 'brg_1' }), card({ id: 'apr_2', action: 'send' })]), on.change);
  expect(on.cards).toEqual([card({ id: 'apr_2', action: 'send' }), card({ allow_tool_bridge_id: 'brg_1' })]);
});

test('a card answered while the list was read does not come back', async () => {
  const on = screen(card());
  await readToolMac(card(), () => { on.cards = []; return Promise.resolve([card({ allow_tool_bridge_id: 'brg_1' })]); }, on.change);
  expect(on.cards).toEqual([]);
});

test('a read that fails leaves the card as it was', async () => {
  const on = screen(card());
  await expect(readToolMac(card(), () => Promise.reject(new Error('offline')), on.change)).resolves.toBeUndefined();
  expect(on.cards).toEqual([card()]);
});

test('a card of another kind does not read the list', async () => {
  const read = vi.fn(() => Promise.resolve([]));
  await readToolMac(card({ action: 'send' }), read, vi.fn());
  expect(read).not.toHaveBeenCalled();
});
