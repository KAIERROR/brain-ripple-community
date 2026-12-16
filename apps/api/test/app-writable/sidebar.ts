import type { AppWritable } from '../app-writable-check.ts';

const ownRow = (policy: string) =>
  `only the person's own rows: policy ${policy} (USING and WITH CHECK tenant_id = br_tenant() AND user_id = br_user()), ` +
  'so a change can neither reach nor move a row into another person or company';

export default [
  {
    table: 'agent_folder_items', columns: ['tenant_id'],
    readBy: {
      br_remove_member_rows: 'deletes the leaving person\'s items WHERE tenant_id = br_tenant() AND user_id = p_user; ' +
        'the policy keeps tenant_id equal to br_tenant(), so no row can hide from this delete by changing it',
    },
    why: ownRow('agent_folder_items_own'),
  },
  {
    table: 'agent_folder_items', columns: ['user_id'],
    readBy: {
      br_remove_member_rows: 'deletes the leaving person\'s items by user_id = p_user; the policy WITH CHECK keeps ' +
        'user_id = br_user(), so the API cannot move an item away from its owner to escape the delete',
    },
    why: ownRow('agent_folder_items_own'),
  },
  {
    table: 'agent_folder_items', columns: ['agent_id'],
    readBy: {
      br_remove_member_rows: 'only mentions agent_id of agent_grants and agent_exclusions (RETURNING g.agent_id, ' +
        'e.agent_id); it deletes agent_folder_items by tenant and user only and never reads this column',
    },
    why: ownRow('agent_folder_items_own') + '; the value is a sidebar placement, no permission depends on it',
  },
  {
    table: 'agent_folders', columns: ['tenant_id'],
    readBy: {
      br_remove_member_rows: 'deletes the leaving person\'s folders WHERE tenant_id = br_tenant() AND user_id = p_user; ' +
        'the policy keeps tenant_id equal to br_tenant()',
    },
    why: ownRow('agent_folders_own'),
  },
  {
    table: 'agent_folders', columns: ['user_id'],
    readBy: {
      br_remove_member_rows: 'deletes the leaving person\'s folders by user_id = p_user; the policy WITH CHECK keeps ' +
        'user_id = br_user(), so a folder cannot be moved away from its owner to escape the delete',
    },
    why: ownRow('agent_folders_own'),
  },
  {
    table: 'agent_folders', columns: ['id'],
    readBy: {
      br_remove_member_rows: 'only mentions id of other tables (a.id, d.id, s.id, u.id); it deletes agent_folders by ' +
        'tenant and user only and never reads agent_folders.id',
    },
    why: ownRow('agent_folders_own') + '; a changed id only breaks the person\'s own folder links (agent_folder_items.folder_id)',
  },
  {
    table: 'sidebar_prefs', columns: ['tenant_id'],
    readBy: {
      br_remove_member_rows: 'deletes the leaving person\'s layout WHERE tenant_id = br_tenant() AND user_id = p_user; ' +
        'the policy keeps tenant_id equal to br_tenant()',
    },
    why: ownRow('sidebar_prefs_own'),
  },
  {
    table: 'sidebar_prefs', columns: ['user_id'],
    readBy: {
      br_remove_member_rows: 'deletes the leaving person\'s layout by user_id = p_user; the policy WITH CHECK keeps ' +
        'user_id = br_user(), so the row cannot be moved away from its owner to escape the delete',
    },
    why: ownRow('sidebar_prefs_own'),
  },
  {
    table: 'agent_folder_items', columns: ['filed_at', 'folder_id'], readBy: {},
    why: ownRow('agent_folder_items_own') + '; no definer mentions these columns (cross-check above); sidebar placement only',
  },
  {
    table: 'agent_folders', columns: ['created_at', 'name', 'name_key', 'position', 'system'], readBy: {},
    why: ownRow('agent_folders_own') + '; no definer mentions these columns (cross-check above); the person\'s own folder text and order',
  },
  {
    table: 'agent_folders', columns: ['defaults_made'], readBy: {},
    why: ownRow('agent_folders_own') + '; no definer mentions this column (cross-check above); turning it back only makes ' +
      'the person\'s own two default folders again',
  },
  {
    table: 'agent_read_positions', columns: ['last_read_seq'], readBy: {},
    why: ownRow('agent_read_positions_own') + '; no definer mentions this column (cross-check above); only the person\'s ' +
      'own unread count depends on it, and the grant leaves out tenant_id, user_id and agent_id',
  },
  {
    table: 'sidebar_prefs', columns: ['pinned', 'updated_at'], readBy: {},
    why: ownRow('sidebar_prefs_own') + '; no definer mentions these columns (cross-check above); the person\'s own pins',
  },
] satisfies AppWritable[];
