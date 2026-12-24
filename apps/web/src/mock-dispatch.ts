// Fake data for VITE_CHAT_MOCK only. The future HTTP adapter must use the server's candidate list and version checks.
import {
  dispatchCancel, dispatchCardDetail, dispatchReclaim, dispatchRedispatch, dispatchReturn, dispatchReview, dispatchSubmit, transferDecide,
  transferRequestCreate,
} from '@brain-ripple/contracts/dispatch';
import type { DispatchCardDetail, DispatchParty, DispatchStatus } from '@brain-ripple/contracts/dispatch';
import { taskRemovedLabel } from '@brain-ripple/contracts/dm';

import { ApiFailure } from './api.ts';
import { isSelfDispatch, maxDispatchFiles, maxRedoNote, sharesLocalContent, stoppedCardSentence } from './dispatch-api.ts';
import type { DispatchApi, DispatchChoice, DispatchOutcome, DispatchRollup, RollupLink } from './dispatch-api.ts';

const dispatcher: DispatchChoice = { party: { kind: 'agent', id: 'agt_demo_dispatch' }, name: '交付助理（專案主管）' };
const origin: DispatchChoice = { party: { kind: 'user', id: 'usr_demo_origin' }, name: '小安' };
const peer: DispatchChoice = { party: { kind: 'user', id: 'usr_demo_peer' }, name: '小林' };
const other: DispatchChoice = { party: { kind: 'user', id: 'usr_demo_other' }, name: '小陳' };
/** An Agent of the person signed in: the only kind of executor a card with their local content may go to. */
const ownAgent: DispatchChoice = { party: { kind: 'agent', id: 'agt_demo_own' }, name: '我的整理助理' };
const isOwn = (party: DispatchParty) => party.kind === 'agent' && party.id === ownAgent.party.id;
const archiveSpace = '「新版官網」專案知識空間';
const autoAcceptMs = 259_200_000;

export function createMockDispatch(me: { id: string; name: string }, rollupOwner = me.id): DispatchApi {
  const viewer: DispatchChoice = { party: { kind: 'user', id: me.id }, name: me.name };
  const at = new Date();
  const now = at.toISOString();
  const due = new Date(at.getTime() + 86_400_000).toISOString();
  const past = new Date(at.getTime() - 86_400_000).toISOString();
  const seeds: readonly [string, DispatchStatus, Partial<DispatchCardDetail>?][] = [
    ['整理訪談重點', 'pending', { parent: { hidden: false, work_item_id: 'wi_demo_parent', task_id: null } }],
    ['核對交付清單', 'in_progress'],
    ['更新專案資料', 'transfer_pending'],
    ['核准變更接手人', 'transfer_pending', { assignee: other.party, origin_user_id: me.id }],
    ['確認待派出的工作', 'needs_confirm', { assignee: peer.party, origin_user_id: me.id }],
    ['整理已過期限的訪談', 'in_progress', { due_at: past, overdue: true }],
    ['彙整上週的問題', 'submitted', { submitted_at: now, auto_accept_at: new Date(at.getTime() + 259_200_000).toISOString() }],
    ['複核舊版資料', 'returned'],
    ['檢查試用成果', 'done', { parent: { hidden: false, work_item_id: 'wi_demo_parent', task_id: null } }],
    // B17: stopped while a transfer was waiting; the request went with it.
    ['撤回已取消的工作', 'stopped', { events: [
      { id: 'dce_demo_stop_1', type: 'transfer_requested', actor: viewer.party, return_code: null, note: '小林比較熟這份資料。', occurred_at: now },
      { id: 'dce_demo_stop_2', type: 'stopped', actor: dispatcher.party, return_code: null, note: '小安取消了上層工作「整理使用者訪談」。', occurred_at: now },
    ] }],
    ['接手轉來的聯絡清單', 'pending', { transfer_count: 1 }],
    ['已交給小林的紀錄', 'pending', { transfer_count: 1, assignee: peer.party, handlers: [viewer.party, peer.party] }],
    ['處理已達轉交上限的工作', 'pending', { transfer_count: 3 }],
    ['等你驗收的訪談整理', 'submitted', { assignee: peer.party, origin_user_id: me.id, handlers: [peer.party], reviewer: viewer.party,
      parent: { hidden: false, work_item_id: 'wi_demo_parent', task_id: null }, submitted_at: now, auto_accept_at: new Date(at.getTime() + autoAcceptMs).toISOString() }],
    ['自己交給自己的筆記', 'in_progress', { dispatcher: viewer.party, origin_user_id: me.id }],
    ['過了三天的週報', 'submitted', { submitted_at: new Date(at.getTime() - autoAcceptMs - 3_600_000).toISOString(),
      auto_accept_at: new Date(at.getTime() - 3_600_000).toISOString() }],
    ['交付助理還在驗收的問卷', 'submitted', { assignee: peer.party, origin_user_id: me.id, handlers: [peer.party],
      submitted_at: now, auto_accept_at: new Date(at.getTime() + autoAcceptMs).toISOString() }],
    // Kept last so the outcome ids above stay put.
    ['自己提問也自己接手的工作', 'in_progress', { origin_user_id: me.id }],
    ['同事之間的派工', 'pending', { dispatcher: peer.party, assignee: other.party, origin_user_id: peer.party.id, handlers: [viewer.party, other.party] }],
    // B15: the upper task waits for an approval (see parentWaiting below).
    ['上層等核准時的資料整理', 'in_progress', { parent: { hidden: false, work_item_id: 'wi_demo_parent', task_id: null } }],
    // B16: the first action on this card fails once, so the preview can show 「再試一次」.
    ['示範：第一次操作會失敗', 'pending'],
    // B4: you dispatched it to 小林, who returned it; you pick who takes it next.
    ['小林退回的資料核對', 'returned', { dispatcher: viewer.party, assignee: peer.party, origin_user_id: me.id, handlers: [peer.party], events: [
      { id: 'dce_demo_return_1', type: 'returned', actor: peer.party, return_code: 'no_time', note: '這週都在客戶現場，排不出時間。', occurred_at: now },
    ] }],
    ['小林讀不到的報價整理', 'in_progress', { dispatcher: viewer.party, assignee: peer.party, origin_user_id: me.id, handlers: [peer.party],
      data_level: 'confidential', reclaimable: true }],
    // 收回 while a transfer waits: an Agent dispatched it, so after 收回 the Agent redispatches.
    ['轉交中也讀不到的合約摘要', 'transfer_pending', { assignee: peer.party, origin_user_id: me.id, handlers: [peer.party],
      data_level: 'confidential', reclaimable: true }],
    // A core member removed the output of the task that sent them out: the words are gone, the cards are not.
    [taskRemovedLabel, 'in_progress', { reason: taskRemovedLabel, expected_output: taskRemovedLabel }],
    [taskRemovedLabel, 'done', { reason: taskRemovedLabel, expected_output: taskRemovedLabel }],
    // 停止 Agent ends this card just before 確認派工 reaches the server, so the preview can show the refusal.
    ['示範：確認前已被停止', 'needs_confirm', { assignee: peer.party, origin_user_id: me.id }],
    // Results on it came from runs on the asker's local files; the asker is asked before it goes to someone else.
    ['含本機內容的報價比較', 'in_progress', { dispatcher: viewer.party, assignee: peer.party, origin_user_id: me.id, handlers: [peer.party],
      data_level: 'confidential', reclaimable: true, has_local_content: true, local_content_count: 2 }],
    // The same, but an Agent that is not the asker's own dispatched it: 收回 gives it back to that Agent, so it asks first.
    ['比對舊版合約的條文', 'in_progress', { assignee: peer.party, origin_user_id: me.id, handlers: [peer.party],
      data_level: 'confidential', reclaimable: true, has_local_content: true, local_content_count: 3 }],
  ];
  const waitingParent = new Set(['dsp_demo_19']);
  const failOnce = new Set(['dsp_demo_20']);
  const stopsFirst = new Set(['dsp_demo_26']);
  const outcomes = new Map<string, DispatchOutcome>([
    ['dsp_demo_6', { summary: '上週共 9 個問題，6 個已解決，3 個列成待辦。' }],
    ['dsp_demo_8', { summary: '試用成果正常，附上 3 張截圖。', archivedTo: archiveSpace }],
    // The dispatching Agent was unsure and asked the original asker (B12).
    ['dsp_demo_13', { summary: '12 則訪談整理成 5 個主題，附上原話出處。', askedOrigin: true }],
    ['dsp_demo_16', { summary: '問卷回收 42 份，整理成摘要。' }],
    ['dsp_demo_15', { summary: '本週進度與下週計畫。' }],
    ['dsp_demo_25', { summary: taskRemovedLabel, archivedTo: archiveSpace }],
  ]);
  const beforeTransfer = new Map<string, 'pending' | 'in_progress'>();
  const cards = new Map(seeds.map(([title, status, extra], index) => {
    const id = 'dsp_demo_' + String(index);
    if (status === 'transfer_pending') beforeTransfer.set(id, 'in_progress');
    const draft = dispatchCardDetail.parse({
      id, work_item_id: 'wi_demo_' + String(index), title, dispatcher: dispatcher.party, assignee: viewer.party,
      origin_user_id: origin.party.id, data_level: 'internal', reason: '你熟悉這次訪談的背景。',
      expected_output: '一份可以分享給專案同事的重點清單。', status, transfer_count: 0, auto: false,
      due_at: due, submitted_at: null, auto_accept_at: null, overdue: false, reclaimable: false,
      reviewer: status === 'submitted' ? extra?.dispatcher ?? dispatcher.party : null, redo_count: 0,
      accepted_by_kind: status === 'done' ? (extra?.dispatcher ?? dispatcher.party).kind : null, accepted_at: status === 'done' ? now : null,
      pending_transfer: status === 'transfer_pending' ? {
        id: 'dtr_demo_' + String(index), from: extra?.assignee ?? viewer.party, to: peer.party,
        reason: '這項工作跟小林正在做的整理有關。', status: 'pending',
        decided_by_kind: null, decided_at: null, created_at: now,
      } : null,
      version: 1, created_at: now, updated_at: now,
      parent: { hidden: true }, handlers: [viewer.party], events: [], transfers: [],
      ...extra,
    });
    return [id, draft] as const;
  }));
  let serial = 0;
  const forViewer = (card: DispatchCardDetail) =>
    card.assignee.id === me.id || card.origin_user_id === me.id || card.handlers.some(party => party.id === me.id);
  const get = (id: string) => {
    const card = cards.get(id);
    if (!card || !forViewer(card)) throw new ApiFailure(404);
    return card;
  };

  // 成果總整理 of 「整理使用者訪談」: one hidden child stands for a card the viewer is not a party to.
  let rollupNote: string | null = null;
  let rollupVersion = 1;
  const accepted = new Map<string, string>([['dsp_demo_8', past]]);
  const rollupOf = (workItemId: string): DispatchRollup => {
    if (workItemId !== 'wi_demo_parent') throw new ApiFailure(404);
    const links: RollupLink[] = [...cards.values()]
      .filter(card => card.status === 'done' && !card.parent.hidden && card.parent.work_item_id === workItemId)
      .map(card => ({ visible: true, card_id: card.id, work_item_id: card.work_item_id, title: card.title, status: card.status,
        accepted_at: accepted.get(card.id) ?? card.updated_at }));
    return { parent_work_item_id: workItemId, note: rollupNote, version: rollupVersion,
      links: [...links, { visible: false }], can_edit: rollupOwner === me.id };
  };

  const choices = (card: DispatchCardDetail) =>
    // The preview offers the signed-in person's own Agent on the card with local content only; other lists stay as they were.
    [peer, other, ...(card.has_local_content === true ? [ownAgent] : [])]
      .filter(choice => !card.handlers.some(party => party.id === choice.party.id));

  return {
    canAttach: true,
    ownAgent: isOwn,
    partyName: party => [viewer, dispatcher, origin, peer, other, ownAgent].find(choice =>
      choice.party.kind === party.kind && choice.party.id === party.id)?.name,
    parentTitle: id => id === 'wi_demo_parent' ? '整理使用者訪談' : undefined,
    outcome: id => outcomes.get(id),
    parentWaiting: id => waitingParent.has(id),
    rollup: id => Promise.resolve().then(() => rollupOf(id)),
    saveRollupNote: (id, expectedVersion, note) => Promise.resolve().then(() => {
      if (!rollupOf(id).can_edit) throw new ApiFailure(403);
      if (expectedVersion !== rollupVersion) throw new ApiFailure(409, undefined, 'CARD_CHANGED');
      if (note.length > 4000) throw new ApiFailure(400);
      rollupNote = note || null;
      rollupVersion += 1;
      return rollupOf(id);
    }),
    list: () => Promise.resolve().then(() => {
      // The server runs 3-day auto acceptance; the preview does it when the list is read.
      for (const card of cards.values()) {
        if (card.status !== 'submitted' || !card.auto_accept_at || Date.parse(card.auto_accept_at) > Date.now()) continue;
        cards.set(card.id, dispatchCardDetail.parse({ ...card, status: 'done', reviewer: null, accepted_by_kind: 'auto',
          accepted_at: new Date().toISOString(), version: card.version + 1, updated_at: new Date().toISOString() }));
        outcomes.set(card.id, { ...outcomes.get(card.id), autoAccepted: true, archivedTo: archiveSpace });
      }
      return [...cards.values()].filter(forViewer);
    }),
    candidates: id => Promise.resolve().then(() => choices(get(id))),
    act: (provided, command) => Promise.resolve().then(() => {
      const current = get(provided.id);
      if (provided.version !== current.version) throw new ApiFailure(409, undefined, 'CARD_CHANGED');
      if (failOnce.delete(current.id)) throw new ApiFailure(503);
      if (command.type === 'confirm' && stopsFirst.delete(current.id)) {
        // What a stop leaves behind (migration 185), and the answer of dispatch-routes.ts to a 確認 after it.
        const stoppedAt = new Date().toISOString();
        cards.set(current.id, dispatchCardDetail.parse({ ...current, status: 'stopped', version: current.version + 1, updated_at: stoppedAt,
          events: [...current.events, { id: 'dce_demo_' + String(++serial), type: 'stopped', actor: viewer.party, return_code: null,
            note: '停止 Agent 時，這張卡還沒開工，已一起停止。', occurred_at: stoppedAt }] }));
        throw new ApiFailure(409, undefined, 'NOT_ALLOWED_NOW',
          { error: { code: 'NOT_ALLOWED_NOW', message: stoppedCardSentence, retryable: false } });
      }
      const executor = current.assignee.kind === 'user' && current.assignee.id === me.id;
      // dispatch-routes.ts: a person dispatcher decides; with an Agent dispatcher the asker does (even when also the executor).
      const supervisor = current.dispatcher.kind === 'user' ? current.dispatcher.id === me.id : current.origin_user_id === me.id;
      const self = isSelfDispatch(current, me.id);
      const reviewer = current.dispatcher.kind === 'user' ? current.dispatcher.id === me.id
        : !!outcomes.get(current.id)?.askedOrigin && current.origin_user_id === me.id;
      const ongoing = current.status === 'pending' || current.status === 'in_progress';
      const transfer = current.pending_transfer;
      const restore = beforeTransfer.get(current.id) ?? 'pending';
      const received = new Date().toISOString();
      let patch: Partial<DispatchCardDetail>;
      switch (command.type) {
        case 'accept':
          if (!executor || current.status !== 'pending') throw new ApiFailure(403);
          patch = { status: 'in_progress' };
          break;
        case 'return': {
          if (!executor || !ongoing) throw new ApiFailure(403);
          const body = dispatchReturn.parse({ expected_version: current.version, return_code: command.code, reason: command.reason });
          patch = { status: 'returned', overdue: false, pending_transfer: null, events: [...current.events, {
            id: 'dce_demo_' + String(++serial), type: 'returned', actor: viewer.party,
            return_code: body.return_code, note: body.reason, occurred_at: received,
          }] };
          break;
        }
        case 'transfer': {
          if (!executor || !ongoing || current.transfer_count >= 3) throw new ApiFailure(403);
          const body = transferRequestCreate.parse({ expected_version: current.version, to: command.to, reason: command.reason });
          if (!choices(current).some(choice => choice.party.id === body.to.id)) throw new ApiFailure(403);
          beforeTransfer.set(current.id, current.status === 'pending' ? 'pending' : 'in_progress');
          patch = { status: 'transfer_pending', pending_transfer: {
            id: 'dtr_demo_' + String(++serial), from: viewer.party, to: body.to, reason: body.reason,
            status: 'pending', decided_at: null, decided_by_kind: null, created_at: received,
          } };
          break;
        }
        case 'withdraw':
          if (!executor || current.status !== 'transfer_pending' || transfer?.from.id !== me.id) throw new ApiFailure(403);
          patch = { status: restore, pending_transfer: null };
          break;
        case 'decide': {
          if (!supervisor || current.status !== 'transfer_pending' || !transfer || transfer.to.id === me.id) throw new ApiFailure(403);
          const body = transferDecide.parse({ expected_version: current.version, approve: command.approve, note: command.note });
          if (!body.approve && !body.note) throw new ApiFailure(422);
          patch = body.approve
            ? { status: 'pending', assignee: transfer.to, handlers: [...current.handlers, transfer.to], transfer_count: current.transfer_count + 1 }
            : { status: restore, events: [...current.events, {
              id: 'dce_demo_' + String(++serial), type: 'transfer_rejected', actor: viewer.party,
              return_code: null, note: body.note ?? null, occurred_at: received,
            }] };
          patch.pending_transfer = null;
          break;
        }
        case 'submit':
        case 'complete': {
          if (!executor || current.status !== 'in_progress' || self !== (command.type === 'complete')) throw new ApiFailure(403);
          const body = dispatchSubmit.parse({ expected_version: current.version, summary: command.summary });
          if ((command.files?.length ?? 0) > maxDispatchFiles) throw new ApiFailure(400);
          const files = command.files?.length ? { files: [...command.files] } : {};
          if (command.type === 'complete') {
            patch = { status: 'done', overdue: false, accepted_by_kind: 'self', accepted_at: received };
            outcomes.set(current.id, { summary: body.summary, archivedTo: archiveSpace, ...files });
          } else {
            patch = { status: 'submitted', overdue: false, submitted_at: received, reviewer: current.dispatcher,
              auto_accept_at: new Date(Date.parse(received) + autoAcceptMs).toISOString(), events: [...current.events, {
                id: 'dce_demo_' + String(++serial), type: 'submitted', actor: viewer.party,
                return_code: null, note: body.summary, occurred_at: received,
              }] };
            outcomes.set(current.id, { summary: body.summary, ...files });
          }
          break;
        }
        case 'redispatch': {
          // dispatch-routes.ts: only the person who dispatched; an Agent dispatcher goes through its Bridge.
          const asked = current.dispatcher.kind === 'user' && current.dispatcher.id === me.id;
          if (!asked || current.status !== 'returned') throw new ApiFailure(403);
          const body = dispatchRedispatch.parse({ expected_version: current.version, to: command.to });
          if (current.events.some(event => event.type === 'returned' && event.actor.kind !== 'system' && event.actor.id === body.to.id)) {
            throw new ApiFailure(409, undefined, 'RETURNED_BY_TARGET');
          }
          if (!choices(current).some(choice => choice.party.id === body.to.id)) throw new ApiFailure(403);
          // dispatch-routes.ts passOn: local content goes on only to the asker or their own Agents.
          if (sharesLocalContent(current, me.id, body.to, { ownAgent: isOwn })) throw new ApiFailure(422, undefined, 'CARD_WORDS_LIMITED');
          // Not a transfer: transfer_count stays; the new executor starts at 待回應.
          patch = { status: 'pending', assignee: body.to, handlers: [...current.handlers, body.to], events: [...current.events, {
            id: 'dce_demo_' + String(++serial), type: 'redispatched', actor: viewer.party,
            return_code: null, note: null, occurred_at: received,
          }] };
          break;
        }
        case 'review': {
          if (!reviewer || executor) throw new ApiFailure(403);
          if (current.status !== 'submitted') throw new ApiFailure(409, undefined, 'NOT_SUBMITTED');
          const note = command.note.trim();
          if (!command.accept && !note) throw new ApiFailure(422);
          if (note.length > maxRedoNote) throw new ApiFailure(400);
          const body = dispatchReview.parse({ expected_version: current.version, accept: command.accept, note: note || undefined });
          const kept = outcomes.get(current.id) ?? {};
          if (body.accept) {
            patch = { status: 'done', reviewer: null, accepted_by_kind: 'user', accepted_at: received };
            outcomes.set(current.id, { ...kept, archivedTo: archiveSpace });
            accepted.set(current.id, received);
          } else {
            patch = { status: 'in_progress', submitted_at: null, auto_accept_at: null, reviewer: null, redo_count: current.redo_count + 1 };
            outcomes.set(current.id, { ...kept, redoNote: body.note ?? '', redoCount: (kept.redoCount ?? 0) + 1, askedOrigin: false });
          }
          break;
        }
        case 'confirm':
          if (!supervisor || current.status !== 'needs_confirm') throw new ApiFailure(403);
          patch = { status: 'pending', auto: false };
          break;
        case 'reclaim': {
          // dispatch-routes.ts reclaim: the asker only (403); 409 while the executor still reads the level.
          if (current.origin_user_id !== me.id) throw new ApiFailure(403);
          if (!ongoing && current.status !== 'transfer_pending') throw new ApiFailure(409, undefined, 'NOT_ALLOWED_NOW');
          if (!current.reclaimable) throw new ApiFailure(409, undefined, 'NOT_ALLOWED_NOW');
          const body = dispatchReclaim.parse({ expected_version: current.version, share_local_content: command.shareLocal });
          if (!body.share_local_content && sharesLocalContent(current, me.id, current.dispatcher, { ownAgent: isOwn })) {
            throw new ApiFailure(409, undefined, 'LOCAL_CONTENT_CONFIRM');
          }
          const withdrawn = current.status === 'transfer_pending' ? [{
            id: 'dce_demo_' + String(++serial), type: 'transfer_withdrawn' as const, actor: viewer.party,
            return_code: null, note: null, occurred_at: received,
          }] : [];
          patch = { status: 'returned', reclaimable: false, overdue: false, pending_transfer: null, events: [...current.events, ...withdrawn, {
            id: 'dce_demo_' + String(++serial), type: 'returned', actor: viewer.party,
            return_code: 'no_access', note: null, occurred_at: received,
          }] };
          break;
        }
        case 'cancel': {
          const mayStop = current.origin_user_id === me.id || (current.dispatcher.kind === 'user' && current.dispatcher.id === me.id);
          if (executor || !mayStop) throw new ApiFailure(403);
          if (current.status === 'done' || current.status === 'stopped') throw new ApiFailure(409, undefined, 'NOT_ALLOWED_NOW');
          const body = dispatchCancel.parse({ expected_version: current.version, reason: command.reason });
          patch = { status: 'stopped', overdue: false, reclaimable: false, pending_transfer: null, events: [...current.events, {
            id: 'dce_demo_' + String(++serial), type: 'stopped', actor: viewer.party,
            return_code: null, note: body.reason, occurred_at: received,
          }] };
          break;
        }
      }
      const record = dispatchCardDetail.parse({ ...current, ...patch, version: current.version + 1, updated_at: received });
      cards.set(record.id, record);
      return record;
    }),
  };
}
