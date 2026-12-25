// Fake audit records for the VITE_CHAT_MOCK preview, behind the same interface as the HTTP client (audit/audit-api.ts).
import { auditRecordQuery } from '@brain-ripple/contracts/audit-records';

import { parseAuditPage } from './audit/audit-api.ts';
import type { AuditPageOfRecords, AuditRecord, AuditRecordsApi } from './audit/audit-api.ts';
import { mockStaffName } from './mock-agents.ts';

const bob = 'usr_mock_bob';
const carol = 'usr_mock_carol';
const dana = 'usr_mock_dana';
const tester = 'agt_mock_team_qa';
const staff = 'agt_mock_staff';
const site = 'chn_mock_unit_site';
const elsewhere = 'chn_mock_elsewhere';
const count = 130;
const minutesApart = 47;

export function createMockAudit(me: { id: string; name: string }): AuditRecordsApi {
  const base: Omit<AuditRecord, 'id' | 'recorded_at'> = {
    action: 'auth.login', actor_id: me.id, object: null, agent_id: null, conversation_id: null, result: 'other', reason: null, details: {},
  };
  const samples: Partial<AuditRecord>[] = [
    { action: 'computer_use.step_allowed', object: { kind: 'task', id: 'tsk_mock_trial' }, details: { act: 'type', via: 'grant' } },
    { action: 'a2a.dispatched', object: { kind: 'task', id: 'tsk_mock_quote' }, agent_id: tester, conversation_id: site,
      details: { decision: 'allowed' } },
    { action: 'access.denied', actor_id: bob, object: { kind: 'channel_file', id: 'att_mock_7' }, conversation_id: site, result: 'blocked',
      details: { kind: 'channel_file' } },
    { action: 'message.created', actor_id: bob, object: { kind: 'message', id: 'msg_mock_12' }, conversation_id: site, details: { mention_count: 0 } },
    { action: 'member.tier_changed', object: { kind: 'user', id: carol }, details: { before: 'outer', after: 'inner' } },
    { action: 'auth.login_failed', actor_id: null, result: 'blocked', details: { stage: 'callback' } },
    { action: 'mcp.call_voided', object: { kind: 'approval', id: 'apr_mock_31' }, result: 'blocked', details: { task_id: 'tsk_mock_trial' } },
    // A private channel that the admin is not in, so this screen has no name for it.
    { action: 'channel.member_added', actor_id: bob, object: { kind: 'channel', id: elsewhere }, conversation_id: elsewhere,
      details: { member_id: carol } },
    { action: 'schedule.fired', actor_id: null, object: { kind: 'schedule', id: 'sch_mock_company' }, details: { trigger: 'cron', status: 'queued' } },
    { action: 'agent.updated', actor_id: dana, object: { kind: 'agent', id: tester }, details: { fields: ['title'] } },
    { action: 'computer_use.step_voided', object: { kind: 'approval', id: 'apr_mock_32' }, result: 'blocked', details: { task_id: 'tsk_mock_trial' } },
    { action: 'mcp.call_allowed', object: { kind: 'task', id: 'tsk_mock_quote' } },
    { action: 'change_draft.refused', object: { kind: 'task', id: 'tsk_mock_draft' }, agent_id: staff, result: 'blocked', reason: 'one_per_run',
      details: { change_kind: 'channel' } },
  ];
  const people: AuditPageOfRecords['people'] = [
    { id: me.id, name: me.name, state: 'member' }, { id: bob, name: 'Bob', state: 'member' },
    { id: carol, name: 'Carol', state: 'member' }, { id: dana, name: 'Dana', state: 'left' },
  ];
  const agents = [{ id: tester, name: '測試助理' }, { id: staff, name: mockStaffName }];
  const newest = Date.now();
  const records = Array.from({ length: count }, (_, at): AuditRecord => ({
    ...base, ...samples[at % samples.length],
    id: 'aud_mock_' + String(at).padStart(4, '0'), recorded_at: new Date(newest - at * minutesApart * 60_000).toISOString(),
  }));
  return {
    list(search) {
      const { action, actor_id: actor, result, from, to, cursor, limit } = auditRecordQuery.parse(search);
      const found = records.filter(record => (!action || action.includes(record.action)) && (!actor || record.actor_id === actor)
        && (!result || record.result === result)
        && (!from || record.recorded_at >= from) && (!to || record.recorded_at < to) && (!cursor || record.id > cursor));
      const items = found.slice(0, limit);
      // As from the server: only the names of those whose ids are on this page.
      const named = new Set(items.flatMap(item => [item.actor_id, item.object?.id, item.agent_id, ...Object.values(item.details).flat()]));
      return Promise.resolve(parseAuditPage({
        items,
        people: people.filter(person => named.has(person.id)),
        agents: agents.filter(agent => named.has(agent.id)),
        next_cursor: found.length > limit ? items.at(-1)?.id ?? null : null,
        scan_stopped: false,
      }));
    },
  };
}
