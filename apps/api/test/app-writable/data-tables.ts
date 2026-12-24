// columns of the shared tables (data_tables, data_table_columns, data_table_rows) the API role may UPDATE
// (grants in 129). Rules and format: ../app-writable-check.ts.
import type { AppWritable } from '../app-writable-check.ts';

// policy data_tables_update (USING tenant_id = br_tenant() AND br_dt_can_write; WITH CHECK tenant_id = br_tenant() AND
// br_dt_visible): only a writer of the table changes it, and the row stays in the company and within the writer's reach.
const tableWhy = 'policy data_tables_update (USING tenant_id = br_tenant() AND br_dt_can_write(tenant_id, id): not a ' +
  'guest, and a company table only by its owner or core; WITH CHECK tenant_id = br_tenant() AND br_dt_visible): the ' +
  'table stays in the company and within the writer\'s reach; trigger data_tables_stamp: only core lowers the data level, ' +
  'and a new level must stay visible to the writer';
// trigger data_tables_manage (162), for the two columns below that other writers cannot change back.
const manageWhy = '; trigger data_tables_manage: only its creator, an owner of its channel or a core member who can see ' +
  'the table changes it (br_dt_can_manage)';
// policy data_table_columns_write / data_table_rows_write (FOR ALL, USING and WITH CHECK tenant_id = br_tenant() AND
// br_dt_can_write(tenant_id, table_id)).
const childWhy = (table: string) => `policy ${table}_write (FOR ALL, USING and WITH CHECK tenant_id = br_tenant() AND ` +
  'br_dt_can_write(tenant_id, table_id)): only a writer of the parent table changes it, in the same company';

export default [
  {
    table: 'data_tables', columns: ['archived'],
    readBy: {
      br_authz_data_table: 'returns nothing for an archived table, so the permission sync removes its tuples; the API ' +
        'archiving a table it may write only takes access away',
      br_dt_can_read: 'an archived table is unreadable (NOT t.archived), so its columns and rows hide with it; only who ' +
        'may manage the table archives it (trigger data_tables_manage), and nobody restores (policy data_tables_update needs ' +
        'br_dt_can_write, which is false for an archived table)',
      br_dt_limit_tables: 'counts unarchived tables of the company (NOT archived) to refuse the 201st; archiving ' +
        'only frees room, and the app role cannot restore an archived table (br_dt_can_write needs it unarchived)',
    },
    why: tableWhy + manageWhy + '; trigger data_tables_authz_update marks the table for a permission sync when it changes',
  },
  {
    table: 'data_tables', columns: ['data_level'],
    readBy: {
      br_authz_data_table: 'hands the level to the permission sync; a level the writer could not see is refused by ' +
        'trigger data_tables_stamp, and only core lowers it',
      br_dt_can_read: 'passes t.data_level to br_dt_visible: the caller\'s tier must reach it, so raising the level only ' +
        'hides the table from more people; lowering it is for core only (trigger data_tables_stamp)',
    },
    why: tableWhy + manageWhy + '; CHECK data_level IN the four levels; trigger data_tables_authz_update marks a permission sync',
  },
  {
    table: 'data_table_rows', columns: ['cells'],
    readBy: {
      br_dt_count_children: 'when a column is deleted, removes that column\'s key from cells of the same table ' +
        '(cells - OLD.id); it never reads a cell\'s value, so what the API wrote there changes nothing it decides',
    },
    why: childWhy('data_table_rows') + '; CHECK cells is a JSON object of at most 16 KB; trigger data_table_rows_stamp ' +
      'sets version, updated_by and updated_at',
  },
  {
    table: 'data_table_rows', columns: ['updated_by_agent'],
    readBy: {
      br_dt_count_children: 'sets it to NULL when a column is deleted, because a person made that change; it never reads ' +
        'the value, and no permission check does',
    },
    why: childWhy('data_table_rows') + '; display label only: CHECK on the id format and a foreign key to agents of the ' +
      'same company; who is responsible is updated_by, which only trigger data_table_rows_stamp writes',
  },
  {
    table: 'data_tables', columns: ['description', 'name'], readBy: {},
    why: tableWhy + '; CHECK keeps the name 1–60 and the description ≤ 2000 characters; unique index ' +
      'data_tables_active_name keeps one active name per place and data level; no definer trusts these ' +
      'columns (cross-check above)',
  },
  {
    table: 'data_tables', columns: ['from_local_notes'], readBy: {},
    why: tableWhy + '; trigger data_tables_local_marks_stay keeps it on: the API can only set it, and it marks more runs, ' +
      'never fewer; no definer reads it (name_from_local, which only an insert sets, has no UPDATE grant)',
  },
  {
    table: 'data_table_columns', columns: ['kind', 'name', 'options', 'position', 'required'], readBy: {},
    why: childWhy('data_table_columns') + '; CHECK kind IN the seven kinds and br_dt_valid_options(kind, options); ' +
      'unique index data_table_columns_name; no definer trusts these columns (br_dt_count_children names only id and ' +
      'table_id of a column)',
  },
] satisfies AppWritable[];
