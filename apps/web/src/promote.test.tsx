import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import { defaultTierLabels } from '@brain-ripple/contracts/members';
import { promotionList, promotionMade, promotionMaxMessages, promotionResult } from '@brain-ripple/contracts/promotions';
import type { Tier } from '@brain-ripple/contracts/members';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import type { PromotionSummary } from '@brain-ripple/contracts/promotions';

import { createMockChat } from './mock-chat.ts';
import { MessageMenu } from './message-menu.tsx';
import {
  decisionRefusal, levelChoices, pressesRow, PromoteBar, promoteDraft, PromoteForm, promoteInput, PromoteLevel, promoteReady, PromoteResult, promoteSource, togglePick, whoReads,
  workItemRefusal,
} from './promote-dialog.tsx';
import type { PromoteSource } from './promote-dialog.tsx';
import { httpPromotions } from './promotions-api.ts';

afterEach(() => { vi.unstubAllGlobals(); });

const nothing = () => { /* rendering only */ };
const tierName = (tier: keyof typeof defaultTierLabels) => defaultTierLabels[tier];
const internal: PromoteSource = { kind: 'channel', level: 'internal' };
const open: PromoteSource = { kind: 'channel', level: 'public' };
const dm: PromoteSource = { kind: 'dm' };
const form = (source: PromoteSource, extra: { busy?: boolean; error?: string; gone?: number; tier?: Tier | undefined } = {}) => renderToStaticMarkup(
  <PromoteForm source={source} count={2} gone={extra.gone ?? 0} peer="Bob" tier={'tier' in extra ? extra.tier : 'core'} busy={extra.busy ?? false} error={extra.error ?? ''} tierName={tierName}
    onSubmit={nothing} onBack={nothing} onCancel={nothing} />);
const summary = (extra: Partial<PromotionSummary> = {}): PromotionSummary => ({
  id: 'prm_1', source_kind: 'channel', channel_id: 'chn_1', dm_id: null, message_count: 1, target_kind: 'work_item', title: '驗收清單',
  space_id: null, requested_by: 'usr_me', counterpart_id: null, status: 'accepted', expires_at: null,
  decided_at: '2026-12-12T04:00:00.000Z', result_object_id: 'wi_1', created_at: '2026-12-12T04:00:00.000Z', ...extra,
});

const base = { channel: undefined, dmMembers: undefined, group: false, left: false };

test('升級 is offered in public channels only, never in a private one', () => {
  expect(promoteSource({ ...base, kind: 'channel', channel: { visibility: 'public', data_level: 'internal' } })).toEqual(internal);
  expect(promoteSource({ ...base, kind: 'channel', channel: { visibility: 'private', data_level: 'public' } })).toBeUndefined();
  expect(promoteSource({ ...base, kind: 'channel' })).toBeUndefined();
});

test('升級 is offered in a DM between two people, not in a group DM or after the other person left', () => {
  expect(promoteSource({ ...base, kind: 'dm', dmMembers: ['usr_a', 'usr_b'] })).toEqual(dm);
  expect(promoteSource({ ...base, kind: 'dm', dmMembers: ['usr_a', 'usr_b', 'usr_c'], group: true })).toBeUndefined();
  expect(promoteSource({ ...base, kind: 'dm', dmMembers: ['usr_a', 'usr_b'], group: true })).toBeUndefined();
  expect(promoteSource({ ...base, kind: 'dm', dmMembers: ['usr_a', 'usr_b'], left: true })).toBeUndefined();
});

test('a message without any action has no 更多 menu', () => {
  expect(renderToStaticMarkup(<MessageMenu author="Bob" actions={[]} />)).toBe('');
});

test('ticking takes at most 20 messages; unticking always works; 下一步 needs one', () => {
  let picked: ReadonlySet<string> = new Set();
  for (let index = 0; index <= promotionMaxMessages; index += 1) picked = togglePick(picked, 'msg_' + String(index));
  expect(picked.size).toBe(20);
  expect(picked.has('msg_20')).toBe(false);
  expect(togglePick(picked, 'msg_3').size).toBe(19);
  const bar = (count: number, gone = 0) => renderToStaticMarkup(
    <PromoteBar count={count} gone={gone} onNext={nothing} onCancel={nothing} />);
  expect(bar(0)).toMatch(/<button type="button" class="primary" disabled="">下一步/);
  expect(bar(1)).toMatch(/<button type="button" class="primary">下一步/);
  // A ticked message that was removed meanwhile is not sent; the bar and the form say so instead of only counting less.
  expect(bar(1)).not.toContain('不會一起升級');
  expect(bar(1, 2)).toContain('有 2 則選過的訊息已被移除，或不在目前載入的畫面裡，不會一起升級。');
  expect(form(open, { gone: 1 })).toContain('有 1 則選過的訊息已被移除');
});

test('a press on the row ticks its message; one on a link in it, or inside a file opened from it, does not', () => {
  /** An element with its parents: as much of the page as the rule reads. */
  class Part {
    constructor(readonly name: string, readonly parent?: Part) {}
    contains(other: Part): boolean { return other === this || (other.parent !== undefined && this.contains(other.parent)); }
    closest(names: string): Part | null { return names.split(', ').includes(this.name) ? this : this.parent?.closest(names) ?? null; }
  }
  vi.stubGlobal('Element', Part);
  const page = new Part('body');
  const row = new Part('li', page);
  const presses = (target: Part) => pressesRow(row as unknown as Element, target as unknown as EventTarget);
  expect(presses(row)).toBe(true);
  expect(presses(new Part('p', row))).toBe(true);
  expect(presses(new Part('span', new Part('a', row)))).toBe(false);
  expect(presses(new Part('button', row))).toBe(false);
  expect(presses(new Part('div', new Part('section', page)))).toBe(false);
});

test('誰看得到 names the tiers of the copy: the channel level, 內部 for a public channel, 機密 for a DM and for every decision', () => {
  expect(whoReads(internal, 'work_item', 2, tierName)).toBe(`這 2 則訊息會複製成一筆工作項，資料等級是「內部」，${defaultTierLabels.core}、${defaultTierLabels.inner}和${defaultTierLabels.outer}看得到，不只這個頻道的成員。`);
  expect(whoReads({ kind: 'channel', level: 'secret' }, 'work_item', 1, tierName)).toContain(`「極機密」，${defaultTierLabels.core}看得到`);
  expect(whoReads(dm, 'work_item', 1, tierName)).toContain(`「機密」，${defaultTierLabels.core}和${defaultTierLabels.inner}看得到，不只這個私訊裡的人`);
  // A public channel's work item is internal unless a core or inner member picks 公開 (contracts promotionLevels).
  expect(whoReads(open, 'work_item', 1, tierName)).toContain(`資料等級是「內部」，${defaultTierLabels.core}、${defaultTierLabels.inner}和${defaultTierLabels.outer}看得到`);
  // The server: promotions.integration.ts reads a decision made from a public channel as inner (200) and as guest (404).
  expect(whoReads(open, 'decision', 1, tierName)).toBe(`這 1 則訊息會複製成一筆決策，資料等級是「機密」，${defaultTierLabels.core}和${defaultTierLabels.inner}看得到，不只這個頻道的成員。`);
  expect(whoReads(internal, 'work_item', 1, tier => tier === 'outer' ? '夥伴' : tierName(tier))).toContain(`${defaultTierLabels.inner}和夥伴`);
});

test('決策 is off outside 公開 and 內部 channels, with the reason; a DM has no choice and says the other person decides', () => {
  expect(decisionRefusal(open, 'outer', tierName)).toBeUndefined();
  expect(decisionRefusal(internal, 'outer', tierName)).toBeUndefined();
  for (const level of ['confidential', 'secret'] as const) {
    expect(decisionRefusal({ kind: 'channel', level }, 'core', tierName)).toContain('只有資料等級為「公開」或「內部」的頻道，訊息才能升級成決策。');
  }
  const radio = /<input type="radio"[^>]*value="decision"[^>]*>/;
  const closed = form({ kind: 'channel', level: 'confidential' });
  expect(radio.exec(closed)?.[0]).toContain('disabled=""');
  expect(closed).toContain('這個頻道的資料等級是「機密」。只有資料等級為「公開」或「內部」的頻道，訊息才能升級成決策。');
  expect(radio.exec(form(open))?.[0]).not.toContain('disabled');
  expect(radio.exec(form(internal))?.[0]).not.toContain('disabled');
  const asked = form(dm);
  expect(asked).not.toMatch(radio);
  expect(asked).toContain('Bob 同意後才會建立。');
  expect(asked).toContain('7 天沒回應會自動作廢');
  expect(asked).toContain('刪除原本的訊息，不會刪掉已經複製出去的內容。');
  expect(asked).toContain('可能會讀到這段內容');
  expect(asked).toContain('你填的標題和補充，這些人也看得到。');
});

test('someone who would not read the work item is told to ask a member who can, and nothing can be sent', () => {
  const radio = (html: string, value: string) => new RegExp(`<input type="radio"[^>]*value="${value}"[^>]*>`).exec(html)?.[0];
  const refused: [PromoteSource, Tier][] = [
    [open, 'guest'], [internal, 'guest'], [{ kind: 'channel', level: 'confidential' }, 'outer'], [{ kind: 'channel', level: 'secret' }, 'inner'],
  ];
  for (const [source, tier] of refused) {
    const html = form(source, { tier });
    expect(workItemRefusal(source, tier, tierName)).toContain('請找能讀的成員代升。');
    expect(decisionRefusal(source, tier, tierName)).toBe(workItemRefusal(source, tier, tierName));
    expect(html).toContain(`你的身分「${tierName(tier)}」讀不到。請找能讀的成員代升。`);
    expect(radio(html, 'work_item')).toContain('disabled=""');
    expect(radio(html, 'decision')).toContain('disabled=""');
    // Nothing is copied, so the form does not say who would read it.
    expect(html).not.toContain('誰看得到');
    expect(html).not.toContain('<select');
  }
  const allowed: [PromoteSource, Tier][] = [
    [open, 'outer'], [internal, 'outer'], [{ kind: 'channel', level: 'confidential' }, 'inner'], [{ kind: 'channel', level: 'secret' }, 'core'], [dm, 'guest'],
  ];
  for (const [source, tier] of allowed) expect(workItemRefusal(source, tier, tierName)).toBeUndefined();
  // The workspace's own name for the tier.
  expect(workItemRefusal(open, 'guest', tier => tier === 'guest' ? '訪客' : tierName(tier))).toContain('「訪客」');
});

test('決策 stays off until my tier is known, and says so; 工作項 stays', () => {
  const html = form(open, { tier: undefined });
  expect(/<input type="radio"[^>]*value="decision"[^>]*>/.exec(html)?.[0]).toContain('disabled=""');
  expect(/<input type="radio"[^>]*value="work_item"[^>]*>/.exec(html)?.[0]).not.toContain('disabled');
  expect(html).toContain('還在確認你的身分，暫時不能選決策。可以先升級成工作項。');
  // The channel's level is known already: that reason will not go away, so it comes first.
  expect(decisionRefusal({ kind: 'channel', level: 'confidential' }, undefined, tierName)).toContain('資料等級是「機密」');
});

test('only core and inner pick a level, never wider than the channel or one they do not read', () => {
  expect(levelChoices(open, 'work_item', 'core')).toEqual(['public', 'internal', 'confidential', 'secret']);
  expect(levelChoices(open, 'decision', 'inner')).toEqual(['public', 'internal', 'confidential']);
  expect(levelChoices(internal, 'work_item', 'core')).toEqual(['internal', 'confidential', 'secret']);
  expect(levelChoices(internal, 'decision', 'inner')).toEqual(['internal', 'confidential']);
  for (const tier of ['outer', 'guest', undefined] as const) {
    expect(levelChoices(open, 'work_item', tier)).toEqual([]);
    expect(form(open, { tier })).not.toContain('<select');
  }
  // One level left is no choice, and a DM never has one.
  expect(levelChoices({ kind: 'channel', level: 'confidential' }, 'work_item', 'inner')).toEqual([]);
  expect(levelChoices({ kind: 'channel', level: 'secret' }, 'work_item', 'core')).toEqual([]);
  expect(levelChoices(dm, 'work_item', 'core')).toEqual([]);
  expect(form(dm)).not.toContain('<select');
});

test('the level menu starts at the level the server would use, and an 內部 channel does not offer 公開', () => {
  expect(form(open)).toContain('<option value="internal" selected="">內部</option>');
  expect(form(open)).toContain('<option value="public">公開</option>');
  expect(form(internal)).toContain('<option value="internal" selected="">內部</option>');
  expect(form(internal)).not.toContain('<option value="public"');
});

test('公開 and 內部 say who else will read the copy; narrower levels say nothing', () => {
  const menu = (level: DataLevel) => renderToStaticMarkup(<PromoteLevel choices={['public', 'internal', 'confidential', 'secret']} level={level} onChange={nothing} />);
  expect(menu('public')).toContain('選「公開」：訪客也看得到，包含訊息原文。');
  expect(menu('internal')).toContain('選「內部」：外圈看得到。');
  expect(menu('confidential')).not.toContain('promote-level-note');
  expect(menu('secret')).not.toContain('promote-level-note');
});

test('誰看得到 follows the picked level, and tells someone who will not read their own decision', () => {
  expect(whoReads(open, 'work_item', 1, tierName, { level: 'public', tier: 'core' })).toBe(`這 1 則訊息會複製成一筆工作項，資料等級是「公開」，全公司都看得到，包含${defaultTierLabels.guest}。`);
  expect(whoReads(open, 'decision', 1, tierName, { level: 'secret', tier: 'core' })).toContain(`「極機密」，${defaultTierLabels.core}看得到，不只這個頻道的成員`);
  expect(whoReads(internal, 'decision', 1, tierName, { tier: 'outer' })).toContain(`「機密」，${defaultTierLabels.core}和${defaultTierLabels.inner}看得到，建立後你自己看不到。`);
});

test('the filled form hands over the picked level, and none when there was no choice', () => {
  const filled = { target: 'work_item' as const, title: ' 週會結論 ', note: '補充', level: 'confidential' as const };
  expect(promoteDraft({ ...filled, choices: levelChoices(open, 'work_item', 'core') })).toEqual({
    target_kind: 'work_item', title: '週會結論', note: '補充', data_level: 'confidential',
  });
  expect(promoteDraft({ ...filled, choices: levelChoices(open, 'work_item', 'outer') })).toEqual({
    target_kind: 'work_item', title: '週會結論', note: '補充',
  });
});

test('a picked level is sent for a channel; no level is sent without a choice', () => {
  const draft = { target_kind: 'decision' as const, title: '週會結論', note: ' ' };
  const channel = { kind: 'channel' as const, id: 'chn_1' };
  expect(promoteInput(channel, ['msg_1'], { ...draft, data_level: 'internal' })).toEqual({
    source_kind: 'channel', channel_id: 'chn_1', message_ids: ['msg_1'], target_kind: 'decision', title: '週會結論', data_level: 'internal',
  });
  expect(promoteInput(channel, ['msg_1'], { ...draft, note: '補充' })).toEqual({
    source_kind: 'channel', channel_id: 'chn_1', message_ids: ['msg_1'], target_kind: 'decision', title: '週會結論', note: '補充',
  });
});

test('no level is sent for a DM, even when the draft holds one', () => {
  expect(promoteInput({ kind: 'dm', id: 'dm_1' }, ['dmm_1'], { target_kind: 'work_item', title: '週會結論', note: '', data_level: 'public' })).toEqual({
    source_kind: 'dm', dm_id: 'dm_1', message_ids: ['dmm_1'], target_kind: 'work_item', title: '週會結論',
  });
});

test('while sending every button is locked; a refusal is shown in the form', () => {
  const html = form(internal, { busy: true });
  expect(html).toContain('送出中…');
  expect(html.match(/<button[^>]*disabled=""/g)).toHaveLength(3);
  expect(form(internal, { error: '選的訊息有已刪除的，請重新選取。' })).toContain('role="alert">選的訊息有已刪除的，請重新選取。');
});

test('the result links to what was made; a DM request says it waits', () => {
  const result = (answer: Parameters<typeof PromoteResult>[0]['answer']) => renderToStaticMarkup(<PromoteResult answer={answer} onClose={nothing} />);
  expect(result({ promotion: summary(), object_id: 'wi_1' })).toContain('已建立工作項「驗收清單」。<a href="#/work-items">查看工作項</a>');
  expect(result({ promotion: summary({ target_kind: 'decision' }), object_id: 'dec_1' })).toContain('<a href="#/decision/dec_1">查看決策</a>');
  const waiting = result({ promotion: summary({ status: 'pending', source_kind: 'dm' }) });
  expect(waiting).toContain('等對方同意後才會建立工作項');
  expect(waiting).not.toContain('<a ');
});

const answer = (status: number, body: unknown) => {
  const fetched = vi.fn<typeof fetch>(() => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })));
  vi.stubGlobal('fetch', fetched);
  return fetched;
};
const input = { source_kind: 'channel' as const, channel_id: 'chn_1', message_ids: ['msg_1'], target_kind: 'work_item' as const, title: '驗收清單' };

test('the client posts the contract shape, reads my lists and answers requests', async () => {
  let fetched = answer(201, { promotion: summary(), object_id: 'wi_1' });
  await expect(httpPromotions.promote(input)).resolves.toMatchObject({ object_id: 'wi_1' });
  expect(fetched.mock.calls[0]?.[0]).toBe('/api/promotions');
  expect(JSON.parse(fetched.mock.calls[0]?.[1]?.body as string)).toEqual(input);
  fetched = answer(200, { items: [summary()] });
  await expect(httpPromotions.list({ role: 'to_me', status: 'pending' })).resolves.toHaveLength(1);
  expect(fetched.mock.calls[0]?.[0]).toBe('/api/promotions?role=to_me&limit=20&status=pending');
  fetched = answer(200, { promotion: summary({ status: 'declined', result_object_id: null }) });
  await httpPromotions.decide('prm_1', 'decline');
  expect(fetched.mock.calls[0]?.[0]).toBe('/api/promotions/prm_1/decline');
  expect(fetched.mock.calls[0]?.[1]?.method).toBe('POST');
  expect(fetched.mock.calls[0]?.[1]?.body).toBe('{}');
  expect(new Headers(fetched.mock.calls[0]?.[1]?.headers).get('content-type')).toBe('application/json');
});

test('409 and 400 show the server’s own reason; other failures and an unreadable body show ours', async () => {
  const error = (code: string, message: string) => ({ error: { code, message, retryable: false } });
  answer(409, error('CONFLICT', '只有資料等級為「公開」或「內部」的頻道，訊息才能升級成決策。'));
  await expect(httpPromotions.promote(input)).rejects.toMatchObject({ status: 409, code: 'CONFLICT', message: '只有資料等級為「公開」或「內部」的頻道，訊息才能升級成決策。' });
  answer(400, error('BAD_REQUEST', '選的訊息合計太長，請少選幾則。'));
  await expect(httpPromotions.promote(input)).rejects.toMatchObject({ message: '選的訊息合計太長，請少選幾則。' });
  answer(404, error('NOT_FOUND', '找不到這筆記錄。'));
  await expect(httpPromotions.promote(input)).rejects.toMatchObject({ message: '找不到選的訊息，或你沒有權限。請重新選取。' });
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('<html>', { status: 409 }))));
  await expect(httpPromotions.promote(input)).rejects.toMatchObject({ message: '目前狀態無法執行這項變更。請重新整理後再試。' });
});

test('the fake data follows the contract: three requests, a channel promotion, the level rule, a DM request', async () => {
  const api = createMockChat({ id: 'usr_me', name: '我' });
  const promotions = api.promotions;
  const [dmRow] = await api.dms();
  const channels = await api.channels();
  const product = channels.find(item => item.name === '產品');
  const casual = channels.find(item => item.name === '閒聊');
  if (!promotions || !dmRow || !product || !casual) throw new Error('mock rows');
  const toMe = promotionList.parse({ items: await promotions.list({ role: 'to_me' }) }).items;
  const byMe = promotionList.parse({ items: await promotions.list({ role: 'by_me' }) }).items;
  expect(toMe.map(item => item.status)).toEqual(['pending']);
  expect(byMe.map(item => item.status)).toEqual(['pending', 'expired']);

  const [line] = (await api.messages(product.id, { topic: 'S2 驗收' })).items;
  if (!line) throw new Error('mock message');
  const fromProduct = { source_kind: 'channel' as const, channel_id: product.id, message_ids: [line.id], title: '驗收' };
  expect(promotionMade.parse(await promotions.promote({ ...fromProduct, target_kind: 'work_item' })).promotion.status).toBe('accepted');
  expect(promotionMade.parse(await promotions.promote({ ...fromProduct, target_kind: 'decision' })).object_id).toMatch(/^dec_/);
  await expect(promotions.promote({ ...fromProduct, target_kind: 'work_item', data_level: 'public' })).rejects.toMatchObject({ status: 409 });
  const closed = await api.createChannel({ name: '機密', description: '', visibility: 'public', data_level: 'confidential' });
  const secretLine = await api.sendMessage(closed.id, '一般', '假資料。');
  await expect(promotions.promote({ source_kind: 'channel', channel_id: closed.id, message_ids: [secretLine.id], target_kind: 'decision', title: '驗收' }))
    .rejects.toMatchObject({ status: 409 });
  await api.joinChannel(casual.id, 'usr_me');
  const said = await api.sendMessage(casual.id, '午餐', '週五吃麵。');
  const made = promotionMade.parse(await promotions.promote({ source_kind: 'channel', channel_id: casual.id, message_ids: [said.id], target_kind: 'decision', title: '週五' }));
  expect(made.object_id).toMatch(/^dec_/);

  const asked = (await api.dmMessages(dmRow.id, {})).items.at(-1);
  if (!asked) throw new Error('mock DM message');
  const request = promotionResult.parse(await promotions.promote({ source_kind: 'dm', dm_id: dmRow.id, message_ids: [asked.id], target_kind: 'work_item', title: '回覆' }));
  expect(request.promotion).toMatchObject({ status: 'pending', result_object_id: null });
  // Only the asked person accepts; the asker may withdraw, once.
  await expect(promotions.decide(request.promotion.id, 'accept')).rejects.toMatchObject({ status: 404 });
  await expect(promotions.decide(request.promotion.id, 'withdraw')).resolves.toMatchObject({ promotion: { status: 'withdrawn' } });
  await expect(promotions.decide(request.promotion.id, 'withdraw')).rejects.toMatchObject({ status: 409 });
});

test('送出 stays off while what was picked is refused (the level or my tier changed)', () => {
  const base = { count: 2, title: '週會結論', busy: false, refusal: undefined };
  expect(promoteReady(base)).toBe(true);
  expect(promoteReady({ ...base, refusal: '不能升級的原因' })).toBe(false);
  expect(promoteReady({ ...base, title: '  ' })).toBe(false);
  expect(promoteReady({ ...base, count: 0 })).toBe(false);
  expect(promoteReady({ ...base, busy: true })).toBe(false);
});
