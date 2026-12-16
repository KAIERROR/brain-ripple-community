import { messageRecord } from '@brain-ripple/contracts/chat';
import { expect, test } from 'vitest';

import { summaryActor } from './conversation.tsx';

test('a direct @Agent reads 「直接交辦」; the 幕僚 and older summaries keep 「的幕僚」', () => {
  expect('Alice' + summaryActor({ origin: 'direct' })).toBe('Alice 直接交辦');
  expect('Alice' + summaryActor({ origin: 'staff' })).toBe('Alice 的幕僚');
  expect('Alice' + summaryActor({})).toBe('Alice 的幕僚');
});

test('origin is optional in the message contract, so older servers still parse', () => {
  const base = {
    id: 'msg_1', channel_id: 'chn_1', topic: 't', body: 'b', author_id: 'usr_alice', mentions: [],
    created_at: '2026-12-06T00:00:00.000Z', edited_at: null, kind: 'agent_summary',
  };
  expect(messageRecord.parse(base).origin).toBeUndefined();
  expect(messageRecord.parse({ ...base, origin: 'direct' }).origin).toBe('direct');
  expect(() => messageRecord.parse({ ...base, origin: 'other' })).toThrow();
});
