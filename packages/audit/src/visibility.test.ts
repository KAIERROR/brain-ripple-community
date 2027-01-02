// Copyright (c) 2026 貝爾科技有限公司
import { describe, expect, it } from 'vitest';
import { auditActions } from './schema.ts';
import { auditOutcome, auditParts, auditShownRule, auditVisibility, shownAuditActions } from './visibility.ts';

const direct = ['dm.created', 'dm_message.created', 'dm_message.edited', 'dm_message.deleted', 'dm_file.uploaded',
  'dm_file.deleted', 'dm_file.downloaded'];
const fixed = ['agent_id', 'conversation_id', 'channel_id', 'reason', 'refused', 'refusal', 'end_reason'];
/** Every key that a rule names, and keys that none may name. */
const heldBack = ['tool', 'server_key', 'title', 'name', 'email', 'note', 'site_origin', 'amount_minor', 'currency', 'message_ids',
  'prev_hash'];
const everyKey = [...new Set([
  ...shownAuditActions.flatMap((action): readonly string[] => auditShownRule(action)?.keys ?? []), ...heldBack,
])];

/** Metadata with every key. Most values say which key they came from. */
function full(action: string) {
  const values = Object.fromEntries(everyKey.map((key): [string, unknown] => [key, 'value_of_' + key]));
  return { ...values, agent_id: 'agt_fake', conversation_id: 'chn_fake', channel_id: 'chn_fake', source_kind: 'channel',
    kind: action === 'access.denied' ? 'channel_file' : 'value_of_kind' };
}

describe('what the workspace admin gets of an audit record', () => {
  it('places every action, and none that does not exist', () => {
    expect(Object.keys(auditVisibility).sort()).toEqual([...auditActions].sort());
    for (const action of auditActions) expect(['always', 'readable', 'later', 'never']).toContain(auditVisibility[action].show);
  });

  it('gives nothing of a direct message, of an action held back, or of a name it does not know', () => {
    for (const action of direct) expect(auditVisibility).toHaveProperty([action, 'show'], 'never');
    const shown: readonly string[] = shownAuditActions;
    for (const action of [...auditActions.filter((name) => !shown.includes(name)), 'fixture.not_known', 'toString', '__proto__']) {
      expect(auditShownRule(action), action).toBeUndefined();
      expect(auditParts(action, full(action)), action).toBeUndefined();
    }
    expect(auditParts('access.denied', { kind: 'dm_file', conversation_id: 'dmc_fake' })).toBeUndefined();
    expect(auditParts('access.denied', {})).toBeUndefined();
    expect(auditParts('promotion.requested', { source_kind: 'dm', target_kind: 'work_item' })).toBeUndefined();
  });

  it('gives only the keys named for the action', () => {
    for (const action of shownAuditActions) {
      const allowed: readonly string[] = auditShownRule(action)?.keys ?? [];
      expect(allowed.filter((key) => heldBack.includes(key)), action).toEqual([]);
      const parts = auditParts(action, full(action));
      expect(parts?.details.map(([key]) => key), action).toEqual(allowed.filter((key) => !fixed.includes(key)));
      expect(parts?.agentId, action).toBe(allowed.includes('agent_id') ? 'agt_fake' : null);
      expect(parts?.conversationId, action)
        .toBe(allowed.includes('conversation_id') || allowed.includes('channel_id') ? 'chn_fake' : null);
      expect(JSON.stringify(parts), action).not.toMatch(new RegExp('value_of_(?:' + heldBack.join('|') + ')"', 'u'));
    }
  });

  it('names the person of a prepared change only once the change was made', () => {
    const metadata = { change_kind: 'tier', agent_id: 'agt_fake', member_id: 'usr_fake' };
    const drafts = auditActions.filter((action) => action.startsWith('change_draft.'));
    expect(drafts).toHaveLength(6);
    expect(drafts.filter((action) => JSON.stringify(auditParts(action, metadata)).includes('usr_fake'))).toEqual(['change_draft.applied']);
  });

  it('gives a conversation only when it is a channel', () => {
    for (const action of shownAuditActions) {
      for (const id of ['dmc_fake', 'tsk_fake', 'chn_', 'CHN_fake', 'chn_fake ', '', 7, null]) {
        const parts = auditParts(action, { ...full(action), conversation_id: id, channel_id: id });
        expect(parts?.conversationId, action + ' ' + String(id)).toBeNull();
        expect(JSON.stringify(parts), action).not.toMatch(/dmc_fake|tsk_fake/u);
      }
    }
  });

  it('gives a reason that is a code, and a limited source as a missing permission', () => {
    const reason = (value: unknown) => auditParts('a2a.dispatched', { decision: 'refused', reason: value })?.reason;
    expect(reason('daily_limit')).toBe('daily_limit');
    expect(reason('limited_source')).toBe('permission');
    for (const value of ['A sentence of text.', '', null, undefined, 3]) expect(reason(value)).toBeNull();
    expect(auditParts('dispatch.task_refused', { refusal: 'limited_source' })?.reason).toBe('permission');
  });

  it('drops a value that is not a plain one', () => {
    const details = (fields: unknown) => auditParts('agent.updated', { fields })?.details;
    expect(details(['name', 'model'])).toEqual([['fields', ['name', 'model']]]);
    for (const value of [{ name: 'FAKE' }, [{ name: 'FAKE' }], undefined]) expect(details(value)).toEqual([]);
  });

  it('says blocked only for a record that itself says so', () => {
    const cases: [string, Record<string, unknown>, string][] = [
      ['auth.login_failed', {}, 'blocked'], ['access.denied', { kind: 'channel_file' }, 'blocked'], ['payment.voided', {}, 'blocked'],
      ['a2a.dispatched', { decision: 'refused' }, 'blocked'], ['a2a.dispatched', { decision: 'allowed' }, 'other'],
      ['dispatch.reviewed', { refused: 'not_reviewer' }, 'blocked'], ['dispatch.reviewed', { accepted: false }, 'other'],
      ['approval.decided', { to: 'rejected' }, 'blocked'], ['approval.decided', { to: 'approved' }, 'other'],
      ['change_draft.refused', { reason: 'limit' }, 'blocked'], ['change_draft.void', {}, 'other'],
      ['auth.login', {}, 'other'], ['schedule.fired', { status: 'refused' }, 'other'],
    ];
    for (const [action, metadata, outcome] of cases) expect(auditOutcome(action, metadata), action).toBe(outcome);
  });

  it('counts a refused web search as blocked, and gives only its service and a reason code', () => {
    const metadata = { service: 'web_search', engine: 'claude', refused: 'email', query: 'fake search words' };
    expect(auditOutcome('task.external_service_refused', metadata)).toBe('blocked');
    expect(auditParts('task.external_service_refused', metadata))
      .toEqual({ agentId: null, conversationId: null, reason: 'email', details: [['service', 'web_search']] });
  });
});
