import { useEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';

import { RippleMark } from '../brand/brain-ripple-logo.tsx';
import { CompanyName } from '../company-name.tsx';
import type { Route } from '../route.ts';
import type { KnownCount } from '../stop-work.tsx';
import type { Category, Section } from './nav-model.ts';
import { canPin, categoryLabel, moreCategories, movePin, togglePin } from './nav-model.ts';

const stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;
const pinShape = 'M9 4h6M10 4v6l-3 4h10l-3-4V4M12 14v6';
/** One line-icon set (24px grid). */
const icons: Record<Category | 'skills' | 'decisions' | 'more' | 'settings' | 'pin' | 'pinned', ReactNode> = {
  home: <path {...stroke} d="M4 11 12 4l8 7v8a1 1 0 0 1-1 1h-4v-6H9v6H5a1 1 0 0 1-1-1z" />,
  agents: <><circle {...stroke} cx="12" cy="12" r="7.5" /><circle {...stroke} cx="12" cy="12" r="3" /></>,
  chat: <path {...stroke} d="M5 5h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-8l-4 3.5V16H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM8 9h8M8 12h5" />,
  work: <><rect {...stroke} x="4" y="7" width="16" height="12" rx="1.5" /><path {...stroke} d="M9 7V5h6v2M4 12h16" /></>,
  schedules: <><circle {...stroke} cx="12" cy="12" r="8" /><path {...stroke} d="M12 7.5V12l3 2" /></>,
  files: <path {...stroke} d="M12 7.5C10 6 7.5 5.5 4 5.5v12c3.5 0 6 .5 8 2 2-1.5 4.5-2 8-2v-12c-3.5 0-6 .5-8 2zM12 7.5v12" />,
  tables: <><rect {...stroke} x="4" y="5" width="16" height="14" rx="2" /><path {...stroke} d="M4 10h16M4 14.5h16M10 10v9" /></>,
  skills: <path {...stroke} d="m12 4 2.4 5 5.6.8-4 3.9.9 5.5-4.9-2.6-4.9 2.6.9-5.5-4-3.9 5.6-.8z" />,
  decisions: <path {...stroke} d="m4 7 1.5 1.5L8 6M4 13l1.5 1.5L8 12M4 19l1.5 1.5L8 18M11.5 7.5H20M11.5 13.5H20M11.5 19.5H20" />,
  more: <><circle cx="6" cy="12" r="1.6" fill="currentColor" /><circle cx="12" cy="12" r="1.6" fill="currentColor" /><circle cx="18" cy="12" r="1.6" fill="currentColor" /></>,
  settings: <><circle {...stroke} cx="12" cy="12" r="3" /><path {...stroke} d="M12 3.5v2.2M12 18.3v2.2M3.5 12h2.2M18.3 12h2.2M6 6l1.6 1.6M16.4 16.4 18 18M6 18l1.6-1.6M16.4 7.6 18 6" /></>,
  pin: <path {...stroke} d={pinShape} />,
  pinned: <path {...stroke} fill="currentColor" d={pinShape} />,
};
const Icon = ({ name }: { name: keyof typeof icons }) => <svg className="rail-icon" viewBox="0 0 24 24" aria-hidden="true">{icons[name]}</svg>;

/** A count on an icon; read as part of the button's name. `only`: shown at that width only (style.css). */
function Count({ value, kind = 'wait', only }: { value: number; kind?: 'wait' | 'unread'; only?: 'wide' | 'phone' }) {
  if (value <= 0) return null;
  return <span className={(kind === 'wait' ? 'badge mention-badge' : 'badge') + (only ? ' only-' + only : '')}>
    <span aria-hidden="true">{value > 99 ? '99+' : value}</span><span className="sr-only">（{value} 件）</span>
  </span>;
}

/** My running tasks. Hidden only when the server said 0 (and no AI account waits for quota): a count that is not known is shown. */
export function RunRing({ running, quotaOut, onOpen }: { running: KnownCount; quotaOut: boolean; onOpen: () => void }) {
  if (running === 0 && !quotaOut) return null;
  const said = running === 'loading' ? '：件數讀取中' : running === 'unknown' ? '：件數讀不到' : ` ${String(running)} 件`;
  return (
    <div className="run-box">
      <button type="button" className={'run-ring' + (typeof running === 'number' && running > 0 ? ' running' : '') + (quotaOut ? ' quota' : '')}
        aria-label={`你的執行中工作${said}${quotaOut ? '，有 AI 帳號額度用完' : ''}`} title="你的執行中工作" onClick={onOpen}>
        <span aria-hidden="true">{running === 'loading' ? '…' : running === 'unknown' ? '?' : running}</span>
      </button>
      <small className="run-label" aria-hidden="true">我的</small>
    </div>
  );
}

const firstCharacter = (text: string) => new Intl.Segmenter().segment(text)[Symbol.iterator]().next().value?.segment ?? '我';

/** The keys of the account menu while it is open: Escape closes it and the avatar takes the focus, the arrows move through
 * its buttons, past one that cannot take the focus (hidden on a phone, or disabled). Opening it moves no focus. Listens
 * on the page: in Safari a pressed button does not take the focus. */
function useAccountKeys(open: boolean, close: () => void, box: RefObject<HTMLElement | null>) {
  const latest = useRef(close);
  useEffect(() => { latest.current = close; });
  useEffect(() => {
    if (!open) return;
    const press = (event: KeyboardEvent) => {
      const at = document.activeElement;
      // In the menu, or nowhere: on the page around it. A key pressed in another box belongs to that box.
      if (at && !box.current?.contains(at) && !at.contains(box.current)) return;
      if (event.key === 'Escape') {
        event.stopPropagation(); // the column beside it stays open
        latest.current();
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const items = [...box.current?.querySelectorAll<HTMLElement>('.account-menu button') ?? []];
        if (event.key === 'ArrowUp') items.reverse();
        const from = items.findIndex(item => item === at) + 1;
        [...items.slice(from), ...items.slice(0, from)].some(item => { item.focus(); return document.activeElement === item; });
      }
    };
    document.addEventListener('keydown', press, true);
    return () => { document.removeEventListener('keydown', press, true); };
  }, [open, box]);
}

export interface RailProps {
  pins: readonly Category[];
  section: Section;
  moreOpen: boolean;
  counts: Partial<Record<Category, number>>;
  running: KnownCount;
  quotaOut: boolean;
  userName: string;
  signingOut: boolean;
  /** The 「停止」 button; empty once the page knows this person may not use it (see `stopShown`). */
  stop: ReactNode;
  onCategory: (key: Category) => void;
  onHome: () => void;
  onMore: () => void;
  onSettings: () => void;
  onRunStatus: () => void;
  onShortcuts: () => void;
  onSignOut: () => void;
}

export function Rail({
  pins, section, moreOpen, counts, running, quotaOut, userName, signingOut, stop, onCategory, onHome, onMore, onSettings,
  onRunStatus, onShortcuts, onSignOut,
}: RailProps) {
  const [account, setAccount] = useState(false);
  const avatar = useRef<HTMLButtonElement>(null);
  const accountBox = useRef<HTMLDivElement>(null);
  useAccountKeys(account, () => { avatar.current?.focus(); setAccount(false); }, accountBox);
  const countOf = (keys: readonly Category[]) => keys.reduce((sum, key) => sum + (counts[key] ?? 0), 0);
  const listed = moreCategories(pins);
  // The phone's bottom bar has the fixed ones only, so there 「更多」 also stands for the pinned ones.
  const behindMore = countOf(listed.filter(key => !pins.includes(key)));
  const behindMoreOnPhone = countOf(listed);
  const offRail = section !== 'settings' && !pins.includes(section);
  const pinnedOpen = section !== 'settings' && canPin(section) && !offRail;
  return (
    <div className="rail" role="group" aria-label="大類">
      <button type="button" className="rail-mark" title="Brain Ripple" aria-label="Brain Ripple" onClick={onHome}><RippleMark size={30} /></button>
      <div className="rail-pins">
        {pins.map(key => (
          <button key={key} type="button" className={'rail-item' + (canPin(key) ? ' pinned-extra' : '')}
            aria-current={!moreOpen && section === key ? 'page' : undefined} onClick={() => { onCategory(key); }}>
            <Icon name={key} /><span className="rail-label">{categoryLabel(key)}</span>
            <Count value={counts[key] ?? 0} kind={key === 'chat' ? 'unread' : 'wait'} />
          </button>
        ))}
        <button type="button" className={'rail-item' + (offRail ? ' lit' : pinnedOpen ? ' lit-phone' : '')} aria-expanded={moreOpen}
          aria-current={moreOpen ? 'page' : undefined} onClick={onMore}>
          <Icon name="more" /><span className="rail-label">更多</span>
          {behindMore === behindMoreOnPhone ? <Count value={behindMore} />
            : <><Count value={behindMore} only="wide" /><Count value={behindMoreOnPhone} only="phone" /></>}
        </button>
      </div>
      <div className="rail-bottom">
        <RunRing running={running} quotaOut={quotaOut} onOpen={onRunStatus} />
        {stop}
        <button type="button" className="rail-item" aria-current={section === 'settings' ? 'page' : undefined} onClick={onSettings}>
          <Icon name="settings" /><span className="rail-label">設定</span>
        </button>
        <div className="rail-account" ref={accountBox}>
          <button type="button" className="avatar" ref={avatar} aria-label={'帳號：' + userName} aria-expanded={account}
            onClick={() => { setAccount(open => !open); }}>{firstCharacter(userName)}</button>
          {account && (
            <div className="account-menu" role="group" aria-label="帳號">
              <strong>{userName}</strong>
              {/* The menu closes, so the avatar takes the focus: closing the list gives it back there. */}
              <button type="button" className="shortcut-entry" onClick={() => {
                avatar.current?.focus();
                setAccount(false);
                onShortcuts();
              }}>快捷鍵</button>
              <button type="button" disabled={signingOut} onClick={onSignOut}>登出</button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** Pages that are listed in 「更多」 and open from there, but belong to a category and cannot be pinned. */
const morePages = [
  { key: 'skills', label: '技能庫', note: 'Agent 會的做法', views: ['skills'] },
  { key: 'decisions', label: '決策紀錄', note: '做過的決定和原因', views: ['decisions', 'decision'] },
] as const satisfies readonly { key: string; label: string; note: string; views: readonly Route['view'][] }[];

/** What a category holds, under its name in 「更多」. */
const categoryNotes: Partial<Record<Category, string>> = {
  work: '我負責、可領、等待中', schedules: '時間到自動做的事', files: '公司的文件和知識', tables: '一起填、一起查的表格',
};

/** A row of 「更多」: the button is named by the label and the count, the note is its description. */
function MoreRow({ name, label, note, count = 0, current, onClick }: {
  name: keyof typeof icons; label: string; note: string | undefined; count?: number; current: boolean; onClick: () => void;
}) {
  const noteId = 'more-note-' + name;
  return (
    <button type="button" className="nav-item" aria-current={current ? 'page' : undefined} aria-describedby={noteId} onClick={onClick}>
      <Icon name={name} />
      <span className="more-text">
        <span className="more-name"><span className="label">{label}</span><Count value={count} /></span>
        <span className="more-note" id={noteId} aria-hidden="true">{note}</span>
      </span>
    </button>
  );
}

/** 「更多」: what is not fixed on the rail, the pinned ones first (a phone has no other place for them). The pin button
 *  says whether a row is pinned. Pins can be moved up and down (keyboard too). */
export function MoreList({ pins, section, view, counts, onOpen, onPage, onPins, onJump, problem }: {
  pins: readonly Category[]; section: Section;
  /** The page on screen. */
  view: Route['view'];
  counts: Partial<Record<Category, number>>;
  onOpen: (key: Category) => void; onPage: (view: 'skills' | 'decisions') => void; onPins: (next: Category[]) => void;
  /** Opens the jump menu: a phone has no key for it. */
  onJump: () => void;
  problem?: string | undefined;
}) {
  const pinned = pins.filter(canPin);
  // 工作 unpinned by mistake can be pinned again until the list closes, and the keyboard focus keeps its place.
  const [workRow, setWorkRow] = useState(false);
  if (!workRow && pinned.includes('work')) setWorkRow(true);
  const rows = moreCategories(pins, workRow);
  const page = morePages.find(item => item.views.some(each => each === view));
  return (
    <div className="sidebar-nav more-list">
      <CompanyName />
      <h2 className="section-title">更多</h2>
      <button type="button" className="nav-item jump-entry" onClick={onJump}>跳到頁面或對話</button>
      <ul aria-label="更多項目">
        {rows.map((key) => {
          const label = categoryLabel(key);
          const at = pinned.indexOf(key);
          return (
            <li key={key}>
              <MoreRow name={key} label={label} note={categoryNotes[key]} count={counts[key] ?? 0} current={!page && section === key}
                onClick={() => { onOpen(key); }} />
              <div className="pin-actions">
                {at >= 0 && <>
                  <button type="button" className="link" disabled={at === 0} aria-label={`上移：${label}`}
                    onClick={() => { onPins(movePin(pins, key, -1)); }}>↑</button>
                  <button type="button" className="link" disabled={at === pinned.length - 1} aria-label={`下移：${label}`}
                    onClick={() => { onPins(movePin(pins, key, 1)); }}>↓</button>
                </>}
                <button type="button" className="pin" aria-pressed={at >= 0}
                  aria-label={at >= 0 ? `已釘選：${label}，再按一次拿掉` : `釘選到左側：${label}`}
                  onClick={() => { onPins(togglePin(pins, key)); }}>
                  <Icon name={at >= 0 ? 'pinned' : 'pin'} />{at >= 0 ? '已釘選' : '釘選'}
                </button>
              </div>
            </li>
          );
        })}
        {morePages.map(item => (
          <li key={item.key}>
            <MoreRow name={item.key} label={item.label} note={item.note} current={page === item}
              onClick={() => { onPage(item.key); }} />
          </li>
        ))}
      </ul>
      {problem && <p className="error" role="alert">{problem}</p>}
      <p className="muted nav-note">按「釘選」就固定在左欄，再按一次拿掉。手機上，釘選的排在這頁最上面。只有你看得到這個安排，換瀏覽器或電腦也會帶過去。</p>
    </div>
  );
}
