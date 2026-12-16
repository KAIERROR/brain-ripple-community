import { afterEach, expect, test, vi } from 'vitest';
import { dmPeerLeftMessage } from '@brain-ripple/contracts/chat';

import { ApiFailure } from './api.ts';
import { ownActions, peerLeftFailure } from './conversation.tsx';
import { httpDmChanges } from './dm-changes.ts';

afterEach(() => { vi.unstubAllGlobals(); });

const answer = (status: number, code?: string) => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(
    JSON.stringify(code ? { error: { code, message: 'x', retryable: false } } : {}), { status }))));
};
const failure = async (call: () => Promise<unknown>) => {
  try {
    await call();
  } catch (problem) {
    if (problem instanceof ApiFailure) return problem;
    throw problem;
  }
  throw new Error('expected a failure');
};

test('send and upload refused because the other person left say so and carry the code', async () => {
  answer(409, 'DM_PEER_LEFT');
  const sent = await failure(() => httpDmChanges.send('dm_1', '在嗎', []));
  expect(sent).toMatchObject({ status: 409, code: 'DM_PEER_LEFT', message: dmPeerLeftMessage });
  expect(peerLeftFailure(sent)).toBe(true);
  const uploaded = await failure(() => httpDmChanges.upload('dm_1', new File(['FAKE'], 'a.txt', { type: 'text/plain' })));
  expect(uploaded).toMatchObject({ status: 409, code: 'DM_PEER_LEFT', message: dmPeerLeftMessage });
});

test('editing\'s and deleting\'s 409 still read 「已刪除」', async () => {
  answer(409, 'CONFLICT');
  const edited = await failure(() => httpDmChanges.edit('dmm_1', '新的'));
  expect(edited.message).toBe('這則訊息已刪除，不能再編輯。');
  expect(peerLeftFailure(edited)).toBe(false);
  const removed = await failure(() => httpDmChanges.remove('dmm_1'));
  expect(removed.message).toBe('這則訊息已刪除，不能再編輯。');
});

test('only DM_PEER_LEFT turns the DM read-only, not any 409', () => {
  expect(peerLeftFailure(new ApiFailure(409, undefined, 'DM_PEER_LEFT'))).toBe(true);
  expect(peerLeftFailure(new ApiFailure(409, undefined, 'CONFLICT'))).toBe(false);
  expect(peerLeftFailure(new ApiFailure(409))).toBe(false);
  expect(peerLeftFailure(new ApiFailure(403, undefined, 'DM_PEER_LEFT'))).toBe(false);
});

test('after the other person left: no edit link on one\'s own DM message, the delete link stays', () => {
  const mine = { kind: 'dm' as const, mine: true, changes: true, deleted: false };
  expect(ownActions({ ...mine, left: false })).toEqual({ edit: true, remove: true });
  expect(ownActions({ ...mine, left: true })).toEqual({ edit: false, remove: true });
  expect(ownActions({ ...mine, mine: false, left: false })).toEqual({ edit: false, remove: false });
  // Without the edit/delete API (older server) neither shows; channels keep their own edit rule.
  expect(ownActions({ ...mine, changes: false, left: false })).toEqual({ edit: false, remove: false });
  expect(ownActions({ kind: 'channel', mine: true, changes: false, left: false, deleted: false })).toEqual({ edit: true, remove: false });
});
