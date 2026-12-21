import { expect, test } from 'vitest';
import { agentLimitsMe, agentPauseCreate, agentPauseList, approvalDecision, decisionCardAnswer } from './a2a.ts';
import { TenantId, WorkItemId } from './ids.ts';

test('validates the tenant and work-item prefixes', () => {
  expect(TenantId.parse('tnt_belltech')).toBe('tnt_belltech');
  expect(WorkItemId.safeParse('wi_a9c3b522').success).toBe(true);
  expect(WorkItemId.safeParse('dec_a9c3b522').success).toBe(false);
  expect(WorkItemId.safeParse('wi_../escape').success).toBe(false);
});

// an Agent's channel message as the Bridge sends it. The Bridge names only the asked Agents, the text and the
// reply fields; who speaks (agent_id) and whose Agent it is (owner_id) come from the task on the server, never from
// the Bridge, so a strict object refuses them.
test('agent_message event: exactly the listed fields, at most 5 asked Agents', async () => {
  const { bridgeEvent, eventsResponse } = await import('./bridge.ts');
  const { maxFanOut } = await import('./policy.ts');
  const ask = { type: 'agent_message', to_agent_ids: ['agt_b'], body: '請幫忙看一下', expects_reply: true };
  expect(bridgeEvent.safeParse(ask).success).toBe(true);
  expect(bridgeEvent.safeParse({ type: 'agent_message', to_agent_ids: [], body: '大家好' }).success).toBe(true);
  expect(bridgeEvent.safeParse({ ...ask, reply_to: 'msg_1', expects_reply: false }).success).toBe(true);
  expect(bridgeEvent.safeParse({ ...ask, agent_id: 'agt_someone_else' }).success).toBe(false);
  expect(bridgeEvent.safeParse({ ...ask, owner_id: 'usr_someone_else' }).success).toBe(false);
  expect(bridgeEvent.safeParse({ ...ask, depth: 1 }).success).toBe(false);
  const five = Array.from({ length: maxFanOut }, (_, i) => 'agt_' + String(i));
  expect(bridgeEvent.safeParse({ ...ask, to_agent_ids: five }).success).toBe(true);
  expect(bridgeEvent.safeParse({ ...ask, to_agent_ids: [...five, 'agt_6'] }).success).toBe(false);
  expect(bridgeEvent.safeParse({ ...ask, body: 'x'.repeat(4001) }).success).toBe(false);
  expect(bridgeEvent.safeParse({ ...ask, to_agent_ids: ['a'.repeat(201)] }).success).toBe(false);
  expect(bridgeEvent.safeParse({ ...ask, reply_to: 'm'.repeat(201) }).success).toBe(false);
  expect(eventsResponse.safeParse({ results: [
    { index: 0, outcome: 'posted', message_id: 'msg_1', ask_group_id: 'agg_1' },
    { index: 1, outcome: 'confirm_card' },
    { index: 2, outcome: 'denied', error_kind: 'guest_present' },
  ] }).success).toBe(true);
});

test('channel setting accepts a boolean only', async () => {
  const { channelAgentAutoSpeakUpdate } = await import('./chat.ts');
  expect(channelAgentAutoSpeakUpdate.parse({ enabled: true })).toEqual({ enabled: true });
  expect(channelAgentAutoSpeakUpdate.parse({ enabled: false })).toEqual({ enabled: false });
  expect(channelAgentAutoSpeakUpdate.safeParse({ enabled: 'true' }).success).toBe(false);
  expect(channelAgentAutoSpeakUpdate.safeParse({ enabled: true, reverify: 'unused' }).success).toBe(false);
});

test('WO-55a contracts: the new refusal kinds, the message kind and the limits', async () => {
  const { taskErrorKind, agentApiPaths } = await import('./a2a.ts');
  const { messageRecord } = await import('./chat.ts');
  const policy = await import('./policy.ts');
  for (const kind of ['auto_speak_off', 'guest_present', 'not_accepting', 'agent_paused', 'daily_limit', 'hourly_limit',
    'thread_limit', 'reply_closed', 'reply_depth', 'not_usable']) {
    expect(taskErrorKind.safeParse(kind).success).toBe(true);
  }
  expect(agentApiPaths.channelAgentAutoSpeak('chn_1')).toBe('/api/channels/chn_1/agent-auto-speak');
  expect(agentApiPaths.agentAcceptQuestions('agt_1')).toBe('/api/agents/agt_1/accept-agent-questions');
  const message = messageRecord.parse({
    id: 'msg_1', channel_id: 'chn_1', topic: 'general', body: '你好', author_id: 'usr_a', mentions: [],
    created_at: '2026-12-11T00:00:00.000Z', edited_at: null, kind: 'agent_message', agent_id: 'agt_a',
    agent_owner_id: 'usr_a', expects_reply: true, depth: 1,
    ask_summary: { expected: 2, replied: 1, deadline_at: '2026-12-11T00:10:00.000Z' },
    agent_name: '假助理', agent_kind: 'personal',
  });
  expect(message.kind).toBe('agent_message');
  expect([message.agent_name, message.agent_kind]).toEqual(['假助理', 'personal']);
  // A held message carries its category; a category the server does not send is refused.
  const held = { ...message, body: '這題涉及金額，我不能自動回。已請負責人確認', locked: 'money' };
  expect(messageRecord.parse(held).locked).toBe('money');
  expect(messageRecord.safeParse({ ...held, locked: 'price' }).success).toBe(false);
  expect(messageRecord.safeParse({ ...message, agent_kind: 'bot' }).success).toBe(false);
  expect(messageRecord.safeParse({ ...message, ask_summary: { expected: 2, replied: 1 } }).success).toBe(false);
  expect([policy.a2aAgentDailyLimit, policy.a2aOwnerDailyLimit, policy.a2aOwnerHourlyLimit, policy.a2aMaxDepth])
    .toEqual([15, 30, 10, 3]);
  expect([policy.a2aAskerPairDailyLimit, policy.a2aAskerPairHourlyLimit]).toEqual([10, 5]);
  expect([policy.a2aMentionHourlyLimit, policy.a2aMentionDailyLimit]).toEqual([3, 10]);
  expect(policy.a2aMergeTimeoutMs).toBe(10 * 60 * 1000);
});

test('desktop approval and decision contracts reject malformed proofs', () => {
  const proof = 'A'.repeat(86);
  expect(approvalDecision.parse({ decision: 'approve', desktop_proof: proof }).desktop_proof).toBe(proof);
  expect(decisionCardAnswer.parse({ option_id: 'continue', desktop_proof: proof }).desktop_proof).toBe(proof);
  for (const malformed of [proof.slice(1), proof + '=', proof.slice(1) + '/', null]) {
    expect(approvalDecision.safeParse({ decision: 'approve', desktop_proof: malformed }).success).toBe(false);
    expect(decisionCardAnswer.safeParse({ option_id: 'continue', desktop_proof: malformed }).success).toBe(false);
  }
});

// a pause names ids only, and what a channel's owner reads says nothing of other scopes or of what was said.
test('a pause carries no text, and the list and the usage card carry nothing about anybody else', () => {
  expect(agentPauseCreate.parse({ scope: 'owner' })).toEqual({ scope: 'owner' });
  expect(agentPauseCreate.safeParse({ scope: 'channel', channel_id: 'chn_a' }).success).toBe(true);
  for (const refused of [{ scope: 'channel' }, { scope: 'owner', channel_id: 'chn_a' }, { scope: 'tenant', channel_id: 'chn_a' },
    { scope: 'owner', reason: 'free text' }, { scope: 'owner', agent_id: 'agt_hidden' }, { scope: 'everyone' }]) {
    expect(agentPauseCreate.safeParse(refused).success, JSON.stringify(refused)).toBe(false);
  }
  const pause = { id: 'aps_a', scope: 'channel', agent_id: null, channel_id: 'chn_a', paused_by: 'usr_a', paused_at: '2026-12-15T00:00:00.000Z' };
  expect(agentPauseList.safeParse({ pauses: [pause] }).success).toBe(true);
  for (const extra of [{ scope: 'owner' }, { scope: 'tenant' }, { body: 'what was said' }]) {
    expect(agentPauseList.safeParse({ pauses: [{ ...pause, ...extra }] }).success, JSON.stringify(extra)).toBe(false);
  }
  const mine = { agents: [{ agent_id: 'agt_a', today: 1, limit: 30 }], mine: { today: 1, hour: 1 }, streak_days: 0, reminder: false };
  expect(agentLimitsMe.safeParse(mine).success).toBe(true);
  expect(agentLimitsMe.safeParse({ ...mine, agents: [{ ...mine.agents[0], owner_id: 'usr_b' }] }).success).toBe(false);
});

test('a stop says how many schedules it paused, and a schedule can say a stop paused it', async () => {
  const { stopResult } = await import('./a2a.ts');
  const { scheduleDisabledReason } = await import('./schedules.ts');
  const stopped = { stopped_task_ids: [], deadline_at: '2026-12-18T00:00:00.000Z', complete: true };
  expect(stopResult.parse({ ...stopped, paused_schedule_count: 2 }).paused_schedule_count).toBe(2);
  expect(stopResult.safeParse({ ...stopped, paused_schedule_count: -1 }).success).toBe(false);
  expect(stopResult.safeParse({ ...stopped, paused_schedule_count: 1.5 }).success).toBe(false);
  expect(scheduleDisabledReason.parse('emergency_stop')).toBe('emergency_stop');
});

test('only handing a folder to a person takes the admin\'s confirmation, and no Bridge reports what the server counts', async () => {
  const { kbCompleteRequest, kbSpaceUpdate } = await import('./kb.ts');
  const toPerson = { kind: 'personal', folder: '個人', owner_id: 'usr_ming' };
  expect(kbSpaceUpdate.parse({ ...toPerson, confirm_above_owner: true })).toMatchObject({ confirm_above_owner: true });
  expect(kbSpaceUpdate.parse(toPerson)).not.toHaveProperty('confirm_above_owner');
  expect(kbSpaceUpdate.safeParse({ ...toPerson, confirm_above_owner: 'yes' }).success).toBe(false);
  expect(kbSpaceUpdate.safeParse({ kind: 'tenant', folder: '公司', confirm_above_owner: true }).success).toBe(false);
  expect(kbCompleteRequest.safeParse({ status: 'failed', error_kind: 'network' }).success).toBe(true);
  for (const kind of ['above_owner_level', 'import_above_owner_level']) {
    expect(kbCompleteRequest.safeParse({ status: 'failed', error_kind: kind }).success, kind).toBe(false);
  }
});

test('the refusal of a folder above its new owner\'s limit has its own code, and no place for what is in the folder', async () => {
  const { chatApiError } = await import('./chat.ts');
  const error = { code: 'ABOVE_OWNER_LEVEL', message: '裡面有超過對方上限的內容。', retryable: false };
  expect(chatApiError.parse({ error })).toEqual({ error });
  for (const extra of [{ data_level: 'restricted' }, { doc_id: 'doc_1' }, { path: 'plan.md' }, { count: 2 }]) {
    expect(chatApiError.safeParse({ error: { ...error, ...extra } }).success, JSON.stringify(extra)).toBe(false);
    expect(chatApiError.safeParse({ error, ...extra }).success, JSON.stringify(extra)).toBe(false);
  }
});

// The Agent API's side of it: what the App asks about, the Bridge reads and the server keeps is one shape.
test('an MCP change names every tool once with its format, and turning a server off can only say off', async () => {
  const { agentApiPaths, mcpChangeRequest, mcpServerOffResult } = await import('./a2a.ts');
  const { mcpAcceptChange } = await import('./desktop.ts');
  const tool = { tool: 'search', schema_hash: 'a'.repeat(64) };
  const accept = { op: 'accept', server: { name: 'notes', transport: 'http', target: 'https://mcp.example.test:443/' }, tools: [tool] };
  const mark = { op: 'mark_readonly', server_key: 'b'.repeat(32), ...tool };
  expect(mcpChangeRequest.parse(accept)).toEqual(mcpAcceptChange.parse(accept));
  expect(mcpChangeRequest.parse(mark)).toEqual(mark);
  for (const refused of [{ ...accept, tools: [tool, tool] }, { ...accept, tools: [{ ...tool, tool: 'a__b' }] }, { ...accept, tools: [{ tool: 'search' }] },
    { ...accept, server_key: mark.server_key }, { ...accept, fingerprint: 'a'.repeat(64) }, { ...mark, server_key: 'notes' }, { ...mark, risk: 'A0' }]) {
    expect(mcpChangeRequest.safeParse(refused).success, JSON.stringify(refused)).toBe(false);
  }
  expect(agentApiPaths.mcpServerOff(mark.server_key)).toBe('/api/mcp/servers/' + mark.server_key + '/off');
  expect(mcpServerOffResult.safeParse({ server_key: mark.server_key, enabled: false }).success).toBe(true);
  expect(mcpServerOffResult.safeParse({ server_key: mark.server_key, enabled: true }).success).toBe(false);
});
