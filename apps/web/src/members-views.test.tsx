import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';

import { kbPersonalSpaceKeepDays, personalSpaceExportGraceDays } from '@brain-ripple/contracts/kb';
import { defaultTierLabels, invitationRecord, tierChangeRecord, tierNameTaken } from '@brain-ripple/contracts/members';

import { adminOf, confirmAllowed, httpMembersApi } from './members-api.ts';
import type { MemberWithTier, TierChange } from './members-api.ts';
import { AdminHandover, changeSummary, coreChangeText, InvitationRows, leavingText, TierChangeList } from './members-views.tsx';

const change = (extra: Partial<TierChange> = {}): TierChange => tierChangeRecord.parse({
  id: 'tch_1', kind: 'promote', subject: 'agent', target_id: 'agt_research', target_name: '研究員', from_tier: 'outer',
  to_tier: 'inner', requested_by: 'usr_alice', requested_by_name: 'Alice',
  status: 'pending_confirmation', created_at: '2026-12-05T00:00:00Z',
  expires_at: '2026-12-12T00:00:00Z', ...extra,
});
const nothing = () => { /* Rendering only. */ };

test('confirmAllowed excludes the proposer and settled changes', () => {
  const pending = change();
  expect(confirmAllowed(pending, 'usr_core')).toBe(true);
  expect(confirmAllowed(pending, 'usr_alice')).toBe(false);
  expect(confirmAllowed(change({ status: 'confirmed' }), 'usr_core')).toBe(false);
});

test('changeSummary reads a company agent promotion and a scope widening', () => {
  expect(changeSummary(change(), undefined)).toBe(`Alice 提議將公司 Agent「研究員」從 ${defaultTierLabels.outer} 升為 ${defaultTierLabels.inner}`);
  expect(changeSummary(change({ kind: 'scope', from_tier: null, to_tier: null, from_channel_scope_id: 'chn_home', to_channel_scope_id: null }), undefined))
    .toBe('Alice 提議放寬公司 Agent「研究員」的頻道範圍（全工作區）');
});

test('TierChangeList: no cooldown any more; another core member confirms, the proposer withdraws', () => {
  const forCore = renderToStaticMarkup(<TierChangeList changes={[change()]} me="usr_core" settings={undefined}
    onConfirm={nothing} onReject={nothing} onWithdraw={nothing} />);
  expect(forCore).toContain(`待另一位${defaultTierLabels.core}確認`);
  expect(forCore).not.toContain('冷卻');
  expect(forCore.match(/>確認</g)?.length).toBe(1);
  expect(forCore.match(/>拒絕</g)?.length).toBe(1);
  expect(forCore).not.toContain('>撤回<');
  const forProposer = renderToStaticMarkup(<TierChangeList changes={[change()]} me="usr_alice" settings={undefined}
    onConfirm={nothing} onReject={nothing} onWithdraw={nothing} />);
  expect(forProposer.match(/>撤回</g)?.length).toBe(1);
  expect(forProposer).not.toContain('>確認<');
  expect(renderToStaticMarkup(<TierChangeList changes={[]} me="usr_core" settings={undefined}
    onConfirm={nothing} onReject={nothing} onWithdraw={nothing} />)).toContain('目前沒有等確認的變更');
});

test('a pending change nobody may confirm says so; a count above 0 and an older server do not', () => {
  const render = (item: TierChange) => renderToStaticMarkup(<TierChangeList changes={[item]} me="usr_me" settings={undefined}
    onConfirm={nothing} onReject={nothing} onWithdraw={nothing} />);
  const hint = '目前沒有合格的確認人，這個申請會在 7 天後失效';
  expect(render(change({ eligible_confirmers: 0 }))).toContain(hint);
  expect(render(change({ eligible_confirmers: 1 }))).not.toContain(hint);
  expect(render(change())).not.toContain(hint);
});


const person = (id: string, tier: MemberWithTier['tier'], extra: Partial<MemberWithTier> = {}): MemberWithTier =>
  ({ id, name: id, image: null, tier, ...extra });

test('the admin is the member marked is_admin (sent to everyone)', () => {
  expect(adminOf([person('a', 'core'), person('b', undefined, { is_admin: true })])?.id).toBe('b');
  expect(adminOf([person('a', 'core', { is_admin: false })])).toBeUndefined();
  expect(adminOf(undefined)).toBeUndefined();
});

test('the core-change confirmation says it applies at once and who hears of it', () => {
  expect(coreChangeText({ name: 'Bob', tier: 'inner' }, 'core', undefined)).toBe(`把 Bob 升為${defaultTierLabels.core}？立即生效，會通知當事人和全體${defaultTierLabels.core}。`);
  expect(coreChangeText({ name: 'Bob', tier: 'core' }, 'outer', undefined)).toBe(`把 Bob 從${defaultTierLabels.core}降為${defaultTierLabels.outer}？立即生效，會通知當事人和全體${defaultTierLabels.core}。`);
  expect(coreChangeText({ name: 'Bob', tier: 'core' }, null, undefined)).toBe(`把 Bob 移出工作區？立即生效，會通知當事人和全體${defaultTierLabels.core}。`);
});

test('「把主要管理員交給…」 lists other core members only', () => {
  const html = renderToStaticMarkup(<AdminHandover me="a" settings={undefined} busy={false} onHandOver={nothing}
    members={[person('a', 'core', { is_admin: true }), person('b', 'core'), person('c', 'inner'), person('d', 'outer')]} />);
  expect(html).toContain('把主要管理員交給…');
  expect(html).toContain('<option value="b">b</option>');
  expect(html).not.toContain('value="a"');
  expect(html).not.toContain('value="c"');
  const alone = renderToStaticMarkup(<AdminHandover me="a" settings={undefined} busy={false} onHandOver={nothing}
    members={[person('a', 'core', { is_admin: true }), person('c', 'inner')]} />);
  expect(alone).toContain(`目前沒有其他${defaultTierLabels.core}可以接手`);
  expect(alone).not.toContain('<select');
});

test('the client hands the admin over and leaves; a 409 on leaving reads 「要離開只能解散工作空間」', async () => {
  const calls: string[] = [];
  const answers = [new Response(JSON.stringify({ admin_user_id: 'usr_bob' }), { status: 200 }), new Response(null, { status: 409 })];
  vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
    calls.push((init.method ?? 'GET') + ' ' + path + (typeof init.body === 'string' ? ' ' + init.body : ''));
    return Promise.resolve(answers.shift());
  });
  try {
    await expect(httpMembersApi.transferAdmin('usr_bob')).resolves.toBe('usr_bob');
    await expect(httpMembersApi.leave()).rejects.toThrow('要離開只能解散工作空間。');
    expect(calls).toEqual(['POST /api/workspace/admin {"user_id":"usr_bob"}', 'POST /api/workspace/leave {}']);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('an invitation its inviter can no longer make says 已失效, with no link to copy; a waiting one is as before', () => {
  vi.stubGlobal('window', { location: { origin: 'http://localhost' } });
  const invitation = (id: string, status: string) => invitationRecord.parse({ id, tenant_id: 'tnt_belltech', email: id + '@example.test',
    tier: 'outer', channel_ids: [], status, inviter_id: 'usr_bob', expires_at: '2026-12-22T00:00:00Z', created_at: '2026-12-15T00:00:00Z' });
  const row = (status: string) => renderToStaticMarkup(<InvitationRows items={[invitation('inv_1', status)]} settings={undefined}
    channels={[]} onCancel={nothing} />);
  expect(row('pending')).toContain('到期');
  expect(row('pending')).toContain('複製連結');
  expect(row('expired')).toContain('已失效：邀請人現在已經不能發這張邀請');
  expect(row('expired')).not.toContain('複製連結');
  expect(row('expired')).not.toContain('到期');
  for (const status of ['pending', 'expired']) expect(row(status)).toContain('撤銷');
  vi.unstubAllGlobals();
});

test('leaving and being removed say the same about the personal knowledge base: locked now, deleted after both periods', () => {
  const days = String(personalSpaceExportGraceDays + kbPersonalSpaceKeepDays);
  expect(leavingText('你')).toBe(`你的個人知識庫會立刻鎖住，其他人都看不到，管理員也不行；${days} 天後永久刪除。`);
  expect(leavingText('他')).toBe(leavingText('你').replace('你', '他'));
  // There is no page to export from after leaving, so the question must not promise one.
  expect(leavingText('你')).not.toContain('匯出');
});

test('saving a tier name that another tier carries says that each name can be used once', async () => {
  vi.stubGlobal('fetch', () => Promise.resolve(new Response(null, { status: 400 })));
  try {
    await expect(httpMembersApi.saveSettings({ tier_labels: { inner: 'Same', outer: 'Same' } })).rejects.toThrow(tierNameTaken);
  } finally {
    vi.unstubAllGlobals();
  }
});
