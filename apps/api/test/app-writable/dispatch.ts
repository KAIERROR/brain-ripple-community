import type { AppWritable } from '../app-writable-check.ts';

// policy dispatch_card_change (USING and WITH CHECK tenant_id = br_tenant() AND br_dispatch_party(tenant_id, id)): only a
// party of the card changes it, and it stays in its company. Trigger dispatch_cards_guard (br_dispatch_card_guard) is the
// second line: the state machine of packages/contracts/src/dispatch.ts, a new executor only through an approved transfer
// (count +1, at most 3) or a new dispatch of a returned card, never someone who handled it, same company; it rebuilds
// handler_ids, returned_by, status_before_request, submitted_at, auto_accept_at, version and updated_at from the stored row.
const card = 'policy dispatch_card_change (USING and WITH CHECK tenant_id = br_tenant() AND br_dispatch_party(tenant_id, id)); ' +
  'trigger dispatch_cards_guard';
const notifyParty = 'through plain helper br_dispatch_party_of, br_dispatch_party word for word for a given ' +
  'person (test s5b1-04-notifications compares the two): ';
const overdue = 'who is owed an overdue reminder (ids only, to the system job; br_notify_system checks the ' +
  'recipient again through br_dispatch_party_of): ';
const acceptedPeople = 'who hears that the 72-hour job accepted the card (ids only, to the system job; ' +
  'br_notify_system checks each recipient again through br_dispatch_party_of): ';
const review = card + '; trigger dispatch_cards_review_guard';
// A card that waited for its asker's confirmation and was stopped before it (migration 202): auto, from the guard, plus a
// 'needs_confirm' event, which nobody deletes.
const unconfirmed = 'a stopped card that is still auto and has a needs_confirm event was stopped before its asker ' +
  'confirmed it, and is the asker\'s alone. Only the asker\'s confirmation clears auto (trigger dispatch_cards_guard), so a ' +
  'party cannot set it to show such a card; clearing it is that confirmation, refused once the card is stopped';
const autoAccept = 'br_dispatch_auto_accept (the 72-hour job, system session only) locks the card and reads ' +
  'status = submitted and auto_accept_at <= the server clock, then writes done, accepted_by_kind auto, clears the reviewer, ' +
  'version + 1 and updated_at itself';
const rollup = 'policy dispatch_rollup_change (USING and WITH CHECK tenant_id = br_tenant() AND ' +
  'br_dispatch_rollup_reader(parent_work_item_id)); trigger dispatch_rollups_guard: only the parent work item\'s owner or ' +
  'a dispatcher of one of its child cards writes the note, as themselves (an Agent through its owner or the asker), only ' +
  'while that person is inner or core (br_read_rank), and the row names a writer after each such write; ' +
  'version and updated_at come from the stored row and the server clock; a definer only replaces a removed note';
const capCount = 'br_dispatch_cap_hit counts the asker\'s own automatic cards (auto AND status <> needs_confirm) of today ' +
  '(Asia/Taipei), this hour and per assignee, and the task of each Agent they were sent on to. A stopped card that has a ' +
  'needs_confirm record and no created one is left out: it waited and was never released. One sent when it was made keeps its ' +
  'created record, so it counts; one its asker confirmed is not auto. It answers only for the session\'s own user ' +
  '(p_origin = br_user()), so a change can only alter the caller\'s own count';

const cardTask = 'br_dispatch_task_guard lets a card\'s task be made only for the Agent that holds the card, for its ' +
  'asker, while it is pending or was sent back (br_dispatch_task_next); it can only refuse, and sets the task\'s own created_at';
const cardDue = 'br_dispatch_task_due names the Agent to open a task for, the tasks to stop and what to tell, to the card\'s own ' +
  'asker (br_user()) or the company\'s sweep; dispatch-tasks.ts asks the permission service before it opens one';

const reclaimable = 'br_dispatch_reclaimable answers only the card\'s own asker (origin_user_id = br_user(), ' +
  'anyone else gets false), and a yes only lets that asker take the card back to returned';

const confirmOwner = 'br_dispatch_confirm_owner, the trigger that hands a confirmed card\'s work item to its executor ' +
  '(or the Agent\'s owner), only from the asker. It runs only on needs_confirm to pending, after the guard: only the asker ' +
  'confirms, and the executor is the one the card was made with';
const clears = 'a core member removes a task\'s output (through plain helper br_clear_task_copies, 169): ';
const onlyClears = clears + 'it replaces words on cards that task sent out or wrote on, and never reads or writes this column. ';
const stopWaiting = 'br_stop_waiting_card_batch, a core member\'s stop: it locks the waiting cards of the stop\'s scope in id ' +
  'order and stops the ones that would start by themselves (asker\'s confirmation, or an Agent that would get a task now), ' +
  'one batch a call, and writes stopped as the table owner; after a full batch it only says whether another card of that ' +
  'scope, by its status, asker and executor, may be left; ';
// The function the server of the version before calls, kept as it was.
const stopWaitingAll = 'br_stop_waiting_cards, a core member\'s stop: it locks the waiting cards of the stop\'s scope and ' +
  'stops the ones that would start by themselves (asker\'s confirmation, or an Agent that would get a task now), then ' +
  'writes stopped as the table owner; ';

export default [
  {
    table: 'dispatch_cards', columns: ['handler_ids'],
    readBy: {
      br_dispatch_party: 'who is a party: anyone in handler_ids (or the owner of an Agent in it). Trigger dispatch_cards_guard ' +
        'ignores what the app writes: it keeps the stored list and appends the new executor only on an approved transfer ' +
        'or a new dispatch of a returned card, so nobody adds themselves to read a card',
      br_dispatch_cap_hit: capCount + '. The first handler is the executor the card was made for; the guard keeps it',
      br_notify: notifyParty + 'who may notify and be notified about a card; the guard keeps the stored list, so nobody ' +
        'adds themselves to be notified',
      br_notify_system: notifyParty + 'who gets an overdue reminder; the guard keeps the stored list as above',
      br_dispatch_overdue: overdue + 'the executor is owed a reminder only while \'user:\' || assignee_id is in handler_ids ' +
        '(a party as a handler); the guard keeps the stored list as above, so nobody adds themselves to be reminded',
      br_dispatch_auto_accepted_people: acceptedPeople + 'only parties (br_dispatch_party_of); the guard keeps the stored ' +
        'list as above, so nobody adds themselves to be told',
      br_remove_task_output: clears + 'the Agents in it, only to compute the request ids of the notices that quote the card\'s ' +
        'title, in the asker\'s own messages. The guard keeps the stored list, so no other notice is found',
    },
    why: card + ': handler_ids is rebuilt from OLD on every app write',
  },
  {
    table: 'dispatch_cards', columns: ['status'],
    readBy: {
      br_dispatch_cap_hit: capCount + '. The guard allows only the transitions of dispatchTransitions: nothing goes back to ' +
        'needs_confirm, so an automatic card cannot leave the count by its status',
      br_dispatch_party: 'a handler is a party only once the card left needs_confirm for pending, not when it was ' +
        'stopped from there (see dispatch_cards.auto); the guard never lets a card go back to needs_confirm or leave ' +
        'stopped, and only the asker confirms it',
      br_dispatch_archive: 'archives only a card whose status is done and accepted_at is in this transaction; ' +
        'done comes only from submitted through the current reviewer (review guard) or the job, and a done card never ' +
        'moves again (done: [] in the transition table)',
      br_dispatch_auto_accept: autoAccept + '; a card the app moved out of submitted (accept, redo, stop) is skipped',
      br_dispatch_auto_accept_due: 'lists the company\'s submitted cards whose auto_accept_at has passed, for the ' +
        'job only (no user); br_dispatch_auto_accept checks each again under the row lock',
      br_dispatch_withdraw_on_close: 'The trigger runs only after an authorized status transition to stopped or done',
      br_dispatch_reclaimable: reclaimable + '. It answers true only while the card is pending, in progress or ' +
        'transfer_pending; the guard allows only the transitions of dispatchTransitions',
      br_dispatch_reclaim_withdraw: 'acts only when br_dispatch_reclaimable holds for the caller (the asker) and ' +
        'the card is transfer_pending, which only its executor sets (trigger dispatch_cards_mover_guard); it then only ' +
        'withdraws that card\'s pending request',
      br_dispatch_task_guard: cardTask,
      br_dispatch_task_due: cardDue + '. The guard allows only the transitions of dispatchTransitions',
      br_remove_task_output: onlyClears + 'It only names agent_tasks.status and staff_plans.status',
      br_notify: notifyParty + 'the same needs_confirm and stopped-before-confirmation rule as br_dispatch_party',
      br_notify_system: notifyParty + 'the same needs_confirm and stopped-before-confirmation rule as ' +
        'br_dispatch_party; an automatic ' +
        'acceptance is told only about a done card with accepted_by_kind auto, which only the job writes',
      br_dispatch_auto_accepted_people: acceptedPeople + 'only a done card with accepted_by_kind auto, which only the job ' +
        'writes, and a done card never moves again',
      br_dispatch_overdue: overdue + 'only cards in pending, in_progress or transfer_pending are owed reminders; the guard ' +
        'allows only the transitions of dispatchTransitions, so a party moves a card in or out of that set only the way ' +
        'the buttons do, and a reminder goes only to the card\'s own parties',
      br_stop_waiting_card_batch: stopWaiting + 'it picks cards by status. The guard allows only the transitions of ' +
        'dispatchTransitions, so a party can only move a card the way the buttons do; it also names agent_tasks.status',
      br_stop_waiting_cards: stopWaitingAll + 'it picks cards by status. The guard allows only the transitions of ' +
        'dispatchTransitions, so a party can only move a card the way the buttons do; it also names agent_tasks.status',
    },
    why: review + ': status follows the transition table; submitted → done or in_progress only by the current reviewer',
  },
  ...(['accepted_at', 'accepted_by_id', 'accepted_by_kind'] as const).map((column) => ({
    table: 'dispatch_cards', columns: [column],
    readBy: {
      br_dispatch_archive: 'copies the card\'s acceptance into dispatch_results and needs accepted_at in this ' +
        'transaction. The review guard ignores what the app writes: it keeps the stored values and sets them only on ' +
        'submitted → done (the current reviewer, as checked) or on a card to oneself (self, the asker); the app cannot ' +
        'write auto',
      br_dispatch_auto_accept: autoAccept + '; it writes ' + column + ', never reads it',
      ...(column === 'accepted_by_kind' && {
        br_notify_system: 'tells of an automatic acceptance only when accepted_by_kind is auto; the review guard ' +
          'refuses auto from the app, so only the job\'s acceptance is told as one',
        br_dispatch_auto_accepted_people: acceptedPeople + 'only when accepted_by_kind is auto, refused from the app as above',
      }),
    },
    why: review + ': accepted_* come from the stored row and the server clock; CHECKs keep them NULL unless done',
  })),
  ...(['review_asked_origin_at', 'reviewer_id', 'reviewer_kind'] as const).map((column) => ({
    table: 'dispatch_cards', columns: [column],
    readBy: { br_dispatch_auto_accept: autoAccept + '; it only clears ' + column },
    why: review + ': the reviewer is set on submit, moved only from the dispatching Agent to the asker (by them) and ' +
      'cleared off submitted; CHECKs: a reviewer exactly while submitted, never the executor',
  })),
  {
    table: 'dispatch_cards', columns: ['auto'],
    readBy: {
      br_dispatch_cap_hit: capCount + '. The guard lets auto change only from true to false when the asker confirms a ' +
        'needs_confirm card (which is not counted either way)',
      br_dispatch_party: unconfirmed,
      br_dispatch_auto_accept: 'only mentions the word auto (accepted_by_kind = \'auto\', auto_accept_at); ' +
        'never reads dispatch_cards.auto',
      br_notify: notifyParty + unconfirmed,
      br_notify_system: notifyParty + unconfirmed + '. Its own words name accepted_by_kind = \'auto\' only',
      br_dispatch_auto_accepted_people: acceptedPeople + unconfirmed + '. Its own words name accepted_by_kind = ' +
        '\'auto\' only',
    },
    why: card + ': auto changes only on the asker\'s confirmation',
  },
  {
    table: 'dispatch_cards', columns: ['assignee_kind'],
    readBy: {
      br_dispatch_task_guard: cardTask,
      br_dispatch_task_due: cardDue + '. The guard changes the executor only on an approved transfer or a new dispatch',
      br_dispatch_overdue: overdue + 'the executor is reminded only when a person (assignee_kind = \'user\') and still in ' +
        'handler_ids; the guard changes the executor only on an approved transfer or a new dispatch, same company',
      br_dispatch_auto_accepted_people: acceptedPeople + 'the executor only when a person; the guard changes the executor ' +
        'only on an approved transfer or a new dispatch, and a done card allows neither',
      br_dispatch_reclaimable: reclaimable + '. It names whose level is checked (a person, or an Agent by its position or ' +
        'its owner); the guard changes the executor only on an approved transfer or a new dispatch',
      br_dispatch_confirm_owner: confirmOwner,
      br_stop_waiting_card_batch: stopWaiting + 'an Agent\'s card is in scope when the caller owns that Agent. The guard ' +
        'changes the executor only on an approved transfer or a new dispatch, same company',
      br_stop_waiting_cards: stopWaitingAll + 'an Agent\'s card is in scope when the caller owns that Agent. The guard ' +
        'changes the executor only on an approved transfer or a new dispatch, same company',
    },
    why: card + ': a new executor only through a transfer or a new dispatch, same company, never a previous handler',
  },
  {
    table: 'dispatch_cards', columns: ['assignee_id'],
    readBy: {
      br_dispatch_task_guard: cardTask,
      br_dispatch_task_due: cardDue + '. The guard changes the executor only on an approved transfer or a new dispatch',
      br_dispatch_overdue: overdue + 'the executor named here is reminded only while \'user:\' || assignee_id is in ' +
        'handler_ids, a member, and reads the level; the guard changes the executor only on an approved transfer or a new ' +
        'dispatch, same company, never a previous handler',
      br_dispatch_auto_accepted_people: acceptedPeople + 'the executor named here, while a member and a party; the guard ' +
        'changes the executor only on an approved transfer or a new dispatch, and a done card allows neither',
      br_dispatch_reclaimable: reclaimable + '. It names whose level is checked (a person, or an Agent by its position or ' +
        'its owner); the guard changes the executor only on an approved transfer or a new dispatch',
      br_dispatch_confirm_owner: confirmOwner,
      br_stop_waiting_card_batch: stopWaiting + 'an Agent\'s card is in scope when the caller owns that Agent. The guard ' +
        'changes the executor only on an approved transfer or a new dispatch, same company',
      br_stop_waiting_cards: stopWaitingAll + 'an Agent\'s card is in scope when the caller owns that Agent. The guard ' +
        'changes the executor only on an approved transfer or a new dispatch, same company',
    },
    why: card + ': a new executor only through a transfer or a new dispatch, same company, never a previous handler',
  },
  ...['decided_at', 'decided_by_id', 'decided_by_kind', 'status'].map((column) => ({
    table: 'dispatch_transfer_requests', columns: [column],
    readBy: {
      br_dispatch_withdraw_on_close: 'After a card closes, the trigger withdraws its pending request, ' +
        'sets the database timestamp and clears the decision actor',
      br_dispatch_reclaim_withdraw: 'when the asker reclaims a card waiting on a transfer, withdraws its request ' +
        'still pending (WHERE status = pending), sets the database timestamp and clears the decision actor; it decides ' +
        'nothing from these columns',
      ...(column === 'status' && { br_remove_task_output: onlyClears + 'A request of that Agent loses its reason whatever its status',
        br_stop_waiting_card_batch: stopWaiting + 'it only reports whether the card\'s pending request was withdrawn by ' +
          'trigger dispatch_cards_withdraw_on_close; it decides nothing from this column',
        br_stop_waiting_cards: stopWaitingAll + 'it only reports whether the card\'s pending request was withdrawn by ' +
          'trigger dispatch_cards_withdraw_on_close; it decides nothing from this column' }),
    },
    why: 'policy dispatch_transfer_change (USING and WITH CHECK tenant_id = br_tenant() AND br_dispatch_party(tenant_id, ' +
      'card_id)); trigger dispatch_transfer_requests_guard: decided or withdrawn once, the request text never changes, ' +
      'decided_at is the server clock and a person decides as themselves',
  })),
  {
    table: 'dispatch_cards', columns: ['auto_accept_at'],
    readBy: {
      br_dispatch_auto_accept: autoAccept + '. dispatch_cards_guard sets auto_accept_at from the server clock on submit ' +
        '(submitted_at + 72 hours, a CHECK) and keeps it otherwise, so the app cannot bring the time forward',
      br_dispatch_auto_accept_due: 'lists cards by auto_accept_at, which only the guard sets (as above)',
    },
    why: card + ': auto_accept_at is the server clock + 72 hours on submit, kept otherwise, cleared on a redo',
  },
  ...(['updated_at', 'version'] as const).map((column) => ({
    table: 'dispatch_cards', columns: [column],
    readBy: {
      br_dispatch_auto_accept: autoAccept + '; it writes ' + column + ' from the locked row and the clock, never trusts it',
      ...(column === 'updated_at' && { br_dispatch_task_due: cardDue + '. It only orders the cards, newest change first',
        br_dispatch_task_guard: cardTask + '; br_dispatch_task_next names only agent_tasks.updated_at, not this column',
        br_remove_task_output: onlyClears + 'It only names agent_tasks.updated_at and dispatch_rollups.updated_at' }),
      br_stop_waiting_card_batch: stopWaiting + 'it writes ' + column + ' from the locked row and the clock, never reads it to ' +
        'decide' + (column === 'updated_at' ? '; br_dispatch_task_next names only agent_tasks.updated_at' : ''),
      br_stop_waiting_cards: stopWaitingAll + 'it writes ' + column + ' from the locked row and the clock, never reads it to ' +
        'decide' + (column === 'updated_at' ? '; br_dispatch_task_next names only agent_tasks.updated_at' : ''),
    },
    why: card + ': version and updated_at are set by the trigger from the stored row and the server clock',
  })),
  {
    table: 'dispatch_cards', columns: ['redo_count'],
    readBy: {
      br_dispatch_task_due: cardDue + '. Through br_dispatch_task_next: from the fourth time an Agent sends the work back no ' +
        'task is opened, and the asker is told',
      br_dispatch_task_guard: cardTask + '. Through br_dispatch_task_next, the same limit',
      br_stop_waiting_card_batch: stopWaiting + 'through br_dispatch_task_next (and its copy for a transfer), the same limit: a ' +
        'card an Agent sent back a fourth time would not start, so it is left as it is',
      br_stop_waiting_cards: stopWaitingAll + 'through br_dispatch_task_next (and its copy for a transfer), the same limit: a ' +
        'card an Agent sent back a fourth time would not start, so it is left as it is',
      br_remove_task_output: clears + 'how many request ids of notices to compute (one per time the work was sent back); the ' +
        'guard counts it, at most one more on a redo',
    },
    why: review + ': redo_count is OLD + 1 on a redo with a reason event, kept otherwise (a CHECK keeps it at least 0)',
  },
  {
    table: 'dispatch_rollups', columns: ['note'],
    readBy: {
      br_dispatch_archive: 'only names dispatch_card_events.note (the last submission\'s summary); it inserts an ' +
        'empty rollup and never reads dispatch_rollups.note',
      br_remove_task_output: clears + 'replaces a note with the label when that task\'s Agent wrote it; a note is never copied',
    },
    why: rollup,
  },
  ...(['note_by_id', 'note_by_kind'] as const).map((column) => ({
    table: 'dispatch_rollups', columns: [column],
    readBy: {
      br_remove_task_output: clears + 'whether that task\'s Agent wrote the note. The guard takes the author from who is signed ' +
        'in, so nobody puts their note under another name to keep it, or another\'s under the Agent\'s to clear it',
    },
    why: rollup,
  })),
  {
    table: 'dispatch_rollups', columns: ['updated_at'],
    readBy: {
      br_remove_task_output: clears + 'when some events may no longer say which parent the task wrote on, whether the Agent\'s note ' +
        'dates from the time the task ran. The guard sets it from the server clock',
    },
    why: rollup,
  },
  {
    table: 'dispatch_cards', columns: ['status_before_request'],
    readBy: {
      br_stop_waiting_card_batch: stopWaiting + 'a card waiting for a transfer decision stops when it would start on going back ' +
        'to this status; it then clears it. The trigger sets it from the stored status on a transfer request only',
      br_stop_waiting_cards: stopWaitingAll + 'a card waiting for a transfer decision stops when it would start on going back ' +
        'to this status; it then clears it. The trigger sets it from the stored status on a transfer request only',
    },
    why: card + ': status_before_request is set by the trigger from the stored row on a transfer request and cleared when ' +
      'the request is decided or withdrawn',
  },
  {
    table: 'dispatch_cards',
    columns: ['returned_by', 'submitted_at', 'transfer_count'],
    readBy: {},
    why: card + ': returned_by and submitted_at are set by the ' +
      'trigger from the stored row and the server clock; transfer_count moves only by one with an approved transfer and a ' +
      'CHECK keeps it at most 3; no definer trusts these columns',
  },
  { table: 'dispatch_rollups', columns: ['version'], readBy: {}, why: rollup },
] satisfies AppWritable[];
