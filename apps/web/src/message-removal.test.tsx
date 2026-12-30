import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import { dmDeletedLabels, messageRecord, messageRemovedLabel, messageRemovedStoredLabel } from '@brain-ripple/contracts/chat';
import type { MessageRemoval } from '@brain-ripple/contracts/chat';
import { defaultTierLabels } from '@brain-ripple/contracts/members';

import { ApiFailure, RateLimited } from './api.ts';
import { httpMessageRemovalApi, staleDecisionText, PendingRemoval, RemovalForm, RemovalResult, removeSummaries } from './message-removal.tsx';
import type { MessageRemovalApi } from './message-removal.tsx';
import { MessageMenu } from './message-menu.tsx';
import { offersTakeover } from './takeover.ts';
import { rememberTierNames } from './tier-names.ts';

afterEach(() => { vi.unstubAllGlobals(); });

const at = '2026-12-06T04:00:00.000Z';
const removal = (extra: Partial<MessageRemoval> = {}): MessageRemoval => ({
  id: 'mrm_' + 'a'.repeat(32), message_id: 'msg_1', channel_id: 'chn_1', author_id: 'usr_bob', requested_by: 'usr_alice',
  reason: 'credential', status: 'pending', sole_core: false, created_at: at, expires_at: at, decided_by: null, decided_at: null,
  sent_task_ids: [], summary_ids_to_check: [], ...extra,
});
const nothing = () => { /* rendering only */ };
const none = { removed: 0, waiting: 0, handled: [], failed: [], limited: false };

test('the menu offers 以核心圈身分移除 only once opened; the form needs a reason before 確認移除', () => {
  const menu = renderToStaticMarkup(<MessageMenu author="Bob" actions={[{ label: `以${defaultTierLabels.core}身分移除`, danger: true, onPick: nothing }]} />);
  expect(menu).toContain('aria-label="更多：Bob 的訊息"');
  expect(menu).toContain('aria-haspopup="menu"');
  expect(menu).not.toContain(`以${defaultTierLabels.core}身分移除`);
  const form = renderToStaticMarkup(<RemovalForm author="Bob" busy={false} error="" onSubmit={nothing} onCancel={nothing} />);
  for (const label of ['金鑰、密碼或權杖', '個人資料', '機密內容', '其他']) expect(form).toContain(label);
  expect(form).toContain('原文不保留，也不能復原');
  expect(form).toMatch(/<button type="submit" class="danger" disabled="">確認移除<\/button>/);
});

test('a waiting request: the requester may withdraw it, another core member confirms or declines', () => {
  const mine = renderToStaticMarkup(<PendingRemoval removal={removal()} me="usr_alice" busy={false} onDecide={nothing} />);
  expect(mine).toContain(`等第二位${defaultTierLabels.core}確認（金鑰、密碼或權杖）`);
  expect(mine).toContain('>撤回<');
  expect(mine).not.toContain('確認移除');
  const other = renderToStaticMarkup(<PendingRemoval removal={removal()} me="usr_carol" busy={false} onDecide={nothing} />);
  expect(other).toContain('>確認移除<');
  expect(other).toContain('>拒絕<');
  expect(other).not.toContain('>撤回<');
});

test('the result names sent Agent work and lists older summaries, all ticked, for removing together', () => {
  const html = renderToStaticMarkup(<RemovalResult removal={removal({
    status: 'removed', sent_task_ids: ['tsk_1', 'tsk_2'], summary_ids_to_check: ['msg_s1', 'msg_s2'],
  })} describe={messageId => '摘要 ' + messageId} onRemoveSummaries={() => Promise.resolve(none)} onClose={nothing} />);
  expect(html).toContain('有 2 項 Agent 工作已經把這則訊息送給執行端，內容收不回來');
  // The words name the button as the rail shows it.
  expect(html).toContain('需要時請用「停止」。');
  expect(html).not.toContain('緊急停止');
  expect(html).toContain('下面 2 則較早的幕僚摘要');
  expect(html.match(/type="checkbox" checked=""/g)).toHaveLength(2);
  expect(html).toContain('移除勾選的 2 則摘要');
  const plain = renderToStaticMarkup(<RemovalResult removal={removal({ status: 'removed' })} describe={String}
    onRemoveSummaries={() => Promise.resolve(none)} onClose={nothing} />);
  expect(plain).toContain('訊息已移除');
  expect(plain).not.toContain('Agent 工作');
  expect(plain).not.toContain('幕僚摘要');
});

test('removing summaries together: one request each, with the same reason; failures stay listed', async () => {
  const asked: string[] = [];
  const api: MessageRemovalApi = {
    request: (messageId, reason) => {
      asked.push(messageId + ':' + reason);
      if (messageId === 'msg_bad') return Promise.reject(new Error('network'));
      if (messageId === 'msg_done') return Promise.reject(new ApiFailure(409));
      return Promise.resolve(removal({ message_id: messageId, status: messageId === 'msg_wait' ? 'pending' : 'removed' }));
    },
    pending: () => Promise.resolve([]),
    decide: () => Promise.reject(new Error('unused')),
  };
  const outcome = await removeSummaries(api, ['msg_a', 'msg_wait', 'msg_bad', 'msg_done'], 'personal_data');
  expect(asked).toEqual(['msg_a:personal_data', 'msg_wait:personal_data', 'msg_bad:personal_data', 'msg_done:personal_data']);
  // 409: someone already removed it or asked for it; nothing left to do, so it leaves the list.
  expect(outcome).toEqual({ removed: 1, waiting: 1, handled: ['msg_done'], failed: ['msg_bad'], limited: false });
});

test('a 429 stops the rest: they are not sent and stay on the list (more than 20 summaries)', async () => {
  const asked: string[] = [];
  const api: MessageRemovalApi = {
    request: (messageId) => {
      asked.push(messageId);
      return asked.length > 2 ? Promise.reject(new RateLimited(30_000)) : Promise.resolve(removal({ message_id: messageId, status: 'removed' }));
    },
    pending: () => Promise.resolve([]),
    decide: () => Promise.reject(new Error('unused')),
  };
  const ids = Array.from({ length: 25 }, (_, index) => 'msg_' + String(index));
  const outcome = await removeSummaries(api, ids, 'credential');
  expect(asked).toEqual(['msg_0', 'msg_1', 'msg_2']);
  expect(outcome).toEqual({ removed: 2, waiting: 0, handled: [], failed: ids.slice(2), limited: true });
});

test('the client posts the reason, lists open requests and sends decisions', async () => {
  const calls: string[] = [];
  vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
    calls.push((init.method ?? 'GET') + ' ' + path + (typeof init.body === 'string' ? ' ' + init.body : ''));
    const body = path.endsWith('/api/message-removals') ? { items: [removal()] } : removal();
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  });
  await httpMessageRemovalApi.request('msg_1', 'other');
  await expect(httpMessageRemovalApi.pending()).resolves.toHaveLength(1);
  await httpMessageRemovalApi.decide('mrm_' + 'a'.repeat(32), 'confirm');
  expect(calls).toEqual([
    'POST /api/messages/msg_1/removal {"reason":"other"}',
    'GET /api/message-removals',
    `POST /api/message-removals/mrm_${'a'.repeat(32)}/decision {"decision":"confirm"}`,
  ]);
});

test('each call says what its 403 and 409 mean', async () => {
  const answer = (status: number) => {
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify({ error: { code: 'X', message: 'x', retryable: false } }), { status })));
  };
  const reject = async (call: () => Promise<unknown>) => { try { await call(); } catch (problem) { return (problem as ApiFailure).message; } throw new Error('resolved'); };
  answer(409);
  expect(await reject(() => httpMessageRemovalApi.decide('mrm_1', 'confirm'))).toBe(staleDecisionText);
  expect(await reject(() => httpMessageRemovalApi.request('msg_1', 'other'))).toBe('這則訊息已經被移除，或已經有一份移除申請在等確認。');
  answer(404);
  expect(await reject(() => httpMessageRemovalApi.decide('mrm_1', 'reject'))).toBe(staleDecisionText);
  answer(403);
  expect(await reject(() => httpMessageRemovalApi.request('msg_1', 'other'))).toBe(`只有${defaultTierLabels.core}能移除訊息。`);
  expect(await reject(() => httpMessageRemovalApi.decide('mrm_1', 'confirm'))).toContain(`自己提出的申請要由另一位${defaultTierLabels.core}確認`);
});

test('the tombstone reads 已由管理員移除 whatever the tiers are called; the removal screens use the workspace\'s own core tier name', () => {
  expect(messageRemovedLabel).toBe('已由管理員移除');
  expect(dmDeletedLabels.admin).toBe('已由管理員移除');
  expect(messageRemovedStoredLabel).toBe('已由管理員移除');
  const screens = () => ({
    form: renderToStaticMarkup(<RemovalForm author="Bob" busy={false} error="" onSubmit={nothing} onCancel={nothing} />),
    result: renderToStaticMarkup(<RemovalResult removal={removal({ status: 'removed' })} describe={String}
      onRemoveSummaries={() => Promise.resolve(none)} onClose={nothing} />),
  });
  const named = screens();
  expect(named.form).toContain(`aria-label="以${defaultTierLabels.core}身分移除"`);
  expect(named.form).toContain('所有人都只會看到「已由管理員移除」');
  expect(named.result).toContain('所有人現在只看到「已由管理員移除」');
  rememberTierNames({ tier_labels: { ...defaultTierLabels, core: '核心小組' }, hidden_tiers: [], admin_user_id: null });
  try {
    const renamed = screens();
    expect(renamed.form).toContain('aria-label="以核心小組身分移除"');
    expect(renamed.form).toContain('要另一位核心小組確認後才會移除');
    expect(renamed.form).toContain('所有人都只會看到「已由管理員移除」');
    expect(renamed.result).toContain('所有人現在只看到「已由管理員移除」');
  } finally {
    rememberTierNames(undefined);
  }
});

test('a removed result line no longer offers 改由我接手, whoever removed it', () => {
  const line = { author_id: 'usr_bob', offers_takeover: true as const, deleted_at: null };
  expect(offersTakeover(line, 'usr_alice')).toBe(true);
  expect(offersTakeover({ ...line, deleted_at: at }, 'usr_alice')).toBe(false);
  for (const by of ['author', 'admin'] as const) expect(offersTakeover({ ...line, deleted_by: by }, 'usr_alice')).toBe(false);
});

test('an Agent message removed by 核心圈 shows only the tombstone: not its text, not the locked sentence', async () => {
  const { AgentLine, fromChannel, isAgentLine } = await import('./conversation.tsx');
  const line = (extra: Record<string, unknown>) => {
    const row = fromChannel(messageRecord.parse({
      id: 'msg_9', channel_id: 'chn_1', topic: 't', body: '原文：報價 NT$1（假）', author_id: 'usr_bob', mentions: [],
      created_at: at, edited_at: null, kind: 'agent_message', agent_id: 'agt_fake', agent_owner_id: 'usr_bob',
      agent_kind: 'personal', agent_name: '小研', depth: 1, ...extra,
    }));
    if (!isAgentLine(row)) throw new Error('not an Agent line');
    return row;
  };
  const shown = (row: ReturnType<typeof line>) => renderToStaticMarkup(<AgentLine line={row} focused={false} ownerName="Bob"
    agentName="小研" me="usr_alice" onReplyTo={nothing} />);
  expect(shown(line({}))).toContain('NT$1');
  const gone = { deleted_at: at, deleted_by: 'admin' as const };
  for (const locked of [undefined, 'money']) {
    for (const row of [line({ ...gone, body: '', locked }), { ...line({ locked }), ...gone }]) {
      const removed = shown(row);
      expect(removed).toContain(`<p class="removed">${messageRemovedLabel}</p>`);
      expect(removed).not.toContain('NT$1');
      expect(removed).not.toContain('我不能自動回');
    }
  }
});

test('an Agent result in a channel is laid out, and once removed by 核心圈 shows only the tombstone', async () => {
  const { fromChannel, SummaryText } = await import('./conversation.tsx');
  const line = fromChannel(messageRecord.parse({
    id: 'msg_8', channel_id: 'chn_1', topic: 't', body: '**結論**：報價 NT$1（假）', author_id: 'usr_bob', mentions: [],
    created_at: at, edited_at: null, kind: 'agent_summary',
  }));
  const shown = (row: typeof line) => renderToStaticMarkup(<SummaryText line={row} me="usr_alice" />);
  expect(shown(line)).toMatch(/<strong[^>]*>結論<\/strong>：報價 NT\$1（假）/);
  expect(shown(line)).not.toContain('**');
  // The text can still be on the page's own copy of the line when the removal arrives.
  expect(shown({ ...line, deleted_at: at, deleted_by: 'admin' })).toBe(`<p class="removed">${messageRemovedLabel}</p>`);
});

test('a removed Agent message without its Agent fields is still marked as an Agent message', async () => {
  const { fromChannel, isAgentLine, isRemovedAgentLine } = await import('./conversation.tsx');
  const row = fromChannel(messageRecord.parse({
    id: 'msg_9', channel_id: 'chn_1', topic: 't', body: '', author_id: 'usr_bob', mentions: [], created_at: at, edited_at: null,
    deleted_at: at, deleted_by: 'admin', kind: 'agent_message',
  }));
  expect(row.kind).toBe('agent_message');
  expect(isAgentLine(row)).toBe(false);
  expect(isRemovedAgentLine(row)).toBe(true);
  expect(isRemovedAgentLine({ ...row, kind: 'user' })).toBe(false);
});

test('an Agent whose message 核心圈 removed can still be paused and no other private Agent is listed', async () => {
  const { fromChannel } = await import('./conversation.tsx');
  const { pauseCandidatesOf } = await import('./channel-agent-settings.tsx');
  const gone = fromChannel(messageRecord.parse({
    id: 'msg_9', channel_id: 'chn_1', topic: 't', body: '', author_id: 'usr_bob', mentions: [], created_at: at, edited_at: null,
    deleted_at: at, deleted_by: 'admin', kind: 'agent_message', agent_id: 'agt_fake_bob', agent_owner_id: 'usr_bob',
    agent_kind: 'personal', agent_name: '小研', depth: 1,
  }));
  const options = [
    { id: 'agt_fake_team', name: '測試助理', kind: 'team' }, { id: 'agt_fake_mine', name: '我的私人助理', kind: 'personal' },
    { id: 'agt_fake_staff', name: '我的幕僚', kind: 'staff' },
  ];
  expect(pauseCandidatesOf([gone, gone], options)).toEqual([
    { id: 'agt_fake_bob', name: '小研' }, { id: 'agt_fake_team', name: '測試助理' }]);
});
