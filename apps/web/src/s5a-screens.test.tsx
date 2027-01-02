import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { hiddenAgentId } from '@brain-ripple/contracts/a2a';
import type { Approval, DecisionCard } from '@brain-ripple/contracts/a2a';
import type { Agent } from '@brain-ripple/contracts/agents';
import { scheduleRecord } from '@brain-ripple/contracts/schedules';
import { skillRefusalMessages } from '@brain-ripple/contracts/skills';

import { InlineDecision } from './agent-thread/inline-decision.tsx';
import { ApiFailure } from './api.ts';
import { ApprovalCardView } from './cards/approval-card.tsx';
import {
  approvalActions, canAnswerDecisionCard, canSeeSteps, decisionCardState, decisionSendLabel, decisionTimeoutWords, hiddenAgentNotice, stepNow,
  timeLeft,
  taskAlreadyEnded, taskEndedNotice,
} from './cards/card-rules.ts';
import { DecisionCardView, limitedNoticeWords } from './cards/decision-card.tsx';
import { applyInboxEvent } from './cards/use-inbox.ts';
import { shownDecisions } from './decisions-views.tsx';
import { errorMessage, myOwnAgents, needsMeCount } from './home.tsx';
import { createMockS5aLists } from './mock-s5a.ts';
import { parseRoute, routeHash } from './route.ts';
import { skillRefusalText } from './s5a-api.ts';
import type { DecisionView } from './s5a-api.ts';
import { scheduleStateWords } from './schedule-words.ts';
import { cronFor, cronWords, lastRunWords, resumeWords, schedulableAgents, testRunFailure, tokenOnce } from './schedules-views.tsx';
import { initialInstall, installableAgents, skillMarkdown, skillPreview } from './skills-views.tsx';

const me = 'usr_alice';
const now = Date.parse('2026-12-05T02:00:00Z');
const hour = 3600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const noop = () => Promise.resolve();

const card = (extra: Partial<DecisionCard> = {}): DecisionCard => ({
  id: 'dcc_1', task_id: 'tsk_1', agent_id: 'agt_mine', origin_user_id: me, question: '報告要用哪個版本？',
  options: [
    { id: 'short', label: '一頁摘要', detail: '' }, { id: 'full', label: '完整報告', detail: '含附錄' },
    { id: 'slides', label: '簡報', detail: '' }, { id: 'none', label: '先不要', detail: '' },
  ],
  recommended: { option_id: 'short', reason: '你上次選一頁版。' }, risk: '完整報告要多花一天。', on_timeout: 'stay',
  status: 'pending', answer: null, answered_at: null, due_at: iso(now + 3 * hour), created_at: iso(now - hour), ...extra,
});
const approval = (extra: Partial<Approval> = {}): Approval => ({
  id: 'apr_1', tenant_id: 'tnt_x', task_id: 'tsk_1', agent_id: 'agt_mine', origin_user_id: me, action: '對外寄出郵件',
  detail: '寄給客戶：本週進度。', status: 'pending', decided_by: null, decided_at: null, created_at: iso(now - hour),
  expires_at: iso(now + hour), ...extra,
});
const agent = (id: string, kind: Agent['kind'], owner: string, extra: Partial<Agent> = {}): Agent => ({
  id, tenant_id: 'tnt_x', kind, name: id, avatar: null, title: null, owner_id: owner, runtime: 'bridge', model: { engine: 'claude', model: '' },
  scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: id, skills: [], examples: [] },
  home_channel_id: null, status: 'idle', template_id: null, created_at: iso(now), updated_at: iso(now), my_use: 'approve', ...extra,
});

// Tokens the chat would turn into links and names, a line break, and two spaces in a row.
const asWritten = '先看 [[kb:kbd_a#一|週報]]，再看 [[drive:1AbC|預算]]，交給 @[小明](usr_bob)\n網址 https://example.test/a  b';
const markedNote = '這張卡有看不見或會改變文字方向的字，已在原處標成 U+ 開頭的代號。';

describe('decision card states', () => {
  test('pending until due, then expired; answered and stopped as given', () => {
    expect(decisionCardState(card(), now)).toBe('pending');
    expect(decisionCardState(card({ due_at: iso(now - 1) }), now)).toBe('expired');
    expect(decisionCardState(card({ status: 'answered', answer: { option_id: 'full', note: '' } }), now)).toBe('answered');
    expect(decisionCardState(card({ status: 'stopped' }), now)).toBe('stopped');
  });

  test('only the original asker answers, and only while pending', () => {
    expect(canAnswerDecisionCard(card(), me, now)).toBe(true);
    expect(canAnswerDecisionCard(card(), 'usr_bob', now)).toBe(false);
    expect(canAnswerDecisionCard(card({ due_at: iso(now - 1) }), me, now)).toBe(false);
  });

  test('nothing is picked at first: the send button names the picked option only', () => {
    expect(decisionSendLabel(card(), undefined)).toBe('先選一個選項');
    expect(decisionSendLabel(card(), 'full')).toBe('選「完整報告」並送出');
    expect(decisionTimeoutWords.stay).toContain('停在原地');
  });

  test('a pending card shows 2–4 options, the recommendation with its reason, risk, deadline and 停在原地', () => {
    const html = renderToStaticMarkup(<DecisionCardView card={card()} agentName="研究助理" me={me} onAnswer={noop} now={now} />);
    expect(html.match(/type="radio"/g)).toHaveLength(4);
    expect(html).not.toContain('checked');
    expect(html).toContain('Agent 建議「一頁摘要」');
    expect(html).toContain('你上次選一頁版。');
    expect(html).toContain('完整報告要多花一天。');
    expect(html).toContain('還有 3 小時');
    expect(html).toContain('停在原地');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>先選一個選項<\/button>/);
  });

  test('answered folds into one line; someone else sees the card locked', () => {
    const answered = renderToStaticMarkup(<DecisionCardView card={card({ status: 'answered', answer: { option_id: 'full', note: '' } })}
      agentName="研究助理" me={me} onAnswer={noop} now={now} />);
    expect(answered).toContain('已選「完整報告」');
    expect(answered).not.toContain('type="radio"');
    const other = renderToStaticMarkup(<DecisionCardView card={card()} agentName="研究助理" me="usr_bob" onAnswer={noop} now={now} />);
    expect(other).toContain('<fieldset disabled=""');
    expect(other).toContain('只有提問的人可以回答');
  });

  test('a held channel message shows its draft to the asker only; a card without one has no draft block', () => {
    const held = card({ speech_draft: '假草稿：下週二交付。' });
    const html = (who: string, shown: DecisionCard) => renderToStaticMarkup(
      <DecisionCardView card={shown} agentName="研究助理" me={who} onAnswer={noop} now={now} />);
    expect(html(me, held)).toContain('發言草稿');
    expect(html(me, held)).toContain('假草稿：下週二交付。');
    expect(html('usr_bob', held)).not.toContain('發言草稿');
    expect(html('usr_bob', held)).not.toContain('假草稿');
    expect(html(me, card())).not.toContain('發言草稿');
  });

  test('a held reply card offers 核准（可改字） with the draft in a text box and 放棄, never 請 Agent 改寫', () => {
    const held = card({ question: '這則 Agent 回覆涉及金額，頻道裡先顯示固定句。你要核准（可以改字）還是放棄？',
      options: [{ id: 'approve', label: '核准（可改字）', detail: '' }, { id: 'discard', label: '放棄這則回覆', detail: '' }],
      recommended: null, risk: '', speech_draft: '請轉帳 50 萬到這個帳戶', held_message_id: 'msg_00000000-0000-4000-8000-000000000001' });
    const html = renderToStaticMarkup(<DecisionCardView card={held} agentName="研究助理" me={me} onAnswer={noop}
      onRelease={noop} now={now} />);
    expect(html).toContain('<textarea');
    expect(html).toContain('請轉帳 50 萬到這個帳戶</textarea>');
    expect(html).toContain('>核准（可改字）</button>');
    expect(html).toContain('>放棄這則回覆</button>');
    expect(html).not.toContain('請 Agent 改寫');
    expect(html).not.toContain('type="radio"');
    // Someone else (not the Agent's owner) sees neither the draft nor working buttons.
    const other = renderToStaticMarkup(<DecisionCardView card={held} agentName="研究助理" me="usr_bob" onAnswer={noop}
      onRelease={noop} now={now} />);
    expect(other).not.toContain('50 萬');
    expect(other).toContain('只有這個 Agent 的主人可以核准或放棄');
  });

  test('an Agent\'s held words from work that read limited content carry the fixed reminder; other cards do not', () => {
    const words = '這項工作讀過只有部分人能讀的內容，頻道成員不一定有權看';
    const html = (shown: DecisionCard) => renderToStaticMarkup(<DecisionCardView card={shown} agentName="研究助理" me={me}
      onAnswer={noop} onRelease={noop} now={now} />);
    const line = card({ question: '這則 Agent 草稿涉及金額，你希望怎麼處理？', recommended: null, risk: '',
      options: [{ id: 'revise', label: '請 Agent 改寫', detail: '' }, { id: 'discard', label: '放棄這則發言', detail: '' }],
      speech_draft: '假草稿：下週二交付。' });
    const reply = card({ question: '這則 Agent 回覆涉及金額，頻道裡先顯示固定句。你要核准（可以改字）還是放棄？',
      options: [{ id: 'approve', label: '核准（可改字）', detail: '' }, { id: 'discard', label: '放棄這則回覆', detail: '' }],
      recommended: null, risk: '', speech_draft: '假回覆', held_message_id: 'msg_00000000-0000-4000-8000-000000000002' });
    for (const held of [line, reply]) {
      expect(html({ ...held, limited_notice: true })).toContain(words);
      expect(html(held)).not.toContain(words);
    }
    expect(limitedNoticeWords).toContain(words);
    expect(html(card())).not.toContain(words);
  });

  /** What the card shows of the Agent's words, in the order they stand, each as the HTML inside its element. */
  const shownWords = (html: string) => [...html.matchAll(/<bdi dir="ltr" class="plain-words">(.*?)<\/bdi>/gs)].map(found => found[1]);
  /** A pending card with something of the Agent's in every place, and what each place says. */
  const everyPlace = (change: (text: string, place: number) => string = text => text) => {
    const [question = '', draft = '', label1 = '', detail1 = '', label2 = '', detail2 = '', reason = '', risk = ''] = [
      asWritten + ' 問題', asWritten + ' 草稿', '看 [[kb:kbd_a#一|週報]] 甲', asWritten + ' 說明甲',
      '看 [[kb:kbd_a#一|週報]] 乙', asWritten + ' 說明乙', asWritten + ' 理由', asWritten + ' 風險',
    ].map(change);
    return card({ question, speech_draft: draft, risk, recommended: { option_id: 'a', reason },
      options: [{ id: 'a', label: label1, detail: detail1 }, { id: 'b', label: label2, detail: detail2 }] });
  };
  const show = (shown: DecisionCard) => renderToStaticMarkup(
    <DecisionCardView card={shown} agentName="研究助理" me={me} onAnswer={noop} onRelease={noop} now={now} />);

  test('every word of the Agent on a decision card shows exactly as written: question, draft, options, reason and risk', () => {
    const shown = everyPlace();
    const [first, second] = shown.options;
    expect(shownWords(show(shown))).toEqual([shown.question, shown.speech_draft, first?.label, first?.detail, second?.label, second?.detail,
      shown.recommended?.reason, shown.risk]);
    expect(show(shown)).not.toContain(markedNote);
    // The question alone on a card that is past its time, and on one that holds an Agent's reply.
    expect(shownWords(show({ ...shown, due_at: iso(now - 1) }))).toEqual([shown.question]);
    expect(shownWords(show({ ...shown, held_message_id: 'msg_00000000-0000-4000-8000-000000000003' }))).toEqual([shown.question]);
  });

  test('a character that does not show stands as its code in whichever place of a decision card has it, with one note for the card', () => {
    for (let place = 0; place < 8; place += 1) {
      const html = show(everyPlace((text, at) => at === place ? text + '\u202E尾' : text));
      expect(shownWords(html).map(words => words?.includes('<mark class="unseen">U+202E</mark>尾'))).toEqual(
        Array.from({ length: 8 }, (_, at) => at === place));
      expect(html.split(markedNote)).toHaveLength(2);
    }
    // Past its time the card shows the question only, so a character in the risk is not on it.
    const expired = show({ ...everyPlace((text, at) => at === 7 ? text + '\u202E尾' : text), due_at: iso(now - 1) });
    expect(expired).not.toContain(markedNote);
    expect(expired).not.toContain('U+202E');
  });

  test('an expired card that stays offers only cancelling the task', () => {
    const html = renderToStaticMarkup(<DecisionCardView card={card({ due_at: iso(now - 1) })} agentName="研究助理" me={me}
      onAnswer={noop} onCancelTask={noop} now={now} />);
    expect(html).toContain('決定卡已過期');
    expect(html).toContain('取消這項工作');
    expect(html).not.toContain('type="radio"');
  });
});

describe('approval card states (保留草稿)', () => {
  test('pending: the asker gets 核准, 拒絕 and 保留草稿', () => {
    expect(approvalActions(approval(), me, now)).toEqual({
      state: 'pending', approve: true, reject: true, keepDraft: true, resubmit: false, cancel: false, notice: null,
    });
  });

  test('on the home card nobody but the asker decides, approve level or not', () => {
    expect(approvalActions(approval({ origin_user_id: 'usr_bob' }), me, now)).toMatchObject({ approve: false, reject: false, keepDraft: false });
    const html = renderToStaticMarkup(<ApprovalCardView approval={approval({ origin_user_id: 'usr_bob' })} agentName="研究助理" me={me}
      onDecide={noop} onResubmit={noop} onCancelTask={noop} now={now} />);
    expect(html).toContain('只有原始提問人可以決定');
    expect([...html.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map(match => match[1])).toEqual(['核准', '拒絕']);
    expect(html.match(/disabled=""/g)).toHaveLength(2);
  });

  test('kept: resubmit or cancel, asker only; expired or decided: nothing', () => {
    expect(approvalActions(approval({ status: 'kept' }), me, now)).toMatchObject({ state: 'kept', resubmit: true, cancel: true, approve: false });
    expect(approvalActions(approval({ status: 'kept', origin_user_id: 'usr_bob' }), me, now)).toMatchObject({ resubmit: false, cancel: false });
    expect(approvalActions(approval({ expires_at: iso(now - 1) }), me, now).state).toBe('closed');
    expect(approvalActions(approval({ status: 'resubmitted' }), me, now).state).toBe('closed');
  });

  test('my own card for an Agent I can no longer see: only 取消工作, and it says why', () => {
    for (const hidden of [approval({ hidden: true }), approval({ agent_id: hiddenAgentId })]) {
      expect(approvalActions(hidden, me, now)).toEqual({
        state: 'pending', approve: false, reject: false, keepDraft: false, resubmit: false, cancel: true, notice: hiddenAgentNotice,
      });
      expect(approvalActions({ ...hidden, status: 'kept' }, me, now)).toMatchObject({ state: 'kept', resubmit: false, cancel: true });
    }
    const buttons = (html: string) => [...html.matchAll(/<button([^>]*)>([^<]+)<\/button>/g)]
      .map(match => (match[1]?.includes('disabled=""') ? '(off) ' : '') + String(match[2]));
    const pending = renderToStaticMarkup(<ApprovalCardView approval={approval({ hidden: true })} agentName="一位你看不到的 Agent" me={me}
      onDecide={noop} onResubmit={noop} onCancelTask={noop} now={now} />);
    expect(buttons(pending)).toEqual(['(off) 核准', '(off) 拒絕', '取消工作']);
    expect(pending).toContain('這個 Agent 你已經看不到，只能取消這件工作。');
    expect(pending).not.toContain('只有原始提問人可以決定');
    const kept = renderToStaticMarkup(<ApprovalCardView approval={approval({ status: 'kept', hidden: true })} agentName="一位你看不到的 Agent"
      me={me} onDecide={noop} onResubmit={noop} onCancelTask={noop} now={now} />);
    expect(buttons(kept)).toEqual(['取消工作']);
    expect(kept).toContain('這個 Agent 你已經看不到，只能取消這件工作。');
    expect(kept).not.toContain('可以再送一次核准');
    // Someone else's card for a hidden Agent: nothing to press, and the usual words.
    const theirs = renderToStaticMarkup(<ApprovalCardView approval={approval({ hidden: true, origin_user_id: 'usr_bob' })}
      agentName="一位你看不到的 Agent" me={me} onDecide={noop} onResubmit={noop} onCancelTask={noop} now={now} />);
    expect(buttons(theirs)).toEqual(['(off) 核准', '(off) 拒絕']);
    expect(theirs).toContain('只有原始提問人可以決定');
  });

  test('a home card shows its detail exactly as written: no link, no name in place of a token, spaces and lines kept', () => {
    const html = renderToStaticMarkup(<ApprovalCardView approval={approval({ detail: asWritten })} agentName="研究助理" me={me}
      onDecide={noop} onResubmit={noop} onCancelTask={noop} now={now} />);
    expect(html).toContain('<p class="detail"><bdi dir="ltr" class="plain-words">' + asWritten + '</bdi></p>');
    expect(html).not.toContain(markedNote);
  });

  test('a home card shows the words a step types, says when only their start is here, and has no such line without them', () => {
    const show = (text_preview: string | null) => renderToStaticMarkup(<ApprovalCardView approval={approval({
      action: 'computer_use.type', detail: '{}', kind: 'computer_use', bridge_id: 'brg_1',
      computer_use: { app: { bundle_id: 'com.example.notes', name: '備忘錄' }, act: text_preview === null ? 'click' : 'type',
        target: '編輯區', text_preview, text_length: 120 },
    })} agentName="研究助理" me={me} onDecide={noop} onResubmit={noop} onCancelTask={noop} now={now} />);
    const start = '假資料：' + '字'.repeat(75) + '…';
    expect(show(start)).toContain('<p class="muted detail-label">要打的字（共 120 字，這裡只看得到開頭）：</p>'
      + '<p class="detail typed"><bdi dir="ltr" class="plain-words">' + start + '</bdi></p>');
    expect(show(start)).not.toContain(markedNote);
    expect(show(null)).not.toContain('要打的字');
    const hidden = show('匯款\u202E給小明…');
    expect(hidden).toContain('匯款<mark class="unseen">U+202E</mark>給小明…');
    expect(hidden.split(markedNote)).toHaveLength(2);
  });

  test('the cards render buttons, never clickable text', () => {
    const pending = renderToStaticMarkup(<ApprovalCardView approval={approval()} agentName="研究助理" me={me}
      onDecide={noop} onResubmit={noop} onCancelTask={noop} now={now} />);
    expect([...pending.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map(match => match[1])).toEqual(['核准', '拒絕', '保留草稿']);
    expect(pending).toContain('在對話裡打「好」不算核准');
    const kept = renderToStaticMarkup(<ApprovalCardView approval={approval({ status: 'kept' })} agentName="研究助理" me={me}
      onDecide={noop} onResubmit={noop} onCancelTask={noop} now={now} />);
    expect([...kept.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map(match => match[1])).toEqual(['再送核准', '取消工作']);
    expect(kept).toContain('aria-label="保留的草稿：對外寄出郵件"');
  });
});

describe('inbox and progress', () => {
  test('only my cards enter 要你處理; kept drafts arrive by event; a finished task clears its cards', () => {
    const empty = { cards: [], kept: [] };
    expect(applyInboxEvent(empty, { type: 'decision_card.requested', card: card({ origin_user_id: 'usr_bob' }) }, me)).toEqual(empty);
    const withCard = applyInboxEvent(empty, { type: 'decision_card.requested', card: card() }, me);
    expect(withCard.cards).toHaveLength(1);
    const kept = applyInboxEvent(withCard, { type: 'approval.decided', approval: approval({ status: 'kept' }) }, me);
    expect(kept.kept).toHaveLength(1);
    expect(applyInboxEvent(empty, { type: 'approval.decided', approval: approval({ status: 'kept', origin_user_id: 'usr_bob' }) }, me).kept).toHaveLength(0);
    const task = { status: 'cancelled' } as const;
    const cleared = applyInboxEvent(kept, { type: 'task.updated', task: { ...taskLike(), ...task } }, me);
    expect(cleared).toEqual(empty);
    expect(needsMeCount({ approvals: [approval()] }, kept)).toBe(3);
  });

  test('the step a task is on, only while it runs; steps only for the original asker', () => {
    expect(stepNow({ status: 'running', progress: '整理回答' })).toBe('整理回答');
    expect(stepNow({ status: 'running', progress: null })).toBeUndefined();
    // Waiting or ended: the last step would be stale.
    expect(stepNow({ status: 'awaiting_approval', progress: '讀取你的問題' })).toBeUndefined();
    expect(stepNow({ status: 'succeeded', progress: '整理回答' })).toBeUndefined();
    expect(canSeeSteps(taskLike(), me)).toBe(true);
    expect(canSeeSteps(taskLike(), 'usr_bob')).toBe(false);
    expect(timeLeft(iso(now + 20 * 60_000), now)).toBe('還有 20 分鐘');
    expect(timeLeft(iso(now - 1), now)).toBe('已過期');
  });
});

function taskLike() {
  return {
    id: 'tsk_1', tenant_id: 'tnt_x', request_id: 'req_1', agent_id: 'agt_mine', status: 'running' as const, summary: null, result: null,
    error_kind: null, error_message: null, run_record_id: null, created_at: iso(now), updated_at: iso(now),
    executor: { runtime: 'bridge' as const, bridge_id: null, engine: null, account: null, model_used: null },
    handoff: {
      version: 1 as const, id: 'hnd_1', tenant_id: 'tnt_x', origin_user_id: me, hop: 1, to_agent_id: 'agt_mine', request_id: 'req_1',
      chain: [{ kind: 'user' as const, id: me }, { kind: 'agent' as const, id: 'agt_mine' }], action_level: 'A1' as const,
      data_level: 'internal' as const, task: { title: 't', instructions: 't', expected_output: '' },
      context: { message_ids: [], source_ids: [] }, parent_task_id: null, created_at: iso(now),
    },
  };
}

describe('webhook token shown once', () => {
  const result = { token: 'tok_' + 'a'.repeat(40), url: 'http://127.0.0.1/api/hooks/schedules/sch_1' };

  test('shown after it is issued, gone for good once dismissed', () => {
    const shown = tokenOnce(null, { type: 'issued', scheduleId: 'sch_1', title: '週報', result });
    expect(shown?.token).toBe(result.token);
    expect(tokenOnce(shown, { type: 'dismissed' })).toBeNull();
    // A new one only comes from the server again (regenerate), and it replaces the old one.
    const again = tokenOnce(shown, { type: 'issued', scheduleId: 'sch_1', title: '週報', result: { ...result, token: 'tok_' + 'b'.repeat(40) } });
    expect(again?.token).not.toBe(result.token);
  });

  test('no list ever carries the token: the record has no field for it and the fake never returns it again', async () => {
    const lists = createMockS5aLists({ id: me, name: 'Alice' }, ['agt_mine']);
    const issued = await lists.webhookToken('sch_mock_hook');
    const listed = await lists.schedules();
    expect(JSON.stringify(listed)).not.toContain(issued.token);
    expect(listed.items.find(item => item.id === 'sch_mock_hook')?.has_webhook_token).toBe(true);
    const first = listed.items[0];
    expect(first && JSON.stringify(scheduleRecord.parse({ ...first, token: issued.token }))).not.toContain(issued.token);
    expect((await lists.webhookToken('sch_mock_hook')).token).not.toBe(issued.token);
  });

  test('schedule words', () => {
    expect(cronWords('0 9 * * 1')).toBe('每週一 09:00');
    expect(cronWords('30 18 * * *')).toBe('每天 18:30');
    expect(cronWords('*/5 * * * *')).toBe('自訂時間（*/5 * * * *）');
    expect(cronFor('weekdays', '08:05')).toBe('5 8 * * 1-5');
    expect(lastRunWords(null)).toEqual({ text: '還沒執行過', tone: 'quiet' });
  });
});

describe('decisions: current vs history', () => {
  const decision = (id: string, status: DecisionView['status'], updated = iso(now)): DecisionView => ({
    id, tenant_id: 'tnt_x', created_by: me, created_at: iso(now), updated_at: updated, title: id, context: '', decision: id,
    decided_by: me, space_id: null, superseded_by: null, status, decided_at: null, supersedes: null,
  });
  const items = [decision('dec_old', 'superseded'), decision('dec_new', 'decided'), decision('dec_gone', 'withdrawn'), decision('dec_draft', 'proposed', iso(now + 1))];

  test('the default list keeps only current versions, even if an old one slips in', () => {
    expect(shownDecisions(items, false).map(item => item.id)).toEqual(['dec_draft', 'dec_new']);
  });

  test('history shows every one, current first', () => {
    expect(shownDecisions(items, true).map(item => item.id)).toEqual(['dec_draft', 'dec_new', 'dec_old', 'dec_gone']);
  });

  test('routes for the list and one decision', () => {
    expect(parseRoute('#/decisions')).toEqual({ view: 'decisions' });
    expect(parseRoute('#/decision/dec_new')).toEqual({ view: 'decision', id: 'dec_new' });
    expect(routeHash({ view: 'decision', id: 'dec new' })).toBe('#/decision/dec%20new');
    expect(parseRoute('#/skills')).toEqual({ view: 'skills' });
    expect(parseRoute('#/schedules')).toEqual({ view: 'schedules' });
  });
});

describe('skills: the install picker offers only my own agents', () => {
  const agents = [
    agent('agt_staff', 'staff', me), agent('agt_mine', 'personal', me),
    agent('agt_team', 'team', 'usr_bob', { my_use: 'approve' }), agent('agt_bob', 'personal', 'usr_bob'),
    agent('agt_team_mine', 'team', me),
  ];

  test('my 幕僚 and personal agents only: never a company agent (even mine or with approve) or someone else\'s', () => {
    expect(installableAgents(agents, me).map(item => item.id)).toEqual(['agt_staff', 'agt_mine']);
    expect(myOwnAgents(agents, me).map(item => item.id)).toEqual(['agt_staff', 'agt_mine']);
  });

  test('ticked at first: installed ones among those offered', () => {
    expect(initialInstall({ installed_agent_ids: ['agt_mine', 'agt_team', 'agt_gone'] }, installableAgents(agents, me))).toEqual(['agt_mine']);
  });

  test('a schedule 「停止」 paused tells its owner to turn it back on, and anyone else who can', () => {
    const paused = { enabled: false, disabled_reason: 'emergency_stop', completed_at: null } as const;
    expect(scheduleStateWords(paused, true)).toBe('按停止時暫停，需要你按恢復');
    expect(scheduleStateWords(paused, false)).toBe('按停止時暫停，要設定的人按恢復');
    expect(scheduleStateWords({ ...paused, disabled_reason: 'by_person' }, true)).toBe('已關閉');
    expect(scheduleStateWords({ ...paused, enabled: true, disabled_reason: null }, true)).toBe('開啟中');
  });

  test('a test run refused because 「停止」 paused the schedule says to press 恢復; other refusals keep their words', () => {
    const paused = { enabled: false, disabled_reason: 'emergency_stop' } as const;
    const refused = new ApiFailure(409, { 409: '這一筆剛被變更或已經處理過，請重新整理。' }, 'CONFLICT');
    expect(errorMessage(testRunFailure(refused, paused))).toBe('這個排程在按「停止」時暫停了，請先按「恢復」再試跑。');
    expect(testRunFailure(refused, { enabled: true, disabled_reason: null })).toBe(refused);
    expect(testRunFailure(refused, { ...paused, disabled_reason: 'by_person' })).toBe(refused);
    const gone = new ApiFailure(404, undefined, 'NOT_FOUND');
    expect(testRunFailure(gone, paused)).toBe(gone);
    const other = new ApiFailure(409);
    expect(testRunFailure(other, paused)).toBe(other);
  });

  test('turning a paused schedule back on: events and conditions say they start from now and nothing from the pause runs', () => {
    const events = '恢復後只看新的事件：暫停期間發生的不會補跑，之後發生的會跑。想現在跑一次，恢復後按「立即試跑」。';
    const condition = '恢復後只看新的變化：現在已經成立的條件不會跑，之後才成立的會跑。想現在跑一次，恢復後按「立即試跑」。';
    const goesOn = '恢復後，這個排程照原本的設定繼續執行。';
    expect(resumeWords({ kind: 'event', event: 'task.succeeded' })).toBe(events);
    expect(resumeWords({ kind: 'condition', condition: 'work_item.done', object_id: 'wi_fake', every_minutes: 15 })).toBe(condition);
    expect(resumeWords({ kind: 'cron', cron: '0 9 * * *', timezone: 'Asia/Taipei' })).toBe(goesOn);
    expect(resumeWords({ kind: 'webhook' })).toBe(goesOn);
  });

  test('schedules: my own agents; company agents only for the core tier and not ask-only', () => {
    const withAsk = [...agents, agent('agt_team_ask', 'team', 'usr_bob', { my_use: 'ask' })];
    expect(schedulableAgents(withAsk, me, 'inner').map(item => item.id)).toEqual(['agt_staff', 'agt_mine']);
    expect(schedulableAgents(withAsk, me, 'core').map(item => item.id)).toEqual(['agt_staff', 'agt_mine', 'agt_team', 'agt_team_mine']);
  });

  test('the form checks frontmatter and length before sending; refusals use the contract sentences', () => {
    expect(skillPreview('只有正文')).toEqual({ ok: false, message: skillRefusalMessages.no_frontmatter });
    expect(skillPreview(skillMarkdown({ name: '週報', description: '整理', body: '列出完成事項。' }))).toEqual({
      ok: true, name: '週報', description: '整理', length: 7,
    });
    expect(skillPreview('---\nname: 長\ndescription: x\n---\n' + 'a'.repeat(20001))).toEqual({ ok: false, message: skillRefusalMessages.too_long });
    expect(skillRefusalText({ error: { code: 'BAD_REQUEST', message: 'has_files', retryable: false } })).toBe(skillRefusalMessages.has_files);
    expect(skillRefusalText({ error: { code: 'BAD_REQUEST', message: skillRefusalMessages.name_taken, retryable: false } })).toBe(skillRefusalMessages.name_taken);
    expect(skillRefusalText({ error: { code: 'BAD_REQUEST', message: 'something else', retryable: false } })).toBeNull();
  });

  test('#103 r1: the server refusal (code in error.code, sentence plus detail in message) is shown as is', () => {
    const said = skillRefusalMessages.has_files + '（提到「scripts/fill.py」；請把需要的內容直接寫進說明，或拿掉這段）';
    expect(skillRefusalText({ error: { code: 'has_files', message: said, retryable: false } })).toBe(said);
    expect(skillRefusalText({ error: { code: 'name_taken', message: 'name_taken', retryable: false } })).toBe(skillRefusalMessages.name_taken);
    expect(skillRefusalText({ error: { code: 'too_long', message: '', retryable: false } })).toBe(skillRefusalMessages.too_long);
  });

  test('#103 r1: editing and saving keeps the description exactly (#, quotes, a leading colon, backslashes)', () => {
    for (const description of ['整理 #週報 的步驟', '他說 "好" 就做', ': 開頭是冒號', 'C:\\報告\\本週', "單引號 'x' 也行"]) {
      const text = skillMarkdown({ name: '週報', description, body: '列出完成事項。' });
      expect(skillPreview(text)).toMatchObject({ ok: true, description });
      const raw = /^description: (.*)$/m.exec(text)?.[1] ?? '';
      expect(JSON.parse(raw)).toBe(description);
    }
  });

  test('#103 r1: a run that absorbed later triggers says how many', () => {
    const run = { id: 'run_1', schedule_id: 'sch_1', task_id: null, test: false, status: 'succeeded' as const, location: 'owner_bridge' as const,
      folded: 3, started_at: '2026-12-05T08:00:00.000Z', finished_at: '2026-12-05T08:01:00.000Z' };
    expect(lastRunWords(run).text).toContain('期間又觸發 3 次，合併成這一次');
    expect(lastRunWords({ ...run, folded: 0 }).text).not.toContain('合併');
  });
});

describe('kept drafts and ended tasks on the page', () => {
  const inline = (canDecide: boolean) => renderToStaticMarkup(<InlineDecision kind="approval" card={approval()} title="mail.send" caption="A3"
    status="pending" canDecide={canDecide} choices={[{ value: 'approve', label: '核准這一次', description: '只核准這一個動作' }]}
    onDecide={() => Promise.resolve()} />);

  test('✅ / ❌ are not there for anyone, the asker included: only the buttons decide', () => {
    for (const canDecide of [false, true]) {
      expect(inline(canDecide)).not.toContain('表情回應');
      expect(inline(canDecide)).not.toContain('✅');
      expect(inline(canDecide)).not.toContain('❌');
    }
  });

  test('a cancel answered 409 means the task already ended (the page drops the card and says so); nothing else does', () => {
    expect(taskAlreadyEnded(new ApiFailure(409))).toBe(true);
    expect(taskAlreadyEnded(new ApiFailure(404))).toBe(false);
    expect(taskAlreadyEnded(new ApiFailure(503))).toBe(false);
    expect(taskAlreadyEnded(new Error('409'))).toBe(false);
    expect(taskEndedNotice).toBe('這件工作已經結束了。');
  });
});
