// The member list behind a channel's 「N 人」: who is in it, 「移出」 for the owner and 「退出頻道」 for oneself.
import { useEffect, useRef, useState } from 'react';
import type { Channel } from '@brain-ripple/contracts/chat';
import type { Tier } from '@brain-ripple/contracts/members';
import { dataLevelRank, tierDataCeiling } from '@brain-ripple/contracts/policy';

import { ApiFailure } from './api.ts';
import type { ChannelPeopleApi, ChannelPerson } from './chat-api.ts';
import { backToDelete, useSecondPress } from './data-tables-forms.tsx';
import type { ChatState } from './use-chat.ts';

export interface ChannelMembersProps {
  api: ChannelPeopleApi;
  channel: Pick<Channel, 'id' | 'name' | 'my_role' | 'unit' | 'visibility' | 'data_level'>;
  /** The person's own tier. */
  tier: Tier | undefined;
  chat: Pick<ChatState, 'me' | 'memberMap' | 'refresh' | 'fail'>;
  count: number;
  /** After the person left the channel themselves: the screen leaves it too. */
  onLeft: () => void;
}

const failed = (problem: unknown) => problem instanceof ApiFailure ? problem.message : '目前無法完成，請稍後再試。';

/** Leaving takes one press where the person can join again by themselves: a member of a public channel whose data level
 *  their tier reads. Anyone else is asked: someone has to add them again (a private channel, a guest, a level above their
 *  tier), or they would come back as a member (an owner). */
export const leavesAtOnce = (channel: Pick<Channel, 'visibility' | 'my_role' | 'data_level'>, tier: Tier | undefined) =>
  channel.visibility === 'public'
  && channel.my_role === 'member'
  && tier !== undefined && tier !== 'guest'
  && dataLevelRank[channel.data_level] <= dataLevelRank[tierDataCeiling[tier]];

export function ChannelMembers({ api, channel, tier, chat, count, onLeft }: ChannelMembersProps) {
  const [open, setOpen] = useState(false);
  const [people, setPeople] = useState<ChannelPerson[]>();
  const [problem, setProblem] = useState('');
  // Read again each time the list opens (the press that opens it clears the last problem); the screen re-renders often,
  // so the sign-out handler is read from a ref.
  const fail = useRef(chat.fail);
  useEffect(() => { fail.current = chat.fail; });
  useEffect(() => {
    if (!open) return;
    let current = true;
    api.list(channel.id).then(list => { if (current) setPeople(list); }, (failure: unknown) => {
      if (!current) return;
      if (failure instanceof ApiFailure && failure.status === 401) fail.current(failure);
      else setProblem(failed(failure));
    });
    return () => { current = false; };
  }, [open, api, channel.id]);

  const unit = channel.unit !== null;
  const removed = (userId: string) => {
    if (userId === chat.me) {
      void chat.refresh();
      onLeft();
      return;
    }
    setPeople(current => current?.filter(person => person.user_id !== userId));
    void chat.refresh();
  };
  return (
    <span className="channel-people-wrap">
      <button type="button" className="channel-people" aria-expanded={open} aria-controls={'channel-members-' + channel.id}
        onClick={() => {
          if (!open) setProblem('');
          setOpen(!open);
        }}>{count} 人</button>
      {open && <section id={'channel-members-' + channel.id} className="channel-members" aria-label="頻道成員">
        {unit && <p className="channel-members-note">部門或專案頻道的成員，請到部門或專案頁面管理。</p>}
        {problem && <p role="alert" className="channel-members-note">{problem}</p>}
        {people === undefined && !problem && <p className="channel-members-note">讀取中…</p>}
        {people && <ul aria-label="成員名單">
          {people.map(person => <MemberRow key={person.user_id} api={api} channelId={channel.id} person={person}
            name={chat.memberMap.get(person.user_id)?.name ?? '成員'} self={person.user_id === chat.me}
            atOnce={person.user_id === chat.me && leavesAtOnce(channel, tier)}
            canRemove={!unit && channel.my_role === 'owner' && person.role === 'member'} unit={unit}
            onRemoved={() => { removed(person.user_id); }} onUnauthorized={chat.fail} />)}
        </ul>}
      </section>}
    </span>
  );
}

function MemberRow({ api, channelId, person, name, self, atOnce, canRemove, unit, onRemoved, onUnauthorized }: {
  api: ChannelPeopleApi; channelId: string; person: ChannelPerson; name: string; self: boolean; atOnce: boolean;
  canRemove: boolean; unit: boolean; onRemoved: () => void; onUnauthorized: (failure: ApiFailure) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const second = useSecondPress();
  const shown = !unit && (self || canRemove);
  const [label, confirm, cancel] = self
    ? ['退出頻道', '確定退出頻道', '取消退出頻道']
    : ['移出', `確定移出 ${name}`, `取消移出 ${name}`];
  const act = () => {
    setBusy(true);
    setProblem('');
    api.remove(channelId, person.user_id).then(() => {
      setConfirming(false);
      onRemoved();
    }, (failure: unknown) => {
      if (failure instanceof ApiFailure && failure.status === 401) onUnauthorized(failure);
      else setProblem(failed(failure));
      setConfirming(false);
    }).finally(() => { setBusy(false); });
  };
  return (
    <li className="channel-member">
      <span className="channel-member-name">{name}{self ? '（你）' : ''}</span>
      <span>{person.role === 'owner' && <span className="kind-badge">擁有者</span>}</span>
      <span className="channel-member-action">
        {shown && <>
          <button type="button" className={confirming ? 'danger' : undefined} disabled={busy}
            aria-label={confirming ? confirm : self ? label : `移出 ${name}`} onKeyDown={second.held} onClick={event => {
              if (atOnce) { act(); return; }
              if (!confirming) { second.asked(); setConfirming(true); return; }
              if (second.tooSoon(event)) return;
              act();
            }}>{confirming ? (self ? '確定退出' : '確定移出') : label}</button>
          {confirming && <button type="button" aria-label={cancel} onKeyDown={second.held} onClick={event => {
            backToDelete(event);
            setConfirming(false);
          }}>取消</button>}
        </>}
      </span>
      {problem && <p role="alert" className="channel-member-problem">{problem}</p>}
    </li>
  );
}
