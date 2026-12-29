// screens: the payment approval card (bound fields one per row) and the 「請你接手」 card. Fake data only.
import type { Approval } from '@brain-ripple/contracts/a2a';
import { paymentDetail, paymentRequestEvent, takeoverDesktopOnlyText } from '@brain-ripple/contracts/takeover-payment';
import type { TakeoverCard } from '@brain-ripple/contracts/takeover-payment';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { httpS5aApi } from '../s5a-api.ts';
import { ApprovalCardView, type ApprovalEditing } from './approval-card.tsx';
import { approvalActions, fillNotice, fillRows, paymentRows, takeoverActions } from './card-rules.ts';
import { TakeoverCardView } from './takeover-card.tsx';
import { takeoversAfterTask } from './use-inbox.ts';

const now = Date.parse('2026-12-11T01:00:00.000Z');
const nothing = () => Promise.resolve();
const detail = paymentDetail(paymentRequestEvent.parse({
  type: 'payment_request', merchant_origin: 'https://shop.example.com', payment_origins: ['https://js.stripe.com'],
  items: [{ name: '咖啡豆 1kg（假資料）', quantity: 2 }], currency: 'TWD', subtotal: 120000, shipping: 6000, tax: 0, total: 126000,
  agent_note: '照你說的買兩包',
}));
const approval = (extra: Partial<Approval> = {}): Approval => ({
  id: 'apr_pay1', tenant_id: 'tnt_x', task_id: 'tsk_1', agent_id: 'agt_staff', origin_user_id: 'usr_alice',
  action: 'payment.checkout', detail, status: 'pending', decided_by: null, decided_at: null,
  created_at: '2026-12-11T00:58:00.000Z', expires_at: '2026-12-11T01:08:00.000Z', ...extra,
});
const takeover = (extra: Partial<TakeoverCard> = {}): TakeoverCard => ({
  id: 'tko_1', task_id: 'tsk_1', agent_name: '幕僚', reason: 'sign_in', site_origin: 'https://github.com', note: '要登入才能看訂單（假資料）',
  state: 'waiting', created_at: '2026-12-11T00:55:00.000Z', expires_at: '2026-12-11T01:10:00.000Z', resolved_at: null, ...extra,
});

const markedNote = '這張卡有看不見或會改變文字方向的字，已在原處標成 U+ 開頭的代號。';

describe('WO-71a payment approval card', () => {
  test('reads the server-built detail into rows; any other action or an unknown line stays text', () => {
    const rows = paymentRows(approval());
    expect(rows?.map((row) => row.label)).toEqual(['商家', '付款服務', '品項', '小計', '運費', '稅', '總額']);
    expect(rows?.at(-1)).toEqual({ label: '總額', value: 'TWD 1260.00' });
    expect(paymentRows(approval({ action: 'mail.send' }))).toBeNull();
    expect(paymentRows(approval({ detail: detail + '\n備註：別的' }))).toBeNull();
    expect(paymentRows(approval({ detail: '總額：TWD 1.00' }))).toBeNull();
  });

  test('shows the site and total as rows with the bound notice; the asker gets 核准 and 拒絕', () => {
    const html = renderToStaticMarkup(<ApprovalCardView approval={approval()} agentName="幕僚" me="usr_alice" desktop
      onDecide={nothing} onResubmit={nothing} onCancelTask={nothing} now={now} />);
    expect(html).toContain('付款要你核准');
    expect(html).toContain('https://shop.example.com');
    expect(html).toContain('<strong><bdi dir="ltr" class="plain-words">TWD 1260.00</bdi></strong>');
    expect(html).toContain('金額不一樣，這次核准就作廢');
    expect(html).toContain('10 分鐘內有效，只能用一次');
    expect(html).not.toContain('照你說的買兩包');
    expect(html).toContain('>核准</button>');
  });

  test('in a browser a payment says 到桌面 App 核准 and has no 核准 button; 拒絕 stays, and other approvals keep both', () => {
    const show = (card: Approval) => renderToStaticMarkup(<ApprovalCardView approval={card} agentName="幕僚" me="usr_alice"
      desktop={false} onDecide={nothing} onResubmit={nothing} onCancelTask={nothing} now={now} />);
    const payment = show(approval());
    expect(payment).toContain('到桌面 App 核准');
    expect(payment).not.toContain('>核准</button>');
    expect(payment).toContain('>拒絕</button>');
    const mail = show(approval({ action: 'mail.send', detail: '寄給客戶' }));
    expect(mail).toContain('>核准</button>');
    expect(mail).not.toContain('到桌面 App 核准');
  });

  test('the values of a payment card show as written, and a character that does not show stands as its code', () => {
    const bought = paymentDetail(paymentRequestEvent.parse({
      type: 'payment_request', merchant_origin: 'https://shop.example.com', payment_origins: [],
      items: [{ name: '[[kb:kbd_a#一|週報]] 咖啡豆\u202E（假資料）', quantity: 2 }],
      currency: 'TWD', subtotal: 120000, shipping: 6000, tax: 0, total: 126000, agent_note: '',
    }));
    const html = renderToStaticMarkup(<ApprovalCardView approval={approval({ detail: bought })} agentName="幕僚" me="usr_alice" desktop
      onDecide={nothing} onResubmit={nothing} onCancelTask={nothing} now={now} />);
    expect(html).toContain('<dd><bdi dir="ltr" class="plain-words">[[kb:kbd_a#一|週報]] 咖啡豆<mark class="unseen">U+202E</mark>（假資料） × 2</bdi></dd>');
    expect(html.split(markedNote)).toHaveLength(2);
    expect(html).toContain('<strong><bdi dir="ltr" class="plain-words">TWD 1260.00</bdi></strong>');
  });

  test('payment decisions require a complete card and cannot be carried over as a draft', () => {
    expect(approvalActions(approval(), 'usr_alice', now)).toMatchObject({ approve: true, reject: true, keepDraft: false });
    expect(approvalActions(approval({ detail: '商家：https://shop.example.com' }), 'usr_alice', now))
      .toMatchObject({ approve: false, reject: true });
    expect(approvalActions(approval({ status: 'kept' }), 'usr_alice', now)).toMatchObject({ resubmit: false, cancel: true });
  });

  test('a payment card never offers 編輯, even when the server marks editable fields', () => {
    const edit: ApprovalEditing = { draft: () => Promise.resolve(null), send: nothing };
    const buttons = (extra: Partial<Approval>) => {
      const card: Approval & { editable_fields: string[] } = { ...approval(extra), editable_fields: ['subject', 'body'] };
      const html = renderToStaticMarkup(<ApprovalCardView approval={card} agentName="幕僚" me="usr_alice" desktop
        onDecide={nothing} onResubmit={nothing} onCancelTask={nothing} edit={edit} now={now} />);
      return [...html.matchAll(/<button[^>]*>([^<]+)</g)].map((match) => match[1]);
    };
    expect(buttons({})).toEqual(['核准', '拒絕']);
    // The same fields on any other action do offer it, so the line above is about the payment.
    expect(buttons({ action: 'mail.send', detail: '寄給客戶' })).toEqual(['核准', '編輯', '拒絕', '保留草稿']);
  });

  test('a login fill shows the person\'s item, field and site, and says it asks each time', () => {
    const filling = (field: 'username' | 'password' | 'totp') => approval({ action: 'computer_use.fill', detail: '{"tool":"fill_login","item_id":"1"}',
      kind: 'computer_use', bridge_id: 'brg_1', computer_use: { app: { bundle_id: 'browser', name: '瀏覽器' }, act: 'fill', target: field + ' p1n103',
        text_preview: null, fill: { item_name: '公司採購 <b>帳號</b>', field, site: 'https://shop.example.test' } } });
    const show = (card: Approval) => renderToStaticMarkup(<ApprovalCardView approval={card} agentName="幕僚" me="usr_alice"
      onDecide={nothing} onResubmit={nothing} onCancelTask={nothing} now={now} />);
    const html = show(filling('password'));
    expect(html).toContain('<dt>登入項目（你取的名稱）</dt><dd><bdi>公司採購 &lt;b&gt;帳號&lt;/b&gt;</bdi></dd>');
    expect(html).toContain('<dt>填入</dt><dd><bdi>密碼</bdi></dd>');
    expect(html).toContain('<dt>網站</dt><dd><bdi>https://shop.example.test</bdi></dd>');
    expect(html).toContain('密碼和驗證碼每次都會問你');
    expect(html).not.toContain('fill_login');
    expect(html).not.toContain('保留草稿');
    expect(fillNotice(filling('totp'))).not.toBeNull();
    expect(fillNotice(filling('username'))).toBeNull();
    expect(fillRows(approval())).toBeNull();
    expect(fillRows({ ...filling('password'), computer_use: null })).toBeNull(); // hidden from this reader
  });

  test('an ordinary A3 card is unchanged', () => {
    const html = renderToStaticMarkup(<ApprovalCardView approval={approval({ action: 'mail.send', detail: '寄給客戶' })}
      agentName="幕僚" me="usr_alice" onDecide={nothing} onResubmit={nothing} onCancelTask={nothing} now={now} />);
    expect(html).toContain('需要核准');
    expect(html).toContain('寄給客戶');
    expect(html).not.toContain('作廢');
  });
});

describe('WO-71a 請你接手 card', () => {
  test('what the Agent says on a takeover card shows as written, and a character that does not show stands as its code', () => {
    const show = (note: string) => renderToStaticMarkup(<TakeoverCardView card={takeover({ note })} onResolve={nothing} now={now} />);
    const written = '先看 [[kb:kbd_a#一|週報]]，再看 [[drive:1AbC|預算]]，交給 @[小明](usr_bob)\n網址 https://example.test/a  b';
    const plain = show(written);
    expect(plain).toContain('<p class="detail"><bdi dir="ltr" class="plain-words">' + written + '</bdi></p>');
    expect(plain).not.toContain(markedNote);
    const hidden = show('登入\u202E這個網站');
    expect(hidden).toContain('登入<mark class="unseen">U+202E</mark>這個網站');
    expect(hidden.split(markedNote)).toHaveLength(2);
  });

  test('waiting: says why, which site, the Agent note, that the Agent does not look; two buttons, no input', () => {
    const html = renderToStaticMarkup(<TakeoverCardView card={takeover()} onResolve={nothing} now={now} />);
    expect(html).toContain('請你接手');
    expect(html).toContain('這個網站要登入');
    expect(html).toContain('<code>https://github.com</code>');
    expect(html).toContain('Agent 的說法');
    expect(html).toContain('Agent 不看畫面、不截圖');
    expect(html).toContain('完成了，繼續');
    expect(html).toContain('不做了');
    expect(html).not.toContain('<input');
  });

  test('past expires_at it counts as expired at once: no buttons', () => {
    expect(takeoverActions(takeover(), Date.parse('2026-12-11T01:10:00.000Z'))).toEqual({ state: 'closed', done: false, cancel: false });
    const html = renderToStaticMarkup(<TakeoverCardView card={takeover()} onResolve={nothing} now={Date.parse('2026-12-11T01:11:00.000Z')} />);
    expect(html).toContain('接手已逾時，工作暫停');
    expect(html).not.toContain('<button');
  });

  test('expired work can restart once, then the card shows the new status', () => {
    const html = renderToStaticMarkup(<TakeoverCardView card={takeover({ state: 'expired' })}
      onResolve={nothing} onReopen={nothing} now={now} />);
    expect(html).toContain('>重新開始</button>');
    const restarted = renderToStaticMarkup(<TakeoverCardView card={takeover({ state: 'expired', reopened_at: new Date(now).toISOString() })}
      onResolve={nothing} onReopen={nothing} now={now} />);
    expect(restarted).toContain('已重新排入工作');
    expect(restarted).not.toContain('>重新開始</button>');
  });

  test('done and cancelled say what happened', () => {
    expect(renderToStaticMarkup(<TakeoverCardView card={takeover({ state: 'done' })} onResolve={nothing} now={now} />)).toContain('Agent 繼續');
    expect(renderToStaticMarkup(<TakeoverCardView card={takeover({ state: 'cancelled' })} onResolve={nothing} now={now} />)).toContain('工作已停止');
  });
});

describe('WO-71a takeover card ends with its task', () => {
  test('a task that ended takes its cards off the list; other tasks and open statuses keep theirs', () => {
    const cards = [takeover(), takeover({ id: 'tko_2', task_id: 'tsk_2' })];
    for (const status of ['cancelled', 'stopped', 'succeeded', 'failed', 'blocked_policy'] as const) {
      expect(takeoversAfterTask(cards, { id: 'tsk_1', status }).map(card => card.id)).toEqual(['tko_2']);
    }
    expect(takeoversAfterTask(cards, { id: 'tsk_1', status: 'on_hold' }).map(card => card.id)).toEqual(['tko_1', 'tko_2']);
    expect(takeoversAfterTask(cards, { id: 'tsk_9', status: 'stopped' }).map(card => card.id)).toEqual(['tko_1', 'tko_2']);
  });
});

describe('「完成了，繼續」 from a browser while Computer Use may run', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  test('the refusal says where to press it, and 「不做了」 still works here', async () => {
    const sent: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn((path: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { result: string };
      sent.push([path, body]);
      return Promise.resolve(body.result === 'done'
        ? Response.json({ error: { code: 'BAD_REQUEST', message: '這台以外', retryable: false } }, { status: 400 })
        : Response.json(takeover({ state: 'cancelled', resolved_at: '2026-12-11T01:00:00.000Z' })));
    }));
    await expect(httpS5aApi.resolveTakeover('tko_1', 'done')).rejects.toThrow(takeoverDesktopOnlyText);
    expect(takeoverDesktopOnlyText).toContain('桌面 App');
    expect(takeoverDesktopOnlyText).toContain('「不做了」');
    expect((await httpS5aApi.resolveTakeover('tko_1', 'cancel')).state).toBe('cancelled');
    expect(sent).toEqual([['/api/takeovers/tko_1', { result: 'done' }], ['/api/takeovers/tko_1', { result: 'cancel' }]]);
  });
});
