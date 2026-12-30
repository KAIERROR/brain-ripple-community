// The owner of an Agent whose question was held back may send it, edited or not.
// The card keeps state, and the web unit tests have no DOM, so `react` here is the real one with the hooks the card
// uses kept in a list: show() draws the card again with what the presses left behind.
import { renderToStaticMarkup } from 'react-dom/server';
import type * as React from 'react';
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { decisionCardReleaseRefusal } from '@brain-ripple/contracts/a2a';
import type { DecisionCard } from '@brain-ripple/contracts/a2a';
import type { Agent } from '@brain-ripple/contracts/agents';
import { desktopConfirm } from '@brain-ripple/contracts/desktop';

import type { AgentsState } from './use-agents.ts';

const hooks = vi.hoisted(() => ({ on: false, slots: [] as unknown[], at: 0 }));
vi.mock('react', async importOriginal => {
  const real = await importOriginal<typeof React>();
  const slot = (make: () => unknown) => {
    const index = hooks.at++;
    if (!(index in hooks.slots)) hooks.slots[index] = make();
    return index;
  };
  return {
    ...real,
    useId: () => hooks.on ? 'id' : real.useId(),
    useEffect: (run: () => void, on?: unknown[]) => { if (!hooks.on) real.useEffect(run, on); },
    useRef: (first: unknown) => hooks.on ? hooks.slots[slot(() => ({ current: first }))] : real.useRef(first),
    useState: (first: unknown) => {
      if (!hooks.on) return real.useState(first);
      const index = slot(() => typeof first === 'function' ? (first as () => unknown)() : first);
      return [hooks.slots[index], (next: unknown) => { hooks.slots[index] = next; }];
    },
  };
});

// The desktop app behind the page (human-press.ts); off: a plain browser. It refuses every press unless it has a proof to give.
const tauri = vi.hoisted(() => ({ on: false, proof: '', asked: [] as [cmd: string, args: unknown][] }));
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => tauri.on,
  invoke: (cmd: string, args?: unknown) => {
    if (cmd === 'desktop_protocol') return import('./desktop-ipc.tsx').then(ipc => ipc.DESKTOP_PROTOCOL);
    tauri.asked.push([cmd, args]);
    if (tauri.proof && cmd === 'desktop_confirm') return Promise.resolve({ proof: tauri.proof, bridge_id: 'brg_1' });
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    return Promise.reject({ code: 'not_human', message: '這個點擊不是真人操作，已拒絕。' });
  },
}));

const { DecisionCardView } = await import('./cards/decision-card.tsx');
const { heldChannelArchivedWords, heldQuestionRefusalWords, heldReleaseRefusalWords, isHeldQuestion } = await import('./cards/card-rules.ts');
const { NeedsMe } = await import('./home.tsx');
const { setSigner } = await import('./human-press.ts');
const { keyNotSentText } = await import('./composer/key-shapes.ts');
const { httpS5aApi } = await import('./s5a-api.ts');
const { createMockS5a } = await import('./mock-s5a.ts');

const me = 'usr_alice';
const now = Date.parse('2026-12-16T02:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const draft = '下個月的場地費 12,000 元要算在哪個專案？';
const approve = { id: 'approve', label: '核准送出（可改字）', detail: '' };
const revise = { id: 'revise', label: '請 Agent 改寫', detail: '' };
const discard = { id: 'discard', label: '放棄這則發言', detail: '' };
const ask = (extra: Partial<DecisionCard> = {}): DecisionCard => ({
  id: 'dcc_1', task_id: 'tsk_1', agent_id: 'agt_mine', origin_user_id: me, question: '這則 Agent 草稿涉及金額，你希望怎麼處理？',
  options: [approve, revise, discard], recommended: null, risk: '', speech_draft: draft, ask_agent_ids: [], on_timeout: 'stay', status: 'pending',
  answer: null, answered_at: null, due_at: iso(now + 3600_000), created_at: iso(now - 3600_000), ...extra,
});

type CardProps = Parameters<typeof DecisionCardView>[0];
interface Props { children?: ReactNode; disabled?: boolean; value?: string; onClick?: (event: object) => void; onChange?: (event: object) => void }

/** Every element of the tree the card returned, in order. */
function all(tree: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(tree)) return tree.flatMap(item => all(item as ReactNode));
  if (!tree || typeof tree !== 'object' || !('props' in tree)) return [];
  const element = tree as ReactElement<Props>;
  return [element, ...all(element.props.children)];
}

function show(props: CardProps) {
  hooks.on = true;
  hooks.at = 0;
  const tree = all(DecisionCardView(props));
  hooks.on = false;
  const button = (name: string) => {
    const found = tree.find(element => element.type === 'button' && element.props.children === name);
    if (!found) throw new Error('no button ' + name);
    return found.props;
  };
  return {
    button,
    /** A press as the page makes it: a disabled button does nothing. */
    press: (name: string) => { const props = button(name); if (!props.disabled) props.onClick?.(press); },
    text: () => tree.find(element => element.type === 'textarea')?.props,
    said: () => tree.filter(element => element.type === 'p').map(element => element.props.children),
  };
}

/** The card as Home draws it: with the names Home knows and with what Home does on each press. */
function fromHome(card: DecisionCard): CardProps {
  type Home = Parameters<typeof NeedsMe>[0];
  const legal = { id: 'agt_legal', name: '法務助理', kind: 'personal', owner_id: 'usr_bob' } as Agent;
  const agents = { agentMap: new Map([[legal.id, legal]]), tasks: new Map(), approvals: [] as unknown[] } as AgentsState;
  hooks.slots = [];
  hooks.on = true;
  hooks.at = 0;
  const tree = all(NeedsMe({
    agents, api: httpS5aApi, me, count: 1, raises: [], dm: {} as Home['dm'],
    inbox: { cards: [card], kept: [] as unknown[], takeovers: [] as unknown[] } as Home['inbox'],
    reviews: { cards: [] as unknown[], failed: false } as Home['reviews'],
  }));
  hooks.on = false;
  hooks.slots = [];
  const found = tree.find(element => element.type === DecisionCardView);
  if (!found) throw new Error('no card');
  return { ...found.props as unknown as CardProps, now };
}
const press = { detail: 1, clientX: 30, clientY: 12, currentTarget: { getBoundingClientRect: () => ({ left: 10, top: 5, width: 80, height: 24 }) } };
const settled = () => new Promise(resolve => { setTimeout(resolve, 0); });
const html = (props: CardProps) => renderToStaticMarkup(<DecisionCardView {...props} />);
const noop = () => Promise.resolve();

beforeEach(() => { hooks.slots = []; hooks.at = 0; });
afterEach(() => { vi.unstubAllGlobals(); tauri.on = false; tauri.proof = ''; tauri.asked = []; setSigner(undefined); });

describe('a held question', () => {
  test('its owner may send, rewrite or drop it, and is told whose name it goes out under', () => {
    const page = html({ card: ask(), agentName: '研究助理', me, onAnswer: noop, onRelease: noop, now });
    expect(page).toContain(`${draft}</textarea>`);
    for (const { label } of [approve, revise, discard]) expect(page).toContain(`>${label}</button>`);
    expect(page).toContain('核准後，這段文字會用「研究助理」的名義發到頻道。');
    expect(page).toContain('沒有核准，就不會發出。');
    expect(page).not.toContain('固定句');
    expect(page).not.toContain('type="radio"');
  });

  test('has a button for each choice on its card and no other', () => {
    const labels = (card: DecisionCard) => [...html({ card, agentName: '研究助理', me, onAnswer: noop, onRelease: noop, now })
      .matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map(([, label]) => label);
    expect(labels(ask())).toEqual([approve.label, revise.label, discard.label]);
    const two = ask({ options: [approve, discard] });
    expect(labels(two)).toEqual([approve.label, discard.label]);
    expect(html({ card: two, agentName: '研究助理', me, onAnswer: noop, onRelease: noop, now })).not.toContain('改寫');
    expect(labels(ask({ options: [approve, { id: 'later', label: '晚點再說', detail: '' }] }))).toEqual([approve.label, '晚點再說']);
  });

  test('an older server offers no 核准: the card stays the choice it was', () => {
    const card = ask({ options: [revise, discard] });
    expect(isHeldQuestion(card)).toBe(false);
    const page = html({ card, agentName: '研究助理', me, onAnswer: noop, onRelease: noop, now });
    expect(page).toContain('type="radio"');
    expect(page).toContain('發言草稿');
    expect(page).not.toContain('<textarea');
  });

  test('a choice an Agent named approve is no held question, and a held reply keeps its own words', () => {
    expect(isHeldQuestion(ask({ speech_draft: undefined }))).toBe(false);
    expect(isHeldQuestion(ask({ ask_agent_ids: undefined }))).toBe(false);
    const reply = ask({ held_message_id: 'msg_00000000-0000-4000-8000-000000000001', ask_agent_ids: ['agt_other'] });
    expect(isHeldQuestion(reply)).toBe(false);
    const page = html({ card: reply, agentName: '研究助理', me, onAnswer: noop, onRelease: noop, now });
    expect(page).toContain('核准後，頻道裡的固定句會換成這段文字；放棄的話，頻道留著固定句。');
    expect(page).not.toContain('請 Agent 改寫');
    expect(page).not.toContain('要問：');
  });

  test('anyone else sees no draft and no names, and no button works', () => {
    const props = { card: ask({ ask_agent_ids: ['agt_other'] }), agentName: '研究助理', nameOf: () => '法務助理', me: 'usr_bob', onAnswer: noop, onRelease: noop, now };
    const page = html(props);
    expect(page).not.toContain('12,000');
    expect(page).not.toContain('法務助理');
    expect(page).toContain('只有這個 Agent 的主人可以處理這則提問。');
    const view = show(props);
    for (const { label } of [approve, revise, discard]) expect(view.button(label).disabled).toBe(true);
  });

  test('says which Agents it asks by name, never by id, and nothing when the card does not say', () => {
    const names = new Map([['agt_legal', '法務助理']]);
    const props = { agentName: '研究助理', nameOf: (id: string) => names.get(id), me, onAnswer: noop, onRelease: noop, now };
    const page = html({ ...props, card: ask({ ask_agent_ids: ['agt_legal', 'agt_gone'] }) });
    expect(page).toContain('要問：法務助理、Agent</p>');
    expect(page).not.toContain('agt_gone');
    expect(html({ ...props, card: ask() })).not.toContain('要問：');
  });

  test('on Home the card names the Agents that Home knows', () => {
    const page = html(fromHome(ask({ ask_agent_ids: ['agt_legal', 'agt_gone'] })));
    expect(page).toContain('要問：法務助理、Agent</p>');
    expect(page).not.toContain('agt_gone');
  });

  test('blank text cannot be sent; edited text goes out trimmed', async () => {
    const onRelease = vi.fn<(body: string) => Promise<void>>(() => Promise.resolve());
    const props = { card: ask(), agentName: '研究助理', me, onAnswer: noop, onRelease, now };
    show(props).text()?.onChange?.({ target: { value: ' \n ' } });
    expect(show(props).button(approve.label).disabled).toBe(true);
    show(props).press(approve.label);
    show(props).text()?.onChange?.({ target: { value: ' 場地費算在哪個專案？\n' } });
    show(props).press(approve.label);
    await settled();
    expect(onRelease.mock.calls).toEqual([['場地費算在哪個專案？']]);
  });

  test('text with a key in it is not sent, on a question or a reply: the card says why and keeps the text', async () => {
    // Made up here, in pieces, so that no scanner takes it for a real key.
    const withKey = '請用 ' + 'sk-' + 'ant-api03-' + 'a1B2'.repeat(6) + ' 查一下';
    const reply = ask({ options: [approve, discard], held_message_id: 'msg_00000000-0000-4000-8000-000000000001' });
    for (const card of [ask(), reply]) {
      hooks.slots = [];
      const onRelease = vi.fn<(body: string) => Promise<void>>(() => Promise.resolve());
      const props = { card, agentName: '研究助理', me, onAnswer: noop, onRelease, now };
      show(props).text()?.onChange?.({ target: { value: withKey } });
      show(props).press(approve.label);
      await settled();
      expect(onRelease).not.toHaveBeenCalled();
      expect(show(props).said()).toContain(keyNotSentText);
      expect(show(props).text()?.value).toBe(withKey);
      show(props).text()?.onChange?.({ target: { value: 'sk-learn 怎麼安裝？' } });
      show(props).press(approve.label);
      await settled();
      expect(onRelease.mock.calls).toEqual([['sk-learn 怎麼安裝？']]);
    }
  });

  test('refused: the card stays with the reason and the edited text', async () => {
    const props = {
      card: ask(), agentName: '研究助理', me, onAnswer: noop, now,
      onRelease: () => Promise.reject(new Error(heldQuestionRefusalWords('hourly_limit'))),
    };
    show(props).text()?.onChange?.({ target: { value: '改過的字' } });
    show(props).press(approve.label);
    await settled();
    const view = show(props);
    expect(view.text()?.value).toBe('改過的字');
    expect(view.said()).toContain('這一小時 Agent 發言或點名的次數已經到上限，晚一點可以再核准。');
    expect(view.button(approve.label).disabled).toBe(false);
  });

  test('refused on Home: a question and a reply each get their own words', async () => {
    const ids = { id: 'dcc_00000000-0000-4000-8000-000000000001', task_id: 'tsk_00000000-0000-4000-8000-000000000001' };
    const question = ask(ids);
    const reply = ask({ ...ids, held_message_id: 'msg_00000000-0000-4000-8000-000000000001' });
    for (const [card, words] of [
      [question, '頻道裡有訪客，現在不能發出這則提問。'], [reply, '頻道裡有訪客，現在不能發出這則回覆。'],
    ] as const) {
      vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ card, refused: 'guest_present' }))));
      const props = fromHome(card);
      show(props).press(approve.label);
      await vi.waitFor(() => { expect(show(props).said()).toContain(words); });
    }
  });

  test('an archived channel: the card stays, says so in its own words, and keeps the edited text', async () => {
    const cardId = 'dcc_00000000-0000-4000-8000-000000000001';
    const answer = (code: string) => vi.stubGlobal('fetch', vi.fn(() =>
      Promise.resolve(Response.json({ error: { code, message: '伺服器的字', retryable: false } }, { status: 409 }))));
    const props = {
      card: ask(), agentName: '研究助理', me, onAnswer: noop, now,
      onRelease: async (body: string) => { await httpS5aApi.releaseHeldReply(cardId, body); },
    };
    answer('CHANNEL_ARCHIVED');
    show(props).text()?.onChange?.({ target: { value: '改過的字' } });
    show(props).press(approve.label);
    await vi.waitFor(() => { expect(show(props).said()).toContain(heldChannelArchivedWords); });
    expect(heldChannelArchivedWords).toBe('頻道已封存，現在不能發出。頻道解除封存後，可以再核准。');
    expect(show(props).text()?.value).toBe('改過的字');
    for (const { label } of [approve, revise, discard]) expect(show(props).button(label).disabled).toBe(false);
    // Any other 409: the card is over.
    answer('CONFLICT');
    await expect(httpS5aApi.releaseHeldReply(cardId, '改過的字')).rejects.toMatchObject({ status: 409, message: '這張卡已經處理過或過期了。' });
  });

  test('two quick presses send once, and the other buttons wait too', async () => {
    const sent: string[] = [];
    let done: () => void = () => undefined;
    const props = {
      card: ask(), agentName: '研究助理', me, now,
      onRelease: (body: string) => { sent.push(body); return new Promise<void>(resolve => { done = resolve; }); },
      onAnswer: (option: string) => { sent.push(option); return Promise.resolve(); },
    };
    const view = show(props);
    view.press(approve.label);
    view.press(approve.label);
    view.press(discard.label);
    await settled();
    expect(sent).toEqual([draft]);
    for (const { label } of [approve, revise, discard]) expect(show(props).button(label).disabled).toBe(true);
    done();
    await settled();
    show(props).press(revise.label);
    await settled();
    expect(sent).toEqual([draft, 'revise']);
  });

  test("a press the desktop app does not take as the person's own sends nothing", async () => {
    tauri.on = true;
    const sent = vi.fn<() => Promise<void>>(() => Promise.resolve());
    const props = { card: ask(), agentName: '研究助理', me, now, onRelease: sent, onAnswer: sent };
    for (const { label } of [approve, revise, discard]) {
      show(props).press(label);
      await vi.waitFor(() => { expect(show(props).said()).toContain('這個點擊不是真人操作，已拒絕。'); });
    }
    expect(sent).not.toHaveBeenCalled();
    expect(tauri.asked).toHaveLength(3);
    expect(tauri.asked[0]).toEqual(['confirm_human_click', expect.objectContaining({ action: 'decide' })]);
  });

  test('each other choice goes out with the proof the desktop app signed for this card and that choice', async () => {
    tauri.on = true;
    tauri.proof = 'P'.repeat(86);
    setSigner({ tenant_id: 'tnt_belltech', user_id: me });
    const reply = ask({ options: [approve, discard], held_message_id: 'msg_00000000-0000-4000-8000-000000000001' });
    for (const [card, choice] of [[ask(), revise], [ask(), discard], [reply, discard]] as const) {
      hooks.slots = [];
      tauri.asked = [];
      const onAnswer = vi.fn<CardProps['onAnswer']>(() => Promise.resolve());
      show({ card, agentName: '研究助理', me, now, onRelease: noop, onAnswer }).press(choice.label);
      await vi.waitFor(() => { expect(onAnswer).toHaveBeenCalledTimes(1); });
      expect(onAnswer).toHaveBeenCalledWith(choice.id, tauri.proof);
      expect(tauri.asked.map(([cmd]) => cmd)).toEqual(['desktop_confirm']);
      expect(desktopConfirm.parse((tauri.asked[0]?.[1] as { input: unknown }).input).fields).toEqual({
        kind: 'decision', id: card.id, answer: choice.id, scope: 'once', tenant_id: 'tnt_belltech', user_id: me, issued_at: card.created_at,
      });
    }
  });

  test('every reason has words of its own, and an unknown one a plain sentence', () => {
    const plain = '這則提問現在不能發出，請稍後再試。';
    const reasons = decisionCardReleaseRefusal.options;
    for (const reason of reasons) expect(heldQuestionRefusalWords(reason), reason).not.toBe(plain);
    expect(new Set(reasons.map(heldQuestionRefusalWords)).size).toBe(reasons.length);
    for (const reason of ['daily_limit', 'hourly_limit']) expect(heldQuestionRefusalWords(reason)).toContain('發言或點名的次數已經到上限');
    // The card stays, and the count starts again when a person writes in the topic: say how to go on.
    expect(heldQuestionRefusalWords('thread_limit')).toBe('這個主題裡 Agent 連續來回的次數到上限了。你或任何人在同一個主題發一則訊息後，就可以再核准。');
    expect(heldQuestionRefusalWords('permission')).toBe('你不能這樣發出這則提問。如果內容有 @所有人 或 @頻道，先拿掉再核准。');
    expect(heldQuestionRefusalWords('something_new')).toBe(plain);
    expect(heldReleaseRefusalWords('something_new')).toBe('你現在不能發出這則回覆。');
  });

  test('the request carries the text only, and a reason this page does not know is a refusal, not an error', async () => {
    const calls: { path: string; body: unknown }[] = [];
    vi.stubGlobal('fetch', vi.fn((path: string, init: RequestInit) => {
      calls.push({ path, body: JSON.parse(init.body as string) as unknown });
      return Promise.resolve(Response.json({ card: { ...ask({ ask_agent_ids: ['agt_legal'] }), id: cardId, task_id: 'tsk_00000000-0000-4000-8000-000000000001' }, refused: 'something_new' }));
    }));
    const cardId = 'dcc_00000000-0000-4000-8000-000000000001';
    expect((await httpS5aApi.releaseHeldReply(cardId, '場地費算在哪個專案？')).refused).toBe('something_new');
    expect(calls).toEqual([{ path: expect.stringContaining(`/decision-cards/${cardId}/release`) as unknown, body: { body: '場地費算在哪個專案？' } }]);
  });
});

test('the fake server holds a question for [提問] and lets only its owner send it', async () => {
  const api = createMockS5a({ id: me, name: 'Alice' }, { stepMs: 0 });
  await api.send('agt_s5a_research', { body: '[提問] 場地費' });
  await vi.waitFor(async () => { expect((await api.decisionCards()).items).toHaveLength(1); });
  const [card] = (await api.decisionCards()).items;
  if (!card) throw new Error('no card');
  expect(isHeldQuestion(card)).toBe(true);
  await expect(api.releaseHeldReply(card.id, '好', 'usr_bob')).rejects.toMatchObject({ status: 404 });
  expect((await api.releaseHeldReply(card.id, '好')).card.status).toBe('answered');
});
