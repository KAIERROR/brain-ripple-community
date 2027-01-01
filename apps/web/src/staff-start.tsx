// The first steps inside the 幕僚 conversation: connect an AI, invite a colleague. These cards are fixed text drawn by
// the app. They are on the screen only: never in the conversation's history, never sent to a model, and they work with
// no AI connected. What is done comes from the Bridges and invitations the server already lists; what was skipped is
// kept in this browser.
import { useCallback, useEffect, useRef, useState } from 'react';

import { AgentAvatar } from './agent-avatar/agent-avatar.tsx';
import type { AvatarAgent } from './agent-avatar/agent-avatar.tsx';
import { staffName } from './agent-name.ts';
import type { AgentsApi, Bridge } from './agents-api.ts';
import { aiDevice, macAppPage, startWords } from './ai-device.ts';
import type { AiDevice } from './ai-device.ts';
import { AiSettings } from './ai-settings.tsx';
import type { Route } from './route.ts';

export type Step = 'ai' | 'invite';
export type StepState = 'open' | 'done' | 'skipped';
export interface AiLink {
  state: 'loading' | 'failed' | 'unpaired' | 'offline' | 'no_account' | 'connected';
  device?: string | undefined;
}
/** What the workspace knows about me. Without it (an Agent's own conversation) there are no first steps. */
export interface StartFacts {
  me: string;
  canInvite: boolean;
  /** Nobody else is in the workspace yet; undefined while the member list is being read. */
  alone: boolean | undefined;
  invitations: () => Promise<readonly unknown[]>;
}

/** A Bridge that once reported an AI account counts as connected, also while that computer sleeps. */
export function aiLink(bridges: readonly Pick<Bridge, 'device_name' | 'online' | 'accounts' | 'revoked_at'>[]): AiLink {
  const live = bridges.filter(bridge => !bridge.revoked_at);
  if (live.some(bridge => bridge.accounts.length > 0)) return { state: 'connected' };
  const online = live.find(bridge => bridge.online);
  if (online) return { state: 'no_account', device: online.device_name };
  const first = live[0];
  return first ? { state: 'offline', device: first.device_name } : { state: 'unpaired' };
}

/** Why the AI does not answer yet, and what to do about it. */
export function aiReason({ state, device = '' }: AiLink, here: AiDevice = aiDevice()): string {
  switch (state) {
    case 'loading': return '正在檢查連線…';
    case 'failed': return '讀不到連線狀態。請再檢查一次，或先跳過。';
    case 'unpaired': return here === 'app' ? '還沒有連接電腦。登入 Claude 或 Codex 後，到設定連接這台電腦。' : startWords[here];
    case 'offline': return `已連接「${device}」，但它現在離線。讓那台電腦連上線，再檢查一次。`;
    case 'no_account': return `「${device}」已連上，但還沒有可用的 AI 帳號。在那台電腦登入 Claude 或 Codex，再檢查一次。`;
    case 'connected': return '已接好。';
  }
}

/** The steps this person has, in order. Undefined while a fact is still being read. */
export function startSteps({ link, canInvite, alone, invited, skipped }: {
  link: AiLink; canInvite: boolean; alone: boolean | undefined; invited: boolean | undefined; skipped: readonly Step[];
}): { step: Step; state: StepState }[] | undefined {
  const asksInvite = canInvite && alone !== false;
  if (link.state === 'loading' || (canInvite && alone === undefined) || (asksInvite && invited === undefined)) return undefined;
  const stateOf = (step: Step, done: boolean): StepState => done ? 'done' : skipped.includes(step) ? 'skipped' : 'open';
  return [
    { step: 'ai', state: stateOf('ai', link.state === 'connected') },
    ...(asksInvite ? [{ step: 'invite' as const, state: stateOf('invite', invited === true) }] : []),
  ];
}

export type StartStore = Pick<Storage, 'getItem' | 'setItem'>;
const browserStore = (): StartStore | undefined => {
  try { return typeof localStorage === 'undefined' ? undefined : localStorage; } catch { return undefined; }
};
const skippedKey = (me: string) => 'br-staff-start:' + me;
export function readSkipped(me: string, store = browserStore()): Step[] {
  try {
    const kept: unknown = JSON.parse(store?.getItem(skippedKey(me)) ?? '[]');
    return Array.isArray(kept) ? kept.filter((step): step is Step => step === 'ai' || step === 'invite') : [];
  } catch { return []; }
}
export function saveSkipped(me: string, steps: readonly Step[], store = browserStore()) {
  try { store?.setItem(skippedKey(me), JSON.stringify(steps)); } catch { /* private mode: skipped for this page only */ }
}

const openedKey = 'br-staff-start-opened';
function openedBefore(store = browserStore()) {
  try { return (store?.getItem(openedKey) ?? null) !== null; } catch { return false; }
}
function saveOpened(store = browserStore()) {
  try { store?.setItem(openedKey, '1'); } catch { /* private mode: the conversation opens first again next time */ }
}

/** Connecting an AI is everyone's first step, so that step alone tells a newcomer. A link always opens what it points to. */
export function opensStaffFirst({ hash, opened, link, skipped }: {
  hash: string; opened: boolean; link: AiLink; skipped: readonly Step[];
}): boolean {
  const known = link.state !== 'loading' && link.state !== 'failed';
  return hash === '' && !opened && known && link.state !== 'connected' && !skipped.includes('ai');
}

/**
 * The first time in this browser the app opens on the 幕僚 conversation, where the first steps are; after that it opens
 * on the home page again. True while that is being decided.
 */
export function useStaffFirst(api: Pick<AgentsApi, 'bridges'>, me: string, openStaff: () => void): boolean {
  const [deciding, setDeciding] = useState(() => window.location.hash === '' && !openedBefore());
  useEffect(() => {
    if (!deciding) return;
    let active = true;
    void api.bridges().then(aiLink, (): AiLink => ({ state: 'failed' })).then(link => {
      if (!active) return;
      setDeciding(false);
      // Read again: the person may have gone somewhere in the meantime.
      const hash = window.location.hash;
      const first = opensStaffFirst({ hash, opened: openedBefore(), link, skipped: readSkipped(me) });
      // Decided once, also for someone who needs no first steps: the home page does not wait for this again.
      if (hash === '' && link.state !== 'failed') saveOpened();
      if (first) openStaff();
    });
    return () => { active = false; };
  }, [api, deciding, me, openStaff]);
  return deciding;
}

// Who saw an open step since the page loaded: going to 「邀請」 and back still ends with the closing line.
const seenHere = new Set<string>();

export interface StartState {
  link: AiLink;
  steps: { step: Step; state: StepState }[];
  /** Every step is done or skipped, and that happened since the page loaded. */
  finished: boolean;
  check: () => void;
  skip: (steps: readonly Step[]) => void;
}

/** Undefined: nothing to show (not my 幕僚, still reading, or no steps left). */
export function useStaffStart(api: Pick<AgentsApi, 'bridges'>, facts: StartFacts | undefined): { start: StartState | undefined; link: AiLink } {
  const me = facts?.me ?? '';
  const on = facts !== undefined;
  const asksInvite = on && facts.canInvite && facts.alone === true;
  const [link, setLink] = useState<AiLink>({ state: 'loading' });
  const [invited, setInvited] = useState<boolean>();
  const [skipped, setSkipped] = useState(() => readSkipped(me));
  const [seen, setSeen] = useState(() => seenHere.has(me));
  const round = useRef(0);

  const check = useCallback(() => {
    const current = ++round.current;
    void api.bridges().then(aiLink, (): AiLink => ({ state: 'failed' })).then(next => {
      if (current !== round.current) return;
      // A failed look does not take back a connection already seen.
      setLink(before => next.state === 'failed' && before.state === 'connected' ? before : next);
    });
  }, [api]);
  useEffect(() => {
    if (!on) return;
    check();
    // Signing in and pairing happen in another window: look again when this one comes back.
    window.addEventListener('focus', check);
    return () => { round.current += 1; window.removeEventListener('focus', check); };
  }, [check, on]);

  const invitations = facts?.invitations;
  useEffect(() => {
    if (!asksInvite || !invitations) return;
    let active = true;
    invitations().then(list => { if (active) setInvited(list.length > 0); }, () => { if (active) setInvited(false); });
    return () => { active = false; };
  }, [asksInvite, invitations]);

  const steps = facts && startSteps({ link, canInvite: facts.canInvite, alone: facts.alone, invited, skipped });
  const open = steps?.some(item => item.state === 'open') ?? false;
  if (open && !seen) setSeen(true);
  useEffect(() => { if (open) seenHere.add(me); }, [me, open]);

  if (!steps || (!open && !seen)) return { start: undefined, link };
  return { link, start: {
    link, steps, finished: !open, check,
    skip: more => {
      const next = [...new Set([...skipped, ...more])];
      setSkipped(next);
      saveSkipped(me, next);
    },
  } };
}

const titles: Record<Step, string> = { ai: '接上你的 AI', invite: '邀同事' };
const stateWords = { done: '已完成', skipped: '已跳過' } as const;
const stopLine = '要停，按工作卡上的「停止」。';

export function StaffStart({ start, agent, onOpen, appPage = macAppPage }: {
  start: StartState; agent: AvatarAgent; onOpen: (route: Route) => void; appPage?: string | undefined;
}) {
  const { steps, link, finished, check, skip } = start;
  const [connecting, setConnecting] = useState(false);
  const current = steps.find(item => item.state === 'open')?.step;
  const here = aiDevice();
  const unpaired = link.state === 'unpaired';
  const position = (index: number) => `第 ${String(index + 1)} 步，共 ${String(steps.length)} 步`;
  return (
    <li className="start-cards">
      <div className="meta"><AgentAvatar agent={agent} /><strong>{staffName}</strong><small>固定的上手說明，不是 AI 的回答</small></div>
      {finished ? <p className="start-line">好了。要做什麼直接跟我說。{stopLine}</p> : <>
        <p className="start-line">嗨，我是你的幕僚。{steps.length > 1 ? '兩' : '一'}件事就能開始用，不想做的可以跳過。</p>
        <ol className="start-steps" aria-label="上手步驟">
          {steps.map(({ step, state }, index) => step !== current
            ? <li key={step} className="start-step later"><small>{position(index)}</small><strong>{titles[step]}</strong>
              {state !== 'open' && <small>{stateWords[state]}</small>}</li>
            : <li key={step} className="start-step" aria-current="step">
              <div className="start-head"><small>{position(index)}</small>
                <button type="button" onClick={() => { skip(steps.filter(item => item.state === 'open').map(item => item.step)); }}>全部跳過</button></div>
              <strong>{titles[step]}</strong>
              {step === 'ai' && unpaired && here === 'other' ? <>
                <p role="status">{aiReason(link, here)}</p>
                <div className="start-actions">
                  <button type="button" onClick={check}>重新檢查連線</button>
                  <button type="button" onClick={() => { skip(['ai']); }}>跳過</button>
                </div>
              </> : step === 'ai' ? <>
                <p>接好我才能回答你。接上後，你交給 Agent 的內容會送到你選的 AI 供應商，費用算在你的帳上。</p>
                {link.state === 'failed' && !connecting && <p role="status">{aiReason(link)}</p>}
                <div className="start-actions">
                  <button type="button" className="primary" aria-expanded={connecting} onClick={() => { setConnecting(open => !open); }}>用 Claude／Codex 訂閱</button>
                  <button type="button" onClick={() => { skip(['ai']); }}>跳過</button>
                </div>
                {connecting && <div className="start-connect">
                  <AiSettings />
                  <p role="status">{aiReason(link, here)}</p>
                  <div className="start-actions">
                    {unpaired && here === 'mac'
                      ? appPage && <button type="button" onClick={() => { window.open(appPage, '_blank', 'noopener,noreferrer'); }}>下載 Mac App</button>
                      : <button type="button" onClick={() => { onOpen({ view: 'settings' }); }}>到設定連接這台電腦</button>}
                    <button type="button" onClick={check}>重新檢查連線</button>
                  </div>
                </div>}
              </> : <>
                <p>要找同事一起用嗎？</p>
                <div className="start-actions">
                  <button type="button" className="primary" onClick={() => { onOpen({ view: 'invites' }); }}>邀同事</button>
                  <button type="button" onClick={() => { skip(['invite']); }}>跳過</button>
                </div>
              </>}
            </li>)}
        </ol>
        <p className="start-line muted">對外動作會先問你；你先前允許過的工具或 App，可能不再問。{stopLine}</p>
      </>}
    </li>
  );
}

