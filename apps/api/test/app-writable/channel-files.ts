import type { AppWritable } from '../app-writable-check.ts';

export default [
  {
    table: 'channel_files', columns: ['message_id'],
    readBy: {
      br_channel_file_sweep_tenants: 'lists companies with unsent files (message_id IS NULL, older than 24 hours); ' +
        'attaching a file only takes it off that list',
      br_purge_channel_files: 'deletes unsent files (message_id IS NULL) after 24 hours; a sent file stays with its ' +
        'message, so attaching keeps only the uploader\'s own file, on their own live message',
      br_message_files_gone: 'trigger on messages: deletes the files whose message_id is the message that became a ' +
        'tombstone; a file can only point at the uploader\'s own message, so this only deletes their own files',
      br_message_not_empty: 'constraint trigger on messages: a live message with body = \'\' needs a file with this ' +
        'message_id. Only the author can attach to their own message, so a file cannot make someone else\'s empty ' +
        'message pass',
      br_member_change_channel_facts: 'tells a core owner of the channel whether it holds any sent file (message_id IS ' +
        'NOT NULL), yes or no; attaching an own file to an own message can only turn that to yes',
      br_change_draft_channel_past: 'tells the channel\'s owner whether it holds any sent file (message_id IS NOT NULL), yes ' +
        'or no, for the card of a prepared change; attaching an own file can only turn that to yes',
    },
    why: 'policy channel_file_attach: USING tenant_id = br_tenant() AND owner_id = br_user() AND message_id IS NULL ' +
      '(attach once, own file, still in the channel); WITH CHECK the message is the uploader\'s own (author_id = ' +
      'br_user(), kind user, 178), live, in the same channel; column grant (110) is message_id only',
  },
] satisfies AppWritable[];
