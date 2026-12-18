import type { AppWritable } from '../app-writable-check.ts';

// memory_owner (FOR ALL, USING and WITH CHECK): tenant_id = br_tenant() AND owner_id = br_user() AND
// br_owns_agent(tenant_id, agent_id). Only the note's owner, while they own its Agent, changes a note; it stays in its
// company, on its Agent and with its owner (tenant_id, agent_id, owner_id, written_by, data_level, source_* and
// external have no UPDATE grant).
const owner = 'policy memory_owner (USING and WITH CHECK tenant_id = br_tenant() AND owner_id = br_user() AND ' +
  'br_owns_agent(tenant_id, agent_id)): only the note\'s owner, while they own its Agent, changes a note; agent_id, ' +
  'owner_id, written_by, data_level, source_* and external have no UPDATE grant';
// The three definers only DELETE notes by owner_id, source_message_id or source_task_id; they never read these columns.
const removeMessage = 'deletes agent_memories rows by source_message_id and source_task_id and only counts ' +
  'them; the column it names is another table\'s (messages, handoffs, staff_messages, agent_summary_details, ' +
  'message_removals, topic_read_positions), not agent_memories\'';
const removeOutput = 'deletes agent_memories rows by source_task_id and only counts them; the column it names is ' +
  'another table\'s (agent_tasks, staff_messages, agent_summary_details, approvals), not agent_memories\'';
const removeMember = 'deletes agent_memories rows by owner_id without reading them; the column it names is ' +
  'another table\'s (invitation.status), not agent_memories\'';

export default [
  {
    table: 'agent_memories', columns: ['body'],
    readBy: { br_remove_message: removeMessage, br_remove_task_output: removeOutput },
    why: owner + '. The API re-runs the secret check (MM-7) on a changed body; CHECK keeps it 1–500 characters',
  },
  {
    table: 'agent_memories', columns: ['status'],
    readBy: { br_remove_message: removeMessage, br_remove_task_output: removeOutput, br_remove_member_rows: removeMember },
    why: owner + '; CHECK keeps it active or pending. The owner confirming a pending note is the point of the column ' +
      '(MM-4); setting one back to pending only hides it from their own Agent',
  },
  {
    table: 'agent_memories', columns: ['updated_at'],
    readBy: {
      br_remove_message: removeMessage,
      br_remove_task_output: 'only names dispatch_rollups.updated_at (through br_find_task_copies, 169), not this column',
    },
    why: owner + '; the optimistic lock of the owner routes, display only',
  },
  {
    table: 'agent_memories', columns: ['pinned'], readBy: {},
    why: owner + '; no definer mentions it. Only the owner routes pin (MM-5); the API checks the 8 KB total ' +
      '(memoryPinnedMaxBytes) under the Agent row lock',
  },
] satisfies AppWritable[];
