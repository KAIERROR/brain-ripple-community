// The parts the conversation with an Agent and the one with 我的幕僚 share: the title bar and the composer's two menus.
import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { AgentAvatar } from '../agent-avatar/agent-avatar.tsx';
import type { AvatarAgent } from '../agent-avatar/agent-avatar.tsx';

const stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;
const icons = {
  plus: <path {...stroke} d="M12 5v14M5 12h14" />,
  send: <path {...stroke} strokeWidth={2.2} d="M12 19V5.5M6 11.5l6-6 6 6" />,
  settings: <><path {...stroke} d="M4 8h8M17 8h3M4 16h3M12 16h8" /><circle {...stroke} cx="14.5" cy="8" r="2.5" /><circle {...stroke} cx="9.5" cy="16" r="2.5" /></>,
  down: <path {...stroke} d="M7 10l5 5 5-5" />,
};
function Icon({ name }: { name: keyof typeof icons }) {
  return <svg className="chat-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">{icons[name]}</svg>;
}

/**
 * `heading`: what a screen reader hears when the name alone does not say this is a conversation. `animated`: the picture
 * moves; only in the conversation with one Agent, never on the home page, where 我的幕僚 is.
 */
export function ChatHeader({ agent, name, heading, job, badge, animated = false, waiting = 0, onSettings }: {
  agent: AvatarAgent; name: string; heading?: string | undefined; job?: string | undefined; badge?: ReactNode; animated?: boolean;
  /** How many of the Agent's notes wait for its owner, on the settings button. */
  waiting?: number;
  onSettings?: (() => void) | undefined;
}) {
  const settings = waiting > 0 ? `Agent 設定，${String(waiting)} 則記憶待確認` : 'Agent 設定';
  return (
    <header className="chat-header">
      <h1 aria-label={heading}><AgentAvatar agent={agent} size="md" animated={animated} /><span className="chat-name">{name}</span></h1>
      {job && <small className="agent-chip" title={job}>{job}</small>}
      {badge}
      {onSettings && (
        <button type="button" className="icon-button chat-settings" aria-label={settings} title={settings} onClick={onSettings}>
          <Icon name="settings" />
          {waiting > 0 && <span className="settings-count" aria-hidden="true">{waiting}</span>}
        </button>
      )}
    </header>
  );
}

/**
 * A button with a panel of choices above it. The panel stays in the page while closed, hidden, so a choice made in it
 * is kept. Escape, a click outside or moving on with Tab closes it; pressing a button in it does too.
 */
export function ComposerMenu({ label, text, className, children }: {
  label: string; text?: string | undefined; className?: string; children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return undefined;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !box.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => { document.removeEventListener('pointerdown', outside); };
  }, [open]);
  const close = () => {
    if (panel.current?.contains(document.activeElement)) trigger.current?.focus();
    setOpen(false);
  };
  return (
    <div ref={box} className={'composer-menu' + (className ? ' ' + className : '')}
      onKeyDown={event => {
        if (event.key !== 'Escape' || !open) return;
        event.stopPropagation();
        close();
      }}
      onBlur={event => {
        if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}>
      <button ref={trigger} type="button" className={text === undefined ? 'icon-button' : 'text-button'}
        {...(text === undefined && { 'aria-label': label })} title={label}
        aria-expanded={open} aria-controls={id} onClick={() => { setOpen(!open); }}>
        {text === undefined ? <Icon name="plus" /> : <><span>{text}</span><Icon name="down" /></>}
      </button>
      <div ref={panel} id={id} className="composer-panel" role="group" aria-label={label} hidden={!open}
        onClick={event => { if (event.target instanceof Element && event.target.closest('button')) close(); }}>
        {children}
      </div>
    </div>
  );
}

export const automaticLevels = '自動判斷權限';
/** What the levels button says: a limit the person lowered is named on it, never only inside the menu. */
export function levelsText({ data, action }: { data?: string | undefined; action?: string | undefined }) {
  const lowered = [...(data ? [`資料最高到${data}`] : []), ...(action ? [`動作最高到 ${action}`] : [])];
  return lowered.length > 0 ? lowered.join('、') : automaticLevels;
}

/** 「自動判斷權限」: `automatic` is what applies without a choice, `children` the fields that can lower it. */
export function LevelsMenu({ data, action, automatic, children }: {
  data?: string | undefined; action?: string | undefined; automatic: ReactNode; children: ReactNode;
}) {
  return (
    <ComposerMenu label={automaticLevels} text={levelsText({ data, action })} className="levels-menu">
      {automatic}
      <strong>進階（只影響這一則）</strong>
      <div className="composer-options">{children}</div>
      <p className="muted">只能調低，不能高於自動判斷的上限。A3 對外動作會跳核准卡；你先前允許過的工具或 App，可能不再問。</p>
    </ComposerMenu>
  );
}

/** A choice from the 「＋」 menu that applies to the next message, with a button that takes it back. */
export function ComposerChip({ children, removeLabel, onRemove }: { children: ReactNode; removeLabel: string; onRemove: () => void }) {
  return (
    <span className="composer-chip">
      <span>{children}</span>
      <button type="button" aria-label={removeLabel} title={removeLabel} onClick={onRemove}><span aria-hidden="true">×</span></button>
    </span>
  );
}

export function SendButton({ disabled }: { disabled: boolean }) {
  return <button className="primary send-button" type="submit" aria-label="送出" title="送出" disabled={disabled}><Icon name="send" /></button>;
}

