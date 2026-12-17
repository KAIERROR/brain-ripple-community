// columns of the accepted MCP servers and tools, the read-only marks and the confirmed changes (176) the API role may
// UPDATE. Rules and format: ../app-writable-check.ts. The four MCP columns of approvals have no UPDATE grant: written
// once with the card.
import type { AppWritable } from '../app-writable-check.ts';

const ownRow = (policy: string) =>
  `only the person's own rows: policy ${policy} (USING and WITH CHECK tenant_id = br_tenant() AND user_id = br_user()), ` +
  'so a change can neither reach nor move a row into another person or company';

export default [
  {
    table: 'mcp_tool_marks', columns: ['revoked_at'],
    readBy: {
      br_remove_member_rows: 'only mentions revoked_at of bridges (UPDATE bridges SET revoked_at); it deletes the ' +
        'leaving person\'s marks by tenant and user and never reads this column',
    },
    why: ownRow('mcp_tool_marks_own') + '; trigger br_mcp_mark_guard writes the database\'s time and refuses any change ' +
      'once a mark was taken back, so a mark never comes back',
  },
  {
    table: 'mcp_servers', columns: ['name', 'enabled'],
    readBy: {},
    why: ownRow('mcp_servers_own') + '; the name is only shown, and enabled can only make the person\'s own calls stop',
  },
  {
    table: 'mcp_servers', columns: ['accepted_at'],
    readBy: {},
    why: ownRow('mcp_servers_own') + '; trigger br_mcp_accepted_now writes the database\'s time on every change, so it ' +
      'can never be set back to before a card was made',
  },
  {
    table: 'mcp_tools_accepted', columns: ['schema_hash', 'enabled'],
    readBy: {},
    why: ownRow('mcp_tools_accepted_own') + '; CHECK limits schema_hash to a sha256; a changed hash is a new tool that ' +
      'no older mark or card matches',
  },
  {
    table: 'mcp_tools_accepted', columns: ['accepted_at'],
    readBy: {},
    why: ownRow('mcp_tools_accepted_own') + '; trigger br_mcp_accepted_now writes the database\'s time on every change',
  },
  {
    table: 'mcp_changes', columns: ['content', 'used_at'],
    readBy: {},
    why: ownRow('mcp_changes_own') + '; trigger br_mcp_change_guard lets content only become null and used_at be set ' +
      'once, before expires_at, to the database\'s time; CHECK keeps a used change without content',
  },
] satisfies AppWritable[];
