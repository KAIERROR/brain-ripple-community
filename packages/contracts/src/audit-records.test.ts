import { describe, expect, test } from 'vitest';

import { auditRecordPage, auditRecordQuery } from './audit-records.ts';

const record = {
  id: 'aud_fake', recorded_at: '2026-12-05T01:02:03.123Z', action: 'channel.member_added', actor_id: 'usr_fake',
  object: { kind: 'channel', id: 'chn_fake' }, agent_id: null, conversation_id: 'chn_fake', result: 'other', reason: null,
  details: { member_id: 'usr_other' },
};
const page = (item: object) => ({ items: [item], people: [], agents: [], next_cursor: null, scan_stopped: false });

describe('audit record contract', () => {
  test('query: the limit, the order of the times, and no parameter it does not know', () => {
    expect(auditRecordQuery.parse({})).toEqual({ limit: 50 });
    expect(auditRecordQuery.parse({ limit: '100' }).limit).toBe(100);
    for (const limit of ['0', '101', '1.5', 'x']) expect(auditRecordQuery.safeParse({ limit }).success, limit).toBe(false);
    const [early, late] = ['2026-12-04T00:00:00Z', '2026-12-05T00:00:00+08:00'];
    expect(auditRecordQuery.safeParse({ from: early, to: late }).success).toBe(true);
    expect(auditRecordQuery.safeParse({ from: late, to: early }).success).toBe(false);
    expect(auditRecordQuery.safeParse({ from: early, to: early }).success).toBe(false);
    for (const extra of ['tool', 'tenant_id', 'seq']) {
      expect(auditRecordQuery.safeParse({ [extra]: 'x' }).success, extra).toBe(false);
    }
  });

  test('query: only blocked can be asked for as a result', () => {
    expect(auditRecordQuery.parse({ result: 'blocked' }).result).toBe('blocked');
    for (const result of ['other', 'all', '', 'BLOCKED', ['blocked']]) {
      expect(auditRecordQuery.safeParse({ result }).success, String(result)).toBe(false);
    }
  });

  test('query: actions come as a list of names, at most 50', () => {
    expect(auditRecordQuery.parse({ action: ['auth.login'] }).action).toEqual(['auth.login']);
    for (const action of ['auth.login', ['auth'], ['auth.login; x'], Array.from({ length: 51 }, () => 'auth.login')]) {
      expect(auditRecordQuery.safeParse({ action }).success).toBe(false);
    }
  });

  test('page: a conversation is a channel, and details hold only the named keys', () => {
    expect(auditRecordPage.parse(page(record)).items).toEqual([record]);
    for (const wrong of [{ conversation_id: 'dmc_fake' }, { details: { tool: 'x' } }, { details: { title: 'x' } }, { result: 'refused' }]) {
      expect(auditRecordPage.safeParse(page({ ...record, ...wrong })).success, JSON.stringify(wrong)).toBe(false);
    }
  });
});
