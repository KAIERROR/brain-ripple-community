// Fake audit records for the VITE_CHAT_MOCK preview, behind the same interface as the HTTP client (audit/audit-api.ts).
import { auditRecordQuery } from '@brain-ripple/contracts/audit-records';

import { parseAuditPage } from './audit/audit-api.ts';
import type { AuditRecord, AuditRecordsApi } from './audit/audit-api.ts';

const bob = 'usr_mock_bob';
const carol = 'usr_mock_carol';
const dana = 'usr_mock_dana';
const tester = 'agt_mock_team_qa';
const researcher = 'agt_mock_alice_personal';
const count = 130;
const minutesApart = 47;

export function createMockAudit(me: { id: string; name: string }): AuditRecordsApi {
  const base: Omit<AuditRecord, 'id' | 'recorded_at'> = {
    action: 'auth.login', actor_id: me.id, object: null, agent_id: null, conversation_id: null, tool: null, result: 'other', reason: null, details: {},
  };
  const samples: Partial<AuditRecord>[] = [
    { action: 'computer_use.step_allowed', object: { kind: 'approval', id: 'apr_mock_31' }, agent_id: tester },
    { action: 'mcp.call_allowed', object: { kind: 'task', id: 'tsk_mock_quote' }, agent_id: researcher, tool: 'calendar.create_event' },
    { action: 'access.denied', actor_id: bob, object: { kind: 'work_item', id: 'wi_mock_7' }, result: 'blocked', reason: 'permission' },
    { action: 'message.created', actor_id: bob, object: { kind: 'message', id: 'msg_mock_12' }, conversation_id: 'chn_mock_unit_site' },
    { action: 'member.tier_changed', object: { kind: 'user', id: carol } },
    { action: 'auth.login_failed', actor_id: null },
    { action: 'mcp.call_voided', object: { kind: 'task', id: 'tsk_mock_trial' }, agent_id: tester, tool: 'files.delete', result: 'blocked', reason: 'tool_off' },
    { action: 'channel.member_added', object: { kind: 'channel', id: 'chn_mock_unit_site' }, conversation_id: 'chn_mock_unit_site', details: { member_id: carol } },
    { action: 'schedule.fired', actor_id: null, object: { kind: 'schedule', id: 'sch_mock_company' }, agent_id: 'agt_mock_gone' },
    { action: 'agent.updated', actor_id: dana, object: { kind: 'agent', id: tester } },
    { action: 'computer_use.step_voided', object: { kind: 'approval', id: 'apr_mock_32' }, agent_id: tester, result: 'blocked', reason: 'expired' },
  ];
  // An event that this screen does not know yet.
  const unknown: Partial<AuditRecord> = { action: 'robot.arrived', object: { kind: 'robot', id: 'rob_mock_1' }, conversation_id: 'chn_mock_elsewhere' };
  const newest = Date.now();
  const records = Array.from({ length: count }, (_, at): AuditRecord => ({
    ...base, ...(at === 12 ? unknown : samples[at % samples.length]),
    id: 'aud_mock_' + String(at).padStart(4, '0'), recorded_at: new Date(newest - at * minutesApart * 60_000).toISOString(),
  }));
  return {
    list(search) {
      const { action, actor_id: actor, tool, result, from, to, cursor, limit } = auditRecordQuery.parse(search);
      const found = records.filter(record => (!action || action.includes(record.action)) && (!actor || record.actor_id === actor)
        && (!tool || record.tool === tool) && (!result || record.result === result)
        && (!from || record.recorded_at >= from) && (!to || record.recorded_at < to) && (!cursor || record.id > cursor));
      const items = found.slice(0, limit);
      return Promise.resolve(parseAuditPage({
        items,
        people: [
          { id: me.id, name: me.name, state: 'member' }, { id: bob, name: 'Bob', state: 'member' },
          { id: carol, name: 'Carol', state: 'member' }, { id: dana, name: 'Dana', state: 'left' },
        ],
        agents: [{ id: tester, name: '測試助理' }, { id: researcher, name: '小研' }],
        next_cursor: found.length > limit ? items.at(-1)?.id ?? null : null,
        scan_stopped: false,
      }));
    },
  };
}
