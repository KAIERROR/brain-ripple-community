import type { AppWritable } from '../app-writable-check.ts';

const decide = 'column grant (082): only status and result_object_id. Policy promotion_decide: USING tenant_id = ' +
  'br_tenant(), a DM row that is still pending and one of its two people (or the daily sweep once expires_at is past); ' +
  'WITH CHECK the other person may set accepted or declined, the asker withdrawn, either expired. Trigger ' +
  'message_promotions_stamp refuses any change to a row that is no longer pending and stamps decided_at';

export default [
  {
    table: 'message_promotions', columns: ['status'],
    readBy: {
      br_promotion_sweep_tenants: 'lists only the ids of companies with a DM request still pending past expires_at; ' +
        'the sweep then expires them under that company\'s row security. A person can only move status off pending ' +
        '(the trigger keeps a decided row), so a change can only drop a company from the list, never add one',
    },
    why: decide,
  },
  {
    table: 'message_promotions', columns: ['result_object_id'],
    readBy: {
      br_lock_message_tasks: '(093): only locks the work item or decision whose id equals result_object_id, on ' +
        'channel rows that list the message being removed, until the removal commits; reads nothing back, and the app ' +
        'role can lock the rows it may update anyway',
      br_remove_message_promotions: '(093), run only by br_remove_message (the app has no EXECUTE): replaces ' +
        'the copied text of the work item or decision whose id equals result_object_id, on rows of the removed ' +
        'message\'s channel that list the message. Only a pending DM row can still change it (the policy and the ' +
        'trigger), and a DM row has no channel_id, so it never matches; a channel row is made accepted and never ' +
        'changes. The app role could INSERT an accepted row that names another object of its company (the API never ' +
        'does): a removal would then put the fixed label over that object\'s copied text, never other text',
    },
    why: decide + '; CHECK keeps result_object_id set exactly when accepted',
  },
] satisfies AppWritable[];
