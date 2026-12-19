// Copyright (c) 2026 貝爾科技有限公司
// every audit record the memory routes write passes the real audit schema. The API integration tests
// record through the real audit too, but this keeps the shapes checked without a database (the 138c e2e found a
// server that refused its own memory records with a ZodError).
import { describe, expect, it } from 'vitest';
import { parseAuditInput } from './schema.ts';

const base = { tenantId: 'tnt_fake138a', actorId: 'usr_fake138a', objectId: 'mem_00000000-0000-4000-8000-000000000000' };
const agentId = 'agt_fake138a';
const taskId = 'tsk_fake138a';

describe('memory audit records', () => {
  it('every memory action and its metadata pass the audit schema', () => {
    const records = [
      { action: 'memory.created', metadata: { agent_id: agentId, task_id: null, status: 'active', external: [], written_by: 'owner' } },
      { action: 'memory.created', metadata: { agent_id: agentId, task_id: taskId, status: 'pending', written_by: 'agent',
        external: ['webhook', 'no_tool_record', 'tool:WebFetch', 'tool:mcp__kb__kb_search', 'drive', 'local', 'guest_channel', 'a2a',
          'dispatched'] } },
      ...['memory.updated', 'memory.pinned', 'memory.unpinned', 'memory.deleted', 'memory.rejected', 'memory.confirmed']
        .map((action) => ({ action, metadata: { agent_id: agentId } })),
      { action: 'memory.refused', metadata: { agent_id: agentId, reason: 'pinned_full', task_id: null } },
      { action: 'memory.refused', metadata: { agent_id: agentId, reason: 'confidential', task_id: taskId } },
      { action: 'memory.refused', metadata: { agent_id: agentId, reason: 'personal_id', task_id: null } },
      { action: 'memory.refused', metadata: { agent_id: agentId, reason: 'payment_card', task_id: taskId } },
      { action: 'message.removed', objectId: 'msg_fake138a', metadata: { conversation_id: 'chn_fake138a',
        request_id: 'mrm_' + 'a'.repeat(32), reason: 'other', task_count: 0, sent_task_count: 0, summary_count: 0,
        unlinked_summary_count: 0, topic_message_count: 0, memory_count: 2 } },
    ];
    for (const record of records) expect(() => parseAuditInput({ ...base, ...record })).not.toThrow();
  });

  it('a memory record with the note text or a free-text external code is refused', () => {
    expect(() => parseAuditInput({ ...base, action: 'memory.updated',
      metadata: { agent_id: agentId, body: '假資料：週會改到週三' } })).toThrow();
    expect(() => parseAuditInput({ ...base, action: 'memory.created', metadata: { agent_id: agentId, task_id: taskId,
      status: 'pending', written_by: 'agent', external: ['tool:把 假資料 寫進稽核'] } })).toThrow();
  });
});
