import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test, vi } from 'vitest';
import type { Channel } from '@brain-ripple/contracts/chat';
import { memberRequestChannelPreview, memberRequestComment, memberRequestOwn, memberRequestReview } from '@brain-ripple/contracts/member-requests';

import { ApiFailure } from './api.ts';
import {
  ChannelPreview, channelsToAddTo, decisionOf, MemberRequestDialog, memberRequestCards, memberRequestRead, MyRequests, ownState,
  RequestChoices, RequestCommentBox, RequestsToDecide, RequestThread, sendDecision,
} from './member-requests.tsx';
import type { MemberRequests, RequestChoice } from './member-requests.tsx';
import { createMockMemberRequests } from './mock-member-requests.ts';

// FAKE: made-up people, channels and requests.
const time = '2026-12-17T01:00:00.000Z';
const carol = { id: 'usr_carol', name: 'Carol' };
const bob = { id: 'usr_bob', name: 'Bob' };
const mail = (person: typeof carol) => ({ ...person, email: person.name.toLowerCase() + '@example.test' });
const review = (extra: object = {}) => memberRequestReview.parse({
  view: 'reviewer', id: 'mcr_' + 'a'.repeat(32), subject: mail(carol), requester: mail(bob), from_tier: 'outer', current_tier: 'outer',
  to_tier: 'inner', status: 'open', outcome: null, created_at: time, decided_at: null, decided_by: null, snoozed_until: null,
  comments_visible_to_requester: true, ...extra,
});
const own = (extra: object = {}) => memberRequestOwn.parse({
  view: 'requester', id: 'mcr_' + 'b'.repeat(32), subject: carol, to_tier: 'inner', state: 'open', created_at: time, decided_at: null, ...extra,
});
const comment = (letter: string, author: typeof carol, extra: object = {}) => memberRequestComment.parse({
  id: 'mcc_' + letter.repeat(32), author, body: '留言 ' + letter, created_at: time, removed: false, removed_by_reviewer: false, ...extra,
});
const channel = (id: string, extra: Partial<Channel> = {}) => ({
  id: 'chn_' + id, name: id, my_role: 'owner', archived: false, unit: null, data_level: 'internal', ...extra,
}) as Channel;
const preview = (extra: object = {}) => memberRequestChannelPreview.parse({
  channel: { id: 'chn_site', name: '官網改版', visibility: 'private', data_level: 'internal' }, has_messages: true, has_files: false,
  folders: ['產品規格', ''], has_shared_docs: true, preview_version: 'f'.repeat(64), ...extra,
});
const requests = (extra: Partial<MemberRequests> = {}): MemberRequests => ({
  failed: false, toDecide: [], waiting: [], ended: [], core: true, reload: vi.fn(), settings: undefined, isAdmin: true, channels: [],
  api: createMockMemberRequests(), ...extra,
});
const html = (element: ReactElement) => renderToStaticMarkup(element).replaceAll('<!-- -->', '');

describe('what is asked for and shown', () => {
  test('core asks for what waits, colleagues for their own; a guest or somebody not known yet asks for nothing', async () => {
    const list = vi.fn(() => Promise.resolve([]));
    await memberRequestRead({ list }, 'guest');
    await memberRequestRead({ list }, undefined);
    expect(list).not.toHaveBeenCalled();
    await memberRequestRead({ list }, 'core');
    await memberRequestRead({ list }, 'outer');
    expect(list.mock.calls).toEqual([[true], [false]]);
  });

  test('a failed read is said as failed and nothing read before stays; only open requests wait for a decision', () => {
    const data = [review(), review({ id: 'mcr_' + 'c'.repeat(32), status: 'declined', decided_at: time }), own(), own({ state: 'closed', decided_at: time })];
    const read = memberRequestCards({ data, error: undefined });
    expect([read.failed, read.toDecide.length, read.waiting.length, read.ended.length]).toEqual([false, 1, 1, 1]);
    const failed = memberRequestCards({ data, error: new Error('offline') });
    expect([failed.failed, failed.toDecide.length, failed.waiting.length, failed.ended.length]).toEqual([true, 0, 0, 0]);
  });

  test('the card to decide says who asked for whom and how much more that person could see, without an email', () => {
    const card = html(<RequestsToDecide requests={requests({ toDecide: [review()] })} onOpen={vi.fn()} />);
    expect(card).toContain('<h3>Carol想改成主管</h3>');
    expect(card).toContain('Bob提出・改完後最高看得到「機密」資料');
    expect(card).toContain('>先討論</button>');
    expect(card).toContain('>查看</button>');
    expect(card).not.toContain('example.test');
    expect(html(<RequestsToDecide requests={requests({ toDecide: [review({ requester: mail(carol) })] })} onOpen={vi.fn()} />)).toContain('自己提出・');
  });

  test('who asked sees only how their request stands: waiting, a new tier, added to a channel, or closed', () => {
    expect(ownState(own(), undefined)).toBe('處理中');
    expect(ownState(own({ state: 'tier_changed' }), undefined)).toBe('已改成主管');
    expect(ownState(own({ state: 'channel_added' }), undefined)).toBe('已加進頻道，身分沒有變');
    expect(ownState(own({ state: 'closed' }), undefined)).toBe('已結案');
    const mine = html(<MyRequests requests={requests({ core: false, waiting: [own()], ended: [own({ state: 'closed', decided_at: time })] })} onOpen={vi.fn()} />);
    expect(mine).toContain('你提出的・處理中，等管理員決定');
    expect(mine).toContain('你的申請有結果了（1）');
    expect(mine).toContain('：已結案');
  });

  test('a failed read is said once, in the column it belongs to', () => {
    const failed = requests({ failed: true });
    expect(html(<RequestsToDecide requests={failed} onOpen={vi.fn()} />)).toContain('讀不到改身分的申請。');
    expect(html(<MyRequests requests={failed} onOpen={vi.fn()} />)).toBe('');
    const colleague = requests({ failed: true, core: false });
    expect(html(<RequestsToDecide requests={colleague} onOpen={vi.fn()} />)).toBe('');
    expect(html(<MyRequests requests={colleague} onOpen={vi.fn()} />)).toContain('讀不到你提出的申請。');
  });
});

describe('the three choices', () => {
  const choices = (extra: { request?: ReturnType<typeof review>; choice?: RequestChoice; channelId?: string; isAdmin?: boolean; channels?: Channel[];
    shown?: ReturnType<typeof preview>; error?: unknown } = {}) => html(
    <RequestChoices request={extra.request ?? review()} choice={extra.choice} channelId={extra.channelId ?? ''} busy={false}
      requests={{ channels: extra.channels ?? [channel('site')], isAdmin: extra.isAdmin ?? true, settings: undefined }}
      preview={{ data: extra.shown, error: extra.error }} onChoice={vi.fn()} onChannel={vi.fn()} />);
  const disabled = (page: string) => [...page.matchAll(/<input type="radio"[^>]* value="([a-z]+)"[^>]*>/g)]
    .filter(match => match[0].includes('disabled=""')).map(match => match[1]);

  test('always the same three, in the same order, each saying what it does', () => {
    const page = choices();
    expect([...page.matchAll(/<strong>([^<]+)<\/strong>/g)].map(match => match[1])).toEqual(['只加進一個頻道', '改成主管', '都不要']);
    expect(page).toContain('改成主管後，Carol 最高看得到「機密」資料，不會自動加入頻道。');
    expect(disabled(page)).toEqual([]);
  });

  test('only a channel owner can add somebody: said before pressing, and with no channel of my own it cannot be picked', () => {
    expect(choices()).toContain('只有頻道擁有者能加人，所以這裡只列出你擁有的頻道。');
    const none = choices({ channels: [] });
    expect(none).toContain('你目前沒有擁有的頻道。');
    expect(disabled(none)).toEqual(['channel']);
    expect(channelsToAddTo([channel('mine'), channel('member', { my_role: 'member' }), channel('public', { my_role: null }),
      channel('old', { archived: true }), channel('unit', { unit: { id: 'ou_1', kind: 'department' } })])
      .map(item => item.id)).toEqual(['chn_mine']);
  });

  test("only the workspace's admin can make somebody core; another core member is told so", () => {
    const request = review({ from_tier: 'inner', current_tier: 'inner', to_tier: 'core' });
    expect(disabled(choices({ request, isAdmin: true }))).toEqual([]);
    const other = choices({ request, isAdmin: false });
    expect(disabled(other)).toEqual(['tier']);
    expect(other).toContain('只有主要管理員能把人改成管理員。');
  });

  test('a picked channel lists everything the person will see there; a refusal says why instead', () => {
    const page = choices({ choice: 'channel', channelId: 'chn_site', shown: preview() });
    expect(page).toContain('加進後，Carol會看到 # 官網改版（私人頻道，「內部」等級）的：');
    expect(page).toContain('<li>到現在為止的訊息</li>');
    expect(page).not.toContain('<li>頻道裡的檔案</li>');
    expect(page).toContain('<li>綁在這個頻道的知識庫資料夾：「產品規格」、「共用」</li>');
    expect(page).toContain('<li>分享到這個頻道的文件</li>');
    expect(page).toContain('之後新增的也看得到。Carol的身分不會變。');
    expect(html(<ChannelPreview name="Carol" preview={preview({ has_messages: false, folders: [], has_shared_docs: false })} />))
      .toContain('現在還沒有訊息、檔案或文件。');
    const refused = choices({ choice: 'channel', channelId: 'chn_site', error: new ApiFailure(403, { 403: '對方的身分讀不到這個頻道的等級。' }) });
    expect(refused).toContain('對方的身分讀不到這個頻道的等級。');
    expect(refused).not.toContain('會看到 #');
  });

  test('nothing can be confirmed before a choice, nor a channel before its content was shown; what is sent is what was shown', () => {
    const request = review();
    expect(decisionOf(request, undefined, undefined)).toBeUndefined();
    expect(decisionOf(request, 'channel', undefined)).toBeUndefined();
    expect(decisionOf(request, 'channel', preview())).toEqual({ choice: 'channel', expected_tier: 'outer', channel_id: 'chn_site', preview_version: 'f'.repeat(64) });
    expect(decisionOf(request, 'tier', undefined)).toEqual({ choice: 'tier', expected_tier: 'outer', to_tier: 'inner' });
    expect(decisionOf(request, 'none', undefined)).toBe('decline');
  });
});

describe('sending a decision', () => {
  test('nothing is sent when the press is not confirmed as a person', async () => {
    const send = vi.fn(() => Promise.resolve());
    const onStale = vi.fn();
    await expect(sendDecision({ human: Promise.reject(new Error('not a person')), send, onStale })).rejects.toThrow('not a person');
    expect(send).not.toHaveBeenCalled();
    expect(onStale).not.toHaveBeenCalled();
  });

  test('refused because something changed: everything is read again and the reason is said; a lost connection changes nothing', async () => {
    for (const status of [403, 404, 409]) {
      const onStale = vi.fn();
      const send = () => Promise.reject(new ApiFailure(status));
      await expect(sendDecision({ human: Promise.resolve(), send, onStale })).rejects.toBeInstanceOf(ApiFailure);
      expect(onStale).toHaveBeenCalledOnce();
    }
    const onStale = vi.fn();
    await expect(sendDecision({ human: Promise.resolve(), send: () => Promise.reject(new TypeError('offline')), onStale })).rejects.toThrow('offline');
    expect(onStale).not.toHaveBeenCalled();
  });
});

describe('the discussion', () => {
  const thread = (me: string, reviewer: boolean) => html(<RequestThread me={me} reviewer={reviewer} busy={false} onRemove={vi.fn()} comments={[
    comment('a', bob), comment('d', carol), comment('e', bob, { body: '', removed: true }),
    comment('f', bob, { body: '', removed: true, removed_by_reviewer: true }),
  ]} />);

  test('a removed comment says who took it away; a removed one cannot be removed again', () => {
    const page = thread('usr_alice', true);
    expect(page).toContain('>已移除</p>');
    expect(page).toContain('>已由管理員移除</p>');
    expect(page.split('>移除</button>')).toHaveLength(3);
  });

  test('who asked can take away only their own comments', () => {
    expect(thread('usr_bob', false).split('>移除</button>')).toHaveLength(2);
    expect(thread('usr_nobody', false)).not.toContain('>移除</button>');
  });

  test('the box always says who else reads it', () => {
    const box = (reviewer: boolean) => html(<RequestCommentBox reviewer={reviewer} draft="" busy={false} first onDraft={vi.fn()} onSend={vi.fn()} />);
    expect(box(true)).toContain('<p id="request-comment-seen" class="muted">提出的人也看得到</p>');
    expect(box(true)).toContain('aria-describedby="request-comment-seen"');
    expect(box(false)).toContain('管理員都看得到');
  });
});

describe('the dialog', () => {
  const dialog = (request: ReturnType<typeof review> | ReturnType<typeof own>, core: boolean) => html(
    <MemberRequestDialog opened={{ request, talk: false }} requests={requests({ core })} me="usr_alice" onDone={vi.fn()} onClose={vi.fn()} />);

  test('who decides sees who it is about and who can read along; nothing can be pressed before the discussion is read', () => {
    const page = dialog(review(), true);
    expect(page).toContain('Carol（carol@example.test），現在是同事');
    expect(page).toContain('Bob（bob@example.test）提出');
    expect(page).toContain('只有管理員和提出的人看得到這段討論');
    expect(page).toContain('<fieldset disabled="">');
    expect(page).toMatch(/<button type="button" class="primary" disabled="">先選一個<\/button>/);
    expect(page).toContain('>之後再決定</button>');
    expect(page).not.toContain('撤回申請');
  });

  test('who asked gets the discussion and 撤回, no choices; a closed request says how it ended and takes no decision', () => {
    const page = dialog(own(), false);
    expect(page).toContain('只有管理員和你看得到這段討論');
    expect(page).toContain('撤回申請');
    expect(page).not.toMatch(/fieldset|之後再決定|先選一個/);
    const closed = dialog(review({ status: 'applied', outcome: 'channel', decided_at: time }), true);
    expect(closed).toContain('這筆申請已經結案：已加進頻道，身分沒有變。');
    expect(closed).not.toMatch(/fieldset|之後再決定|先選一個|textarea/);
  });
});
