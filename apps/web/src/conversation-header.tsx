import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { limits } from '@brain-ripple/contracts/chat';

import type { Topic } from './chat-api.ts';
import { useMenuKeys } from './menu-keys.ts';

/** What is known of a channel's 「Agent 自動發言」. Not read yet, or not readable, is never taken as off. */
export type AutoSpeak = 'on' | 'off' | 'loading' | 'unknown';
export const autoSpeakWords: Record<AutoSpeak, string> = { on: '開', off: '關', loading: '讀取中', unknown: '讀不到' };

export function autoSpeakOf(channel: object | undefined, listFailed: boolean): AutoSpeak {
  if (!channel) return listFailed ? 'unknown' : 'loading';
  if (!('agent_auto_speak' in channel)) return 'unknown';
  return channel.agent_auto_speak === true ? 'on' : 'off';
}

/** Topics started from 「＋ 新主題…」 and not sent to yet, one per channel: such a topic is in no list, and its empty page
 *  stays (「這個主題還沒有訊息」) instead of going back to 全部主題 as a topic whose name is gone does. Kept for this tab only:
 *  a topic left before its first message is not kept anywhere. */
const started = new Map<string, string>();
export const startedTopic = (channelId: string) => started.get(channelId);
export function startTopic(channelId: string, topic: string | undefined) {
  if (topic === undefined) started.delete(channelId);
  else started.set(channelId, topic);
}

/** Unread messages in the topics other than the one shown; 「全部主題」 shows every topic, so none are other. */
export function otherTopicsUnread(topics: readonly Topic[], topic: string | undefined) {
  return topic === undefined ? 0 : topics.reduce((sum, item) => sum + (item.topic === topic ? 0 : item.unread_count), 0);
}

const count = (unread: number) => unread > 0
  ? <span className="badge" aria-label={`${String(unread)} 則未讀`}>{unread}</span> : null;

/** The topic of a channel, chosen from its title: 「全部主題」, each topic with its unread count, and a new one. */
export function TopicMenu({ topics, topic, onTopic }: {
  topics: readonly Topic[]; topic: string | undefined; onTopic: (topic: string | undefined, started: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [naming, setNaming] = useState<string>();
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const close = () => { setOpen(false); setNaming(undefined); button.current?.focus(); };
  const onKeyDown = useMenuKeys(open, close, list);
  const others = otherTopicsUnread(topics, topic);
  const pick = (next: string | undefined, isNew = false) => { setOpen(false); setNaming(undefined); onTopic(next, isNew); };
  const allUnread = topics.reduce((sum, item) => sum + item.unread_count, 0);
  return (
    <div className="topic-menu" onKeyDown={onKeyDown}
      onBlur={event => { if (open && !event.currentTarget.contains(event.relatedTarget)) { setOpen(false); setNaming(undefined); } }}>
      <button ref={button} type="button" className="topic-menu-open" aria-haspopup="true" aria-expanded={open}
        title={topic} onClick={() => { setOpen(value => !value); setNaming(undefined); }}>
        <span className="label">主題：{topic ?? '全部主題'}</span>
        {others > 0 && <span className="badge" aria-label={`其他主題 ${String(others)} 則未讀`}>{others}</span>}
        <span aria-hidden="true"> ▾</span>
      </button>
      {open && (
        <div ref={list} className="topic-menu-list" role="group" aria-label="選主題">
          <button type="button" aria-current={topic === undefined ? 'page' : undefined} onClick={() => { pick(undefined); }}>
            <span className="label">全部主題</span>{topic === undefined ? <span aria-hidden="true">✓</span> : count(allUnread - unreadOf(topics, topic))}
          </button>
          {topics.map(item => (
            <button key={item.topic} type="button" title={item.topic} aria-current={item.topic === topic ? 'page' : undefined}
              onClick={() => { pick(item.topic); }}>
              <span className="label">{item.topic}</span>{item.topic === topic ? <span aria-hidden="true">✓</span> : count(item.unread_count)}
            </button>
          ))}
          {naming === undefined
            ? <button type="button" className="new-topic" onClick={() => { setNaming(''); }}>＋ 新主題…</button>
            : <input className="new-topic" aria-label="新主題的名稱" placeholder="新主題的名稱，按 Enter" value={naming} maxLength={limits.topic}
              autoFocus onChange={event => { setNaming(event.currentTarget.value); }}
              onKeyDown={event => {
                if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                event.preventDefault();
                const name = naming.trim();
                if (name) pick(name, !topics.some(item => item.topic === name));
              }} />}
        </div>
      )}
    </div>
  );
}

const unreadOf = (topics: readonly Topic[], topic: string | undefined) =>
  topics.find(item => item.topic === topic)?.unread_count ?? 0;

/** 「⋯」 at the end of a channel's title: what 「Agent 自動發言」 is (read only), then 邀同事 and 頻道設定. */
export function ChannelMoreMenu({ autoSpeak, items }: { autoSpeak: AutoSpeak; items: readonly { label: string; onPick: () => void }[] }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const close = () => { setOpen(false); button.current?.focus(); };
  const onKeyDown = useMenuKeys(open, close, list);
  return (
    <div className="more-menu channel-more" onKeyDown={onKeyDown}
      onBlur={event => { if (open && !event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
      <button ref={button} type="button" className="link" aria-haspopup="true" aria-expanded={open}
        aria-label={'更多選項，' + autoSpeakState(autoSpeak)} onClick={() => { setOpen(value => !value); }}>⋯</button>
      {open && (
        <div ref={list} role="group" aria-label="頻道的更多選項" className="more-menu-list">
          <AutoSpeakNote autoSpeak={autoSpeak} />
          {items.map(item => (
            <button key={item.label} type="button" onClick={() => { setOpen(false); item.onPick(); }}>{item.label}</button>
          ))}
        </div>
      )}
    </div>
  );
}

/** On has no effect while the feature is not open, so every place that says it is on says that too. */
const autoSpeakOn = 'Agent 自動發言（還沒開放）';
const autoSpeakState = (autoSpeak: AutoSpeak) =>
  (autoSpeak === 'on' ? autoSpeakOn : 'Agent 自動發言') + '：' + autoSpeakWords[autoSpeak];

const autoSpeakHelp: Record<AutoSpeak, string> = {
  on: '這個功能還沒開放，Agent 只在被 @ 時回覆。要關掉請到頻道設定。',
  off: 'Agent 只在被 @ 時回覆。',
  loading: '還在讀這個頻道的設定。',
  unknown: '讀不到這個頻道的設定，請重新載入。',
};

/** The first lines of the opened 「⋯」: the state and what it means here. */
export function AutoSpeakNote({ autoSpeak }: { autoSpeak: AutoSpeak }) {
  return (
    <p className={'auto-speak-state ' + autoSpeak} role="note">
      <span aria-hidden="true">● </span>{autoSpeakState(autoSpeak)}
      <small>{autoSpeakHelp[autoSpeak]}</small>
    </p>
  );
}

/** Beside the people count while 「Agent 自動發言」 is on: words at every width, shorter below 900 px. */
export function AutoSpeakWords({ autoSpeak }: { autoSpeak: AutoSpeak }): ReactNode {
  if (autoSpeak !== 'on') return null;
  return <span className="auto-speak" role="note"><span className="wide">{autoSpeakOn}</span><span className="narrow">自動發言（還沒開放）</span></span>;
}

