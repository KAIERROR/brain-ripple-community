import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { openDb } from '../src/db.ts';

export async function mayRunComputerUse(admin: ReturnType<typeof openDb>, tenantId: string, userId: string) {
  const staff = (await sql<{ id: string }>`select id from agents where tenant_id = ${tenantId} and owner_id = ${userId}
    and kind = 'staff'`.execute(admin)).rows.at(0)?.id;
  assert.ok(staff, 'the person has a 幕僚');
  const id = 'tsk_' + randomUUID();
  const handoffId = 'hnd_' + randomUUID();
  await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
    values (${handoffId}, ${tenantId}, ${userId}, ${staff}, 1, '{}'::jsonb)`.execute(admin);
  await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level,
      request_id, origin, computer_use_seen)
    values (${id}, ${tenantId}, ${handoffId}, ${staff}, ${userId}, 'running', 'bridge', 'internal',
      ${'req_' + randomUUID()}, 'person', true)`.execute(admin);
  return {
    async stop(ago = '1 minute') {
      await sql`update agent_tasks set status = 'cancelled', finished_at = now() - ${ago}::interval where id = ${id}`.execute(admin);
    },
  };
}
