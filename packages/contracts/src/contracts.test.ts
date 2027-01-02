import { expect, test } from 'vitest';
import { agentLimitsMe, agentPauseCreate, agentPauseList, approvalDecision, decisionCardAnswer, desktopProofNeeded } from './a2a.ts';
import { TenantId, WorkItemId } from './ids.ts';

test('validates the tenant and work-item prefixes', () => {
  expect(TenantId.parse('tnt_belltech')).toBe('tnt_belltech');
  expect(WorkItemId.safeParse('wi_a9c3b522').success).toBe(true);
  expect(WorkItemId.safeParse('dec_a9c3b522').success).toBe(false);
  expect(WorkItemId.safeParse('wi_../escape').success).toBe(false);
});

test('the session answer refuses a malformed company id, and may have none', async () => {
  const { sessionView } = await import('./auth.ts');
  const session = (activeOrganizationId?: unknown) =>
    sessionView.safeParse({ user: { id: 'usr_alice', name: 'Alice' }, session: { activeOrganizationId } }).success;
  for (const id of ['', 'tnt_', 'belltech', 'usr_belltech', 'TNT_belltech', ' tnt_belltech', 'tnt_belltech ', 'tnt_bell tech', 'tnt_../belltech',
    'tnt_' + 'a'.repeat(65), 7, {}]) {
    expect(session(id), JSON.stringify(id)).toBe(false);
  }
  for (const id of ['tnt_belltech', null, undefined]) expect(session(id), String(id)).toBe(true);
  expect(sessionView.parse(null)).toBeNull();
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
  // closed (merged or stopped before the deadline): older servers omit it.
  expect(message.ask_summary?.closed).toBeUndefined();
  expect(messageRecord.parse({ ...message, ask_summary: { ...message.ask_summary, closed: true } }).ask_summary?.closed).toBe(true);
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
test('whether a desktop proof is needed now is a yes or a no, and nothing else', () => {
  expect(desktopProofNeeded.parse({ needed: true })).toEqual({ needed: true });
  expect(desktopProofNeeded.parse({ needed: false })).toEqual({ needed: false });
  for (const answer of [{}, { needed: 'true' }, { needed: 1 }, { needed: null }, null]) {
    expect(desktopProofNeeded.safeParse(answer).success).toBe(false);
  }
});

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

// Taking back a card that holds the asker's local content: only a plain yes counts, and the refusal that asks for it is an
// error code both the dispatch routes and the web's shared error envelope know.
test('taking a dispatch card back: the yes to local content is true or left out, and its refusal is a known error', async () => {
  const { dispatchErrorCode, dispatchReclaim } = await import('./dispatch.ts');
  const { chatApiError } = await import('./chat.ts');
  expect(dispatchReclaim.safeParse({ expected_version: 1 }).success).toBe(true);
  expect(dispatchReclaim.safeParse({ expected_version: 1, share_local_content: true }).success).toBe(true);
  expect(dispatchReclaim.safeParse({ share_local_content: true }).success).toBe(false);
  for (const share of [false, null, 'true', 1]) {
    expect(dispatchReclaim.safeParse({ expected_version: 1, share_local_content: share }).success).toBe(false);
  }
  const code = 'LOCAL_CONTENT_CONFIRM';
  expect(dispatchErrorCode.safeParse(code).success).toBe(true);
  expect(chatApiError.safeParse({ error: { code, message: '請先確認', retryable: false } }).success).toBe(true);
});

test('text refused for a key in it is a known error', async () => {
  const { chatApiError, keyRefusalMessages } = await import('./chat.ts');
  for (const message of Object.values(keyRefusalMessages)) {
    expect(chatApiError.safeParse({ error: { code: 'KEY_IN_TEXT', message, retryable: false } }).success).toBe(true);
  }
});

test('a message sent differently is a known error', async () => {
  const { chatApiError } = await import('./chat.ts');
  const error = { code: 'SENT_DIFFERENTLY', message: '這則訊息之前可能已經送到，系統無法確認是不是同一則，這次沒有再送。請先看對話裡有沒有；確定要再送一次，再按送出。', retryable: false };
  expect(chatApiError.safeParse({ error }).success).toBe(true);
});

test('a dispatch route may refuse text for a key in it, each refusal with its own sentence', async () => {
  const { dispatchErrorCode } = await import('./dispatch.ts');
  const { keyRefusalMessages } = await import('./chat.ts');
  expect(dispatchErrorCode.safeParse('KEY_IN_TEXT').success).toBe(true);
  expect(new Set(Object.values(keyRefusalMessages)).size).toBe(Object.keys(keyRefusalMessages).length);
});

// The Bridge sends a code and an item id, never a word of the question.
test('agent_ask event: strict shape, loose strings, and answers only for the four server questions', async () => {
  const { agentAskAnswer, agentAskCode, bridgeEvent, eventsResponse } = await import('./bridge.ts');
  const ask = { type: 'agent_ask', ask: 'ask_progress', work_item_id: 'wi_00000000-0000-4000-8000-000000000001',
    to_agent_ids: ['agt_b'] };
  expect(bridgeEvent.safeParse(ask).success).toBe(true);
  for (const extra of [{ body: '請問' }, { reply_to: 'msg_1' }, { agent_id: 'agt_x' }, { owner_id: 'usr_x' },
    { role: 'answer' }, { work_item_fact: {} }]) {
    expect(bridgeEvent.safeParse({ ...ask, ...extra }).success).toBe(false);
  }
  // A bad code or id is refused alone by the API, so the event itself still parses.
  expect(bridgeEvent.safeParse({ ...ask, ask: 'ask_title', work_item_id: 'not an id' }).success).toBe(true);
  expect(bridgeEvent.safeParse({ ...ask, ask: 'a'.repeat(41) }).success).toBe(false);
  expect(bridgeEvent.safeParse({ ...ask, work_item_id: 'w'.repeat(201) }).success).toBe(false);
  expect(bridgeEvent.safeParse({ ...ask, to_agent_ids: [] }).success).toBe(false);
  expect(bridgeEvent.safeParse({ ...ask, to_agent_ids: Array.from({ length: 6 }, (_, i) => 'agt_' + String(i)) }).success).toBe(false);
  expect(agentAskCode.options).toEqual(['ask_progress', 'ask_status', 'ask_owner', 'ask_due', 'ask_blocked', 'ask_verified']);
  const on = { work_item_id: ask.work_item_id, reply_message_id: 'msg_r1', as_of: '2026-12-15T06:05:00.000Z' };
  const answer = { ask: 'ask_progress', ...on, status: 'in_progress', due_date: '2026-12-20' };
  expect(eventsResponse.parse({ results: [{ index: 0, outcome: 'posted', message_id: 'msg_q1', answer }] }).results[0]?.answer)
    .toEqual(answer);
  expect(agentAskAnswer.safeParse({ ask: 'ask_owner', ...on, owner_id: null }).success).toBe(true);
  expect(agentAskAnswer.safeParse({ ask: 'ask_blocked', ...on }).success).toBe(false);
  expect(agentAskAnswer.safeParse({ ...answer, status: 'paused' }).success).toBe(false);
});

// What a claimed task may do when Agents ask each other. A field that says more (why the list is short) has no place.
test('a task\'s part in Agent questions: absent, or one of three roles with nothing else in it', async () => {
  const { askableAgentsMax, bridgeTask, claimResponse } = await import('./bridge.ts');
  const base = { task_id: 'tsk_1', agent: { name: 'a', system_prompt: '', model: { engine: 'claude', model: '' } },
    prompt: 'p', context: [], action_level: 'A1', data_level: 'internal', allowed_accounts: ['personal'] };
  const accepts = (a2a: unknown) => bridgeTask.safeParse({ ...base, a2a }).success;
  expect(bridgeTask.parse(base)).not.toHaveProperty('a2a');
  const agents = (count: number) => Array.from({ length: count }, (_, i) => ({ id: 'agt_' + String(i), name: '假助理' }));
  for (const a2a of [{ role: 'ask', agents: agents(1) }, { role: 'reply' }, { role: 'merged' }]) {
    expect(claimResponse.parse({ task: { ...base, a2a } }).task?.a2a).toEqual(a2a);
  }
  expect(askableAgentsMax).toBe(20);
  expect(accepts({ role: 'ask', agents: agents(20) })).toBe(true);
  expect(accepts({ role: 'ask', agents: agents(21) })).toBe(false);
  // Nobody to ask: the field is left out instead.
  expect(accepts({ role: 'ask', agents: [] })).toBe(false);
  expect(accepts({ role: 'ask' })).toBe(false);
  expect(accepts({ role: 'ask', agents: [{ id: 'agt_1', name: 'x'.repeat(60) }] })).toBe(true);
  expect(accepts({ role: 'ask', agents: [{ id: 'agt_1', name: 'x'.repeat(61) }] })).toBe(false);
  expect(accepts({ role: 'ask', agents: [{ id: 'usr_1', name: 'x' }] })).toBe(false);
  expect(accepts({ role: 'ask', agents: [{ id: 'agt_1' }] })).toBe(false);
  for (const role of ['asker', 'ASK', '', null, undefined]) {
    expect(accepts({ role, agents: agents(1) }), String(role)).toBe(false);
    expect(accepts({ role }), String(role)).toBe(false);
  }
  expect(accepts(null)).toBe(false);
  for (const a2a of [{ role: 'ask', agents: agents(1) }, { role: 'reply' }, { role: 'merged' }]) {
    for (const extra of [{ limited: true }, { local_touched: true }, { more: true }, { reason: 'permission' }]) {
      expect(accepts({ ...a2a, ...extra }), JSON.stringify({ ...a2a, ...extra })).toBe(false);
    }
  }
  for (const role of ['reply', 'merged']) expect(accepts({ role, agents: agents(1) }), role).toBe(false);
  for (const extra of [{ kind: 'personal' }, { owner_id: 'usr_a' }, { paused: true }]) {
    expect(accepts({ role: 'ask', agents: [{ id: 'agt_1', name: 'x', ...extra }] }), JSON.stringify(extra)).toBe(false);
  }
});

test('a posted question says how many Agents it did not reach: a whole number from 0, and nothing about them', async () => {
  const { eventsResponse } = await import('./bridge.ts');
  const posted = { index: 0, outcome: 'posted', message_id: 'msg_1' };
  const accepts = (refused_count: unknown) => eventsResponse.safeParse({ results: [{ ...posted, refused_count }] }).success;
  expect(eventsResponse.parse({ results: [posted] }).results[0]).not.toHaveProperty('refused_count');
  for (const count of [0, 1, 4]) {
    expect(eventsResponse.parse({ results: [{ ...posted, refused_count: count }] }).results).toEqual([{ ...posted, refused_count: count }]);
  }
  for (const bad of [-1, 1.5, '1', null, true, ['agt_b'], { count: 1 }, { agt_b: 'not_accepting' }]) {
    expect(accepts(bad), JSON.stringify(bad)).toBe(false);
  }
});

test('a refused action says when a card could not show it; a Bridge reads past a word it does not know', async () => {
  const { eventsResponse } = await import('./bridge.ts');
  const denied = { index: 0, outcome: 'denied' };
  expect(eventsResponse.parse({ results: [{ ...denied, too_long: true }] }).results).toEqual([{ ...denied, too_long: true }]);
  expect(eventsResponse.safeParse({ results: [{ ...denied, too_long: false }] }).success).toBe(false);
  // What an older Bridge does with too_long, and this one with whatever comes next.
  expect(eventsResponse.parse({ results: [{ ...denied, told_later: true }] }).results).toEqual([denied]);
});

test('message mark and question card: optional for older servers, the release request takes no list', async () => {
  const { messageRecord } = await import('./chat.ts');
  const { decisionCardRelease, decisionCardReleaseRefusal } = await import('./a2a.ts');
  const message = { id: 'msg_1', channel_id: 'chn_1', topic: 'general', body: '你好', author_id: 'usr_a', mentions: [],
    created_at: '2026-12-11T00:00:00.000Z', edited_at: null, kind: 'agent_message' };
  expect(messageRecord.parse(message).work_item_fact).toBeUndefined();
  const fact = { role: 'answer', ask: 'ask_owner', work_item_id: 'wi_1', owner_id: null };
  expect(messageRecord.parse({ ...message, work_item_fact: fact }).work_item_fact).toEqual(fact);
  expect(messageRecord.safeParse({ ...message, work_item_fact: { ...fact, role: 'agent' } }).success).toBe(false);
  expect(decisionCardRelease.safeParse({ body: '請問一下' }).success).toBe(true);
  expect(decisionCardRelease.safeParse({ body: '請問一下', ask_agent_ids: ['agt_b'] }).success).toBe(false);
  for (const kind of ['daily_limit', 'hourly_limit', 'thread_limit']) {
    expect(decisionCardReleaseRefusal.safeParse(kind).success).toBe(true);
  }
});


test('an address at a public mail provider is outside the company even for somebody at the same provider', async () => {
  const { outsideDomain } = await import('./change-drafts.ts');
  const at = (name: string, domain: string) => [name, domain].join('@');
  expect(outsideDomain(at('fake', 'gmail.com'), at('alice', 'gmail.com'))).toBe(true);
  expect(outsideDomain(at('fake', 'GMAIL.com'), at('alice', 'gmail.com'))).toBe(true);
  expect(outsideDomain('fake@example.test', 'alice@example.test')).toBe(false);
});
