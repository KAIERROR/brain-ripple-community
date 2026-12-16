// columns of takeovers (140) the API role may UPDATE. Rules and format: ../app-writable-check.ts.
// payment_bindings (140) has no UPDATE grant: written once with its card.
import type { AppWritable } from '../app-writable-check.ts';

export default [
  {
    table: 'takeovers', columns: ['state'],
    readBy: {
      br_stop_takeovers: 'picks takeovers WHERE state = waiting of finished tasks the caller may stop (their own, an ' +
        'agent they own, or the whole company as admin) and sets them to cancelled; a card its asker already answered ' +
        'is not waiting and is left alone',
      br_takeover_begin: 'cancels waiting cards of the tasks it just stopped, through br_stop_takeover_rows (106); a ' +
        'card its asker already answered is left alone',
    },
    why: 'policy takeover_update: USING and WITH CHECK tenant_id = br_tenant() AND origin_user_id = br_user(), so only ' +
      'the person who asked answers their own card; trigger br_takeover_guard lets state move once (waiting to done or ' +
      'cancelled before expires_at, to expired after it; to cancelled whenever once its task ended) and writes ' +
      'resolved_at and resolved_by itself; CHECK limits state; br_stop_takeovers and br_takeover_begin (definers) ' +
      'only end waiting cards of ended tasks',
  },
  {
    table: 'takeovers', columns: ['reopened_at'],
    readBy: {},
    why: 'same policy takeover_update as state: only the person who asked; trigger br_takeover_guard lets reopened_at ' +
      'be set once, after the card expired, always to the database\'s time; CHECK allows it only on an expired card',
  },
] satisfies AppWritable[];
