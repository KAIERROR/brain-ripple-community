import { useState } from 'react';
import type { ReactNode } from 'react';

import { RippleMark } from '../brand/brain-ripple-logo.tsx';
import type { Category, ClickCounts, Section } from './nav-model.ts';
import { categories, categoryLabel, clearClicks, movePin, readClicks, togglePin } from './nav-model.ts';

const stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;
/** One line-icon set (24px grid). */
const icons: Record<Category | 'more' | 'settings', ReactNode> = {
  home: <path {...stroke} d="M4 11 12 4l8 7v8a1 1 0 0 1-1 1h-4v-6H9v6H5a1 1 0 0 1-1-1z" />,
  agents: <><circle {...stroke} cx="12" cy="12" r="7.5" /><circle {...stroke} cx="12" cy="12" r="3" /></>,
  chat: <path {...stroke} d="M5 5h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-8l-4 3.5V16H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z" />,
  work: <><rect {...stroke} x="4" y="7" width="16" height="12" rx="1.5" /><path {...stroke} d="M9 7V5h6v2M4 12h16" /></>,
  schedules: <><circle {...stroke} cx="12" cy="12" r="8" /><path {...stroke} d="M12 7.5V12l3 2" /></>,
  files: <path {...stroke} d="M4 6.5A1.5 1.5 0 0 1 5.5 5H10l2 2h6.5A1.5 1.5 0 0 1 20 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z" />,
  tables: <><rect {...stroke} x="4" y="5" width="16" height="14" rx="2" /><path {...stroke} d="M4 10h16M4 14.5h16M10 10v9" /></>,
  more: <><circle cx="6" cy="12" r="1.6" fill="currentColor" /><circle cx="12" cy="12" r="1.6" fill="currentColor" /><circle cx="18" cy="12" r="1.6" fill="currentColor" /></>,
  settings: <><circle {...stroke} cx="12" cy="12" r="3" /><path {...stroke} d="M12 3.5v2.2M12 18.3v2.2M3.5 12h2.2M18.3 12h2.2M6 6l1.6 1.6M16.4 16.4 18 18M6 18l1.6-1.6M16.4 7.6 18 6" /></>,
};
const Icon = ({ name }: { name: keyof typeof icons }) => <svg className="rail-icon" viewBox="0 0 24 24" aria-hidden="true">{icons[name]}</svg>;

/** A count on a rail icon; read as part of the button's name. */
function Count({ value, kind = 'wait' }: { value: number; kind?: 'wait' | 'unread' }) {
  if (value <= 0) return null;
  return <span className={kind === 'wait' ? 'badge mention-badge' : 'badge'}>
    <span aria-hidden="true">{value > 99 ? '99+' : value}</span><span className="sr-only">（{value} 件）</span>
  </span>;
}

const firstCharacter = (text: string) => new Intl.Segmenter().segment(text)[Symbol.iterator]().next().value?.segment ?? '我';

export interface RailProps {
  pins: readonly Category[];
  section: Section;
  moreOpen: boolean;
  counts: Partial<Record<Category, number>>;
  running: number;
  quotaOut: boolean;
  userName: string;
  signingOut: boolean;
  emergency: ReactNode;
  onCategory: (key: Category) => void;
  onHome: () => void;
  onMore: () => void;
  onSettings: () => void;
  onRunStatus: () => void;
  onSignOut: () => void;
}

export function Rail({
  pins, section, moreOpen, counts, running, quotaOut, userName, signingOut, emergency, onCategory, onHome, onMore, onSettings,
  onRunStatus, onSignOut,
}: RailProps) {
  const [account, setAccount] = useState(false);
  const unpinnedCount = categories.filter(item => !pins.includes(item.key)).reduce((sum, item) => sum + (counts[item.key] ?? 0), 0);
  const offRail = section !== 'settings' && !pins.includes(section);
  return (
    <div className="rail" role="group" aria-label="大類">
      <button type="button" className="rail-mark" title="Brain Ripple" aria-label="Brain Ripple" onClick={onHome}><RippleMark size={30} /></button>
      <div className="rail-pins">
        {pins.map((key, index) => (
          <button key={key} type="button" className={'rail-item' + (index >= 4 ? ' beyond-4' : '')}
            aria-current={!moreOpen && section === key ? 'page' : undefined} onClick={() => { onCategory(key); }}>
            <Icon name={key} /><span className="rail-label">{categoryLabel(key)}</span>
            <Count value={counts[key] ?? 0} kind={key === 'chat' ? 'unread' : 'wait'} />
          </button>
        ))}
        <button type="button" className={'rail-item' + (offRail ? ' lit' : '')} aria-expanded={moreOpen}
          aria-current={moreOpen ? 'page' : undefined} onClick={onMore}>
          <Icon name="more" /><span className="rail-label">更多</span><Count value={unpinnedCount} />
        </button>
      </div>
      <div className="rail-bottom">
        <button type="button" className={'run-ring' + (running > 0 ? ' running' : '') + (quotaOut ? ' quota' : '')}
          aria-label={`執行中 ${String(running)} 件${quotaOut ? '，有 AI 帳號額度用完' : ''}`} title="執行狀態" onClick={onRunStatus}>
          <span aria-hidden="true">{running}</span>
        </button>
        {emergency}
        <button type="button" className="rail-item" aria-current={section === 'settings' ? 'page' : undefined} onClick={onSettings}>
          <Icon name="settings" /><span className="rail-label">設定</span>
        </button>
        <div className="rail-account">
          <button type="button" className="avatar" aria-label={'帳號：' + userName} aria-expanded={account}
            onClick={() => { setAccount(open => !open); }}>{firstCharacter(userName)}</button>
          {account && (
            <div className="account-menu" role="group" aria-label="帳號">
              <strong>{userName}</strong>
              <button type="button" disabled={signingOut} onClick={onSignOut}>登出</button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** 「更多」: every category; a filled pin means it is on the rail. Pins can be moved up and down (keyboard too). */
export function MoreList({ pins, section, onOpen, onPins, problem }: {
  pins: readonly Category[]; section: Section;
  onOpen: (key: Category) => void; onPins: (next: Category[]) => void;
  problem?: string | undefined;
}) {
  return (
    <div className="sidebar-nav more-list">
      <div className="org">Bell Tech</div>
      <h2 className="section-title">更多</h2>
      <ul aria-label="全部大類">
        {categories.map(item => {
          const pinned = pins.includes(item.key);
          const at = pins.indexOf(item.key);
          return (
            <li key={item.key}>
              <button type="button" className="nav-item" aria-current={section === item.key ? 'page' : undefined}
                onClick={() => { onOpen(item.key); }}>
                <Icon name={item.key} /><span className="label">{item.label}</span>
              </button>
              <div className="pin-actions">
                {pinned && <>
                  <button type="button" className="link" disabled={at === 0} aria-label={`上移：${item.label}`}
                    onClick={() => { onPins(movePin(pins, item.key, -1)); }}>↑</button>
                  <button type="button" className="link" disabled={at === pins.length - 1} aria-label={`下移：${item.label}`}
                    onClick={() => { onPins(movePin(pins, item.key, 1)); }}>↓</button>
                </>}
                <button type="button" className="pin" aria-pressed={pinned}
                  aria-label={pinned ? `取消釘選：${item.label}` : `釘選到左側：${item.label}`}
                  onClick={() => { onPins(togglePin(pins, item.key)); }}>{pinned ? '●' : '○'}</button>
              </div>
            </li>
          );
        })}
      </ul>
      {problem && <p className="error" role="alert">{problem}</p>}
      <p className="muted nav-note">實心圓點＝在左側。順序固定，只有你能調整；換瀏覽器或電腦也會帶過去。</p>
    </div>
  );
}

/** 設定 › 我的 › 側欄點擊次數 (trial week): local counts only; clearing asks first because it cannot be undone. */
export function NavClicks() {
  const [counts, setCounts] = useState<ClickCounts>(() => readClicks());
  const [confirming, setConfirming] = useState(false);
  const total = Object.values(counts).reduce((sum, value) => sum + value, 0);
  return (
    <section className="content" aria-labelledby="nav-clicks">
      <header className="section-header"><h2 id="nav-clicks">側欄點擊次數</h2></header>
      <p className="muted">試用週用來調整左側預設順序。只存在這個瀏覽器、只記次數，不記內容，也不會上傳。</p>
      <div className="table-wrap">
        <table>
          <thead><tr><th scope="col">大類</th><th scope="col">點擊次數</th></tr></thead>
          <tbody>
            {categories.map(item => <tr key={item.key}><td>{item.label}</td><td>{counts[item.key] ?? 0}</td></tr>)}
          </tbody>
        </table>
      </div>
      {confirming ? (
        <div className="confirm" role="alertdialog" aria-label="確認清除點擊次數">
          <p>清除後不能復原。</p>
          <div className="form-actions">
            <button type="button" onClick={() => { setConfirming(false); }}>取消</button>
            <button type="button" className="danger" onClick={() => { clearClicks(); setCounts({}); setConfirming(false); }}>清除</button>
          </div>
        </div>
      ) : (
        <div className="form-actions">
          <button type="button" className="danger outline" disabled={total === 0} onClick={() => { setConfirming(true); }}>清除點擊次數</button>
        </div>
      )}
    </section>
  );
}
