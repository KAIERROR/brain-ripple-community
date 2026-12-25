import { useEffect, useState } from 'react';
import { limits } from '@brain-ripple/contracts/chat';
import type { Dm } from '@brain-ripple/contracts/chat';
import { dataLevel, dataLevelRank, tierDataCeiling, type DataLevel } from '@brain-ripple/contracts/policy';

import { ApiFailure } from './api.ts';
import type { ChatApi } from './chat-api.ts';
import { ChannelMembers } from './channel-members.tsx';
import type { ChannelMembersProps } from './channel-members.tsx';
import { levelNames } from './kb-api.ts';
import type { Route } from './route.ts';
import type { ChatState } from './use-chat.ts';
import { groupPickRange } from './dm-names.ts';

interface ViewProps { api: ChatApi; chat: ChatState; onNavigate: (route: Route) => void }

export function creatableLevels(tier: keyof typeof tierDataCeiling | undefined): DataLevel[] {
  const ceiling = tier ? tierDataCeiling[tier] : 'internal';
  return dataLevel.options.filter(level => dataLevelRank[level] <= dataLevelRank[ceiling]);
}

function useAction(chat: ChatState) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (problem) {
      if (problem instanceof ApiFailure && problem.status === 401) chat.fail(problem);
      else setError(problem instanceof ApiFailure ? problem.message : '目前無法完成，請稍後再試。');
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, run };
}

/** The submitted level, only if the creator may pick it; else 內部, or the lowest they may create (a guest only has 公開). */
export function pickLevel(value: string, levels: ReturnType<typeof creatableLevels>) {
  return levels.find(level => level === value) ?? (levels.includes('internal') ? 'internal' : levels[0] ?? 'public');
}

export function NewChannel({ api, chat, onNavigate, tier }: ViewProps & { tier?: keyof typeof tierDataCeiling | undefined }) {
  const { busy, error, run } = useAction(chat);
  const levels = creatableLevels(tier);
  return (
    <section className="content">
      <header className="section-header"><h1>建立頻道</h1></header>
      {error && <p className="error" role="alert">{error}</p>}
      <form className="entry-form" aria-label="建立頻道" onSubmit={event => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const text = (name: string) => { const value = form.get(name); return typeof value === 'string' ? value : ''; };
        void run(async () => {
          const channel = await api.createChannel({
            name: text('name'), description: text('description'),
            visibility: text('visibility') === 'private' ? 'private' : 'public',
            data_level: pickLevel(text('data_level'), levels),
          });
          chat.addChannel(channel);
          onNavigate({ view: 'channel', id: channel.id });
        });
      }}>
        <label>名稱<input name="name" required maxLength={limits.channelName} /></label>
        <label>說明<textarea name="description" maxLength={2000} /></label>
        {levels.length > 1 ? (
          <label>資料等級
            <select name="data_level" defaultValue="internal">
              {levels.map(level => <option key={level} value={level}>{levelNames[level]}</option>)}
            </select>
          </label>
        ) : (
          <p className="hint">你目前只能建立「{levelNames[levels[0] ?? 'public']}」頻道。<input type="hidden" name="data_level" value={levels[0] ?? 'public'} /></p>
        )}
        <p className="hint">頻道內的 AI 回答最高只會用到這個等級的資料；只能選你自己讀得到的等級，建立後不能改。</p>
        <fieldset className="choices">
          <legend>誰可以加入</legend>
          <label><input type="radio" name="visibility" value="public" defaultChecked />公開：同事都可以瀏覽並加入</label>
          <label><input type="radio" name="visibility" value="private" />私人：只有被加入的人看得到</label>
        </fieldset>
        <div className="form-actions">
          <button className="primary" type="submit" disabled={busy}>建立頻道</button>
          <button type="button" onClick={() => { onNavigate({ view: 'home' }); }}>取消</button>
        </div>
      </form>
    </section>
  );
}

// Lists may have changed since sign-in (new channels, new colleagues), so reload them on open.
function useFreshLists(chat: Pick<ChatState, 'refresh'>) {
  const { refresh } = chat;
  useEffect(() => { void Promise.resolve().then(refresh); }, [refresh]);
}

/** Beside a channel's title: how many people are in it (邀同事 is in the title's 「⋯」).
 *  Nobody is told when a colleague joins a public channel, so the count is read again each time a channel is opened. */
export function ChannelPeople({ chat, count, people }: {
  chat: Pick<ChatState, 'refresh'>; count: number;
  /** With it, the count opens the member list (「移出」, 「退出頻道」); without it, the count is only text. */
  people?: Omit<ChannelMembersProps, 'count'> | undefined;
}) {
  useFreshLists(chat);
  if (people) return <ChannelMembers {...people} count={count} />;
  return <span className="channel-people">{count} 人</span>;
}

/** Where 邀同事 in a channel's 「⋯」 leads, or undefined when it is not shown: only for who may invite, never in an archived channel. */
export function inviteRoute(channel: { archived?: boolean | undefined }, canInvite: boolean, canManageMembers: boolean): Route | undefined {
  if (!canInvite || channel.archived === true) return undefined;
  return { view: canManageMembers ? 'people' : 'invites' };
}

export function BrowseChannels({ api, chat, onNavigate }: ViewProps) {
  const { busy, error, run } = useAction(chat);
  useFreshLists(chat);
  const open = chat.channels.filter(channel => channel.visibility === 'public' && !channel.archived);
  return (
    <section className="content">
      <header className="section-header"><h1>公開頻道</h1></header>
      {error && <p className="error" role="alert">{error}</p>}
      <ul className="card-list" aria-label="公開頻道">
        {open.length === 0 && <li className="empty">目前沒有公開頻道。</li>}
        {open.map(channel => (
          <li key={channel.id}>
            <div><strong># {channel.name}</strong><small>{channel.description || '沒有說明'} · {channel.member_count} 位成員</small></div>
            {channel.my_role ? (
              <button onClick={() => { onNavigate({ view: 'channel', id: channel.id }); }}>開啟</button>
            ) : (
              <button className="primary" disabled={busy} aria-label={`加入 ${channel.name}`} onClick={() => {
                void run(async () => {
                  await api.joinChannel(channel.id, chat.me);
                  chat.addChannel({ ...channel, my_role: 'member', member_count: channel.member_count + 1 });
                  onNavigate({ view: 'channel', id: channel.id });
                });
              }}>加入</button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function NewDm({ api, chat, onNavigate }: ViewProps) {
  const { busy, error, run } = useAction(chat);
  useFreshLists(chat);
  const people = chat.members.filter(member => member.id !== chat.me);
  const [ticked, setTicked] = useState<readonly string[]>([]);
  const picked = ticked.filter(id => people.some(member => member.id === id));
  const { min, max } = groupPickRange;
  const full = picked.length >= max;
  const open = (start: () => Promise<Dm>) => {
    void run(async () => {
      const dm = await start();
      chat.addDm(dm);
      onNavigate({ view: 'dm', id: dm.id });
    });
  };
  return (
    <section className="content">
      <header className="section-header"><h1>新私訊</h1></header>
      <p className="muted">私訊只有裡面的人看得到。一對一按「傳私訊」；群組先勾 {min} 到 {max} 位同事（連你 {min + 1} 到 {max + 1} 人），再按「開群組私訊」。
        同一組人會回到同一則群組私訊；之後不能加人，也不能退出。</p>
      {error && <p className="error" role="alert">{error}</p>}
      <ul className="card-list" aria-label="成員">
        {people.length === 0 && <li className="empty">工作區還沒有其他成員。</li>}
        {people.map(member => {
          const checked = picked.includes(member.id);
          return (
            <li key={member.id}>
              {people.length >= min
                ? <label className="dm-pick">
                  <input type="checkbox" checked={checked} disabled={busy || (!checked && full)} aria-label={`把 ${member.name} 加進群組`}
                    onChange={() => { setTicked(checked ? picked.filter(id => id !== member.id) : [...picked, member.id]); }} />
                  <strong>{member.name}</strong>
                </label>
                : <strong>{member.name}</strong>}
              <button className="primary" disabled={busy} aria-label={`傳私訊給 ${member.name}`}
                onClick={() => { open(() => api.openDm(member.id)); }}>傳私訊</button>
            </li>
          );
        })}
      </ul>
      {people.length >= min && (
        <div className="dm-group-bar">
          <button className="primary" disabled={busy || picked.length < min} onClick={() => { open(() => api.openGroupDm(picked)); }}>
            開群組私訊（{picked.length + 1} 人）
          </button>
          <span className="muted" role="status">
            {picked.length < min ? `再勾 ${String(min - picked.length)} 位就能開群組私訊。`
              : full ? `已選到上限：連你 ${String(max + 1)} 人。` : `已選 ${String(picked.length)} 位同事。`}
          </span>
        </div>
      )}
    </section>
  );
}

