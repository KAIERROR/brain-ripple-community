import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Database, DbSession } from '../src/db.ts';

/**
 * Writes one MCP tool as accepted by its person, as the desktop app's confirmed change would: the server row (on and
 * made-up, at a test address) and the tool with this format hash. Written with the admin connection, so a test can
 * set up any person. Again for the same tool: nothing changes.
 */
export async function acceptMcpTool(admin: Kysely<Database>, owner: DbSession,
  tool: { server_key: string; tool: string; schema_hash: string }) {
  await sql`insert into mcp_servers (tenant_id, user_id, server_key, name, transport, target_norm)
    values (${owner.tenantId}, ${owner.userId}, ${tool.server_key}, 'Docs', 'http',
      ${'https://mcp.example.test:443/' + tool.server_key})
    on conflict do nothing`.execute(admin);
  await sql`insert into mcp_tools_accepted (tenant_id, user_id, server_key, tool, schema_hash)
    values (${owner.tenantId}, ${owner.userId}, ${tool.server_key}, ${tool.tool}, ${tool.schema_hash})
    on conflict do nothing`.execute(admin);
}
