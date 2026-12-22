import { useState } from 'react';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import {
  promotionExpiryDays, promotionLevels, promotionMaxMessages, promotionTargetKind, promotionTargetLabels,
} from '@brain-ripple/contracts/promotions';
import type { PromotionMade, PromotionResult, PromotionTargetKind } from '@brain-ripple/contracts/promotions';
import type { Tier } from '@brain-ripple/contracts/members';

import { levelNames } from './kb-api.ts';
import { routeHash } from './route.ts';

/** Where the messages are: a channel with its level, or a DM between two people. */
export type PromoteSource = { kind: 'channel'; level: DataLevel } | { kind: 'dm' };

/**
 * What can be promoted here, or undefined when nothing can: a private channel (409 until space permissions exist), a
 * group DM (spec 第 7 點; by its kind, also when only two people are left in it), or a DM whose other person left.
 */
export function promoteSource({ kind, channel, dmMembers, group, left }: {
  kind: 'channel' | 'dm'; channel: { visibility: 'public' | 'private'; data_level: DataLevel } | undefined;
  dmMembers: readonly string[] | undefined; group: boolean; left: boolean;
}): PromoteSource | undefined {
  if (kind === 'channel') return channel?.visibility === 'public' ? { kind, level: channel.data_level } : undefined;
  return !left && !group && dmMembers?.length === 2 ? { kind } : undefined;
}

export const promoteLabel = (source: PromoteSource) => source.kind === 'dm' ? '升級成工作項' : '升級成工作項／決策';

/** Ticks or unticks a message; the 21st is not taken. */
export function togglePick(picked: ReadonlySet<string>, id: string): ReadonlySet<string> {
  const next = new Set(picked);
  if (!next.delete(id) && next.size < promotionMaxMessages) next.add(id);
  return next;
}

const readers: Readonly<Record<DataLevel, readonly Tier[]>> = {
  public: ['core', 'inner', 'outer', 'guest'], internal: ['core', 'inner', 'outer'], confidential: ['core', 'inner'], secret: ['core'],
};

/**
 * Who can read the copy. A DM's copy is 機密, and so is every decision, whatever the channel (migration 107: data_level
 * defaults to confidential, and the person who made it reads it too).
 */
export function whoReads(source: PromoteSource, target: PromotionTargetKind, count: number, tierName: (tier: Tier) => string) {
  const copied = `這 ${String(count)} 則訊息會複製成一筆${promotionTargetLabels[target]}，`;
  // The default the server takes (contracts promotionLevels): a public channel's work item is internal.
  const level = source.kind === 'dm' ? 'confidential' : promotionLevels(target, source.level)[0] ?? 'confidential';
  if (level === 'public') return `${copied}全公司都看得到，包含${tierName('guest')}。`;
  const names = readers[level].map(tierName);
  const who = names.length > 1 ? names.slice(0, -1).join('、') + '和' + String(names.at(-1)) : names.join('');
  const also = target === 'decision' ? '你自己也看得到' : `不只這個${source.kind === 'dm' ? '私訊裡的人' : '頻道的成員'}`;
  return `${copied}資料等級是「${levelNames[level]}」，${who}看得到，${also}。`;
}

/** Why 決策 cannot be picked here, if so: the server's two rules (promotions.ts: 403 for a guest, 409 for the level).
 *  My tier is undefined until the server has said who I am: 決策 stays off until then. */
export function decisionRefusal(source: PromoteSource, tier: Tier | undefined, tierName: (tier: Tier) => string) {
  if (source.kind === 'dm') return undefined;
  if (tier === 'guest') return `你的身分是「${tierName('guest')}」，不能建立決策，只能升級成工作項。`;
  if (source.level !== 'public') return `這個頻道的資料等級是「${levelNames[source.level]}」。只有資料等級為「公開」的頻道，訊息才能升級成決策。`;
  return tier === undefined ? '還在確認你的身分，暫時不能選決策。可以先升級成工作項。' : undefined;
}

/** Ticked messages that left the screen (removed, or not read again after a reconnection) are not sent: say so. */
const Gone = ({ gone }: { gone: number }) => gone > 0
  ? <p className="muted" role="status">有 {gone} 則選過的訊息已被移除，或不在目前載入的畫面裡，不會一起升級。</p> : null;

/** Under the messages while ticking. */
export function PromoteBar({ count, gone, onNext, onCancel }: { count: number; gone: number; onNext: () => void; onCancel: () => void }) {
  return (
    <div className="promote-bar" role="group" aria-label="選取要升級的訊息">
      <span role="status">已選 {count} 則（最多 {promotionMaxMessages} 則）</span>
      <Gone gone={gone} />
      <div className="form-actions">
        <button type="button" className="primary" disabled={count === 0} onClick={onNext}>下一步</button>
        <button type="button" onClick={onCancel}>取消</button>
      </div>
    </div>
  );
}

/** 送出 is on with a message, a title, nothing sending, and a target still allowed: if 決策 was picked and stopped being
 * allowed meanwhile (the channel's level or my tier changed), pick again first. */
export function promoteReady({ count, title, busy, target, refusal }: {
  count: number; title: string; busy: boolean; target: PromotionTargetKind; refusal: string | undefined;
}) {
  return count > 0 && title.trim() !== '' && !busy && !(target === 'decision' && refusal !== undefined);
}

export interface PromoteDraft { target_kind: PromotionTargetKind; title: string; note: string }

export function PromoteForm({ source, count, gone, peer, tier, busy, error, tierName, onSubmit, onBack, onCancel }: {
  source: PromoteSource; count: number; gone: number; peer: string; tier: Tier | undefined; busy: boolean; error: string; tierName: (tier: Tier) => string;
  onSubmit: (draft: PromoteDraft) => void; onBack: () => void; onCancel: () => void;
}) {
  const [target, setTarget] = useState<PromotionTargetKind>('work_item');
  const [title, setTitle] = useState('');
  const [note, setNote] = useState('');
  const refusal = decisionRefusal(source, tier, tierName);
  const ready = promoteReady({ count, title, busy, target, refusal });
  return (
    <form className="promote-form" aria-label="升級訊息" aria-busy={busy}
      onSubmit={event => { event.preventDefault(); if (ready) onSubmit({ target_kind: target, title: title.trim(), note }); }}
      onKeyDown={event => { if (event.key === 'Escape' && !busy) { event.stopPropagation(); onCancel(); } }}>
      <h2>升級 {count} 則訊息</h2>
      <Gone gone={gone} />
      {source.kind === 'channel' && (
        <fieldset disabled={busy}>
          <legend>要建立什麼</legend>
          {promotionTargetKind.options.map(option => (
            <label key={option}>
              <input type="radio" name="promote-target" value={option} checked={target === option}
                disabled={option === 'decision' && refusal !== undefined}
                aria-describedby={option === 'decision' && refusal ? 'promote-refusal' : undefined}
                onChange={() => { setTarget(option); }} />
              {promotionTargetLabels[option]}
            </label>
          ))}
          {refusal && <p id="promote-refusal" className="muted">{refusal}</p>}
        </fieldset>
      )}
      <section className="promote-readers" aria-label="誰看得到">
        <h3>誰看得到</h3>
        {source.kind === 'dm' && <p><strong>{peer} 同意後才會建立。</strong>{peer} 會看到你選的訊息、標題和補充；{promotionExpiryDays} 天沒回應會自動作廢。</p>}
        <p>{source.kind === 'dm' && '同意後，'}{whoReads(source, target, count, tierName)}</p>
        <p>你填的標題和補充，這些人也看得到。會一起複製每則訊息是誰寫的和時間。附檔不會複製。刪除原本的訊息，不會刪掉已經複製出去的內容。</p>
        <p>之後 Agent 處理這筆{promotionTargetLabels[target]}時，可能會讀到這段內容。</p>
      </section>
      <label>標題
        <input value={title} maxLength={200} required autoFocus disabled={busy} onChange={event => { setTitle(event.currentTarget.value); }} />
      </label>
      <label>補充（可以不填）
        <textarea value={note} maxLength={2000} rows={2} disabled={busy} onChange={event => { setNote(event.currentTarget.value); }} />
      </label>
      <div className="promote-send">
        {error && <p className="error" role="alert">{error}</p>}
        <div className="form-actions">
          <button type="submit" className="primary" disabled={!ready}>
            {busy ? '送出中…' : source.kind === 'dm' ? '送出，等對方同意' : '建立' + promotionTargetLabels[target]}</button>
          <button type="button" disabled={busy} onClick={onBack}>回去重選</button>
          <button type="button" disabled={busy} onClick={onCancel}>取消</button>
        </div>
      </div>
    </form>
  );
}

/** What happened, above the messages until closed. */
export function PromoteResult({ answer, onClose }: { answer: PromotionMade | PromotionResult; onClose: () => void }) {
  const { promotion } = answer;
  const label = promotionTargetLabels[promotion.target_kind];
  return (
    <div className="notice promote-result" role="status">
      {'object_id' in answer
        ? <span>已建立{label}「{promotion.title}」。<a href={promotion.target_kind === 'decision'
          ? routeHash({ view: 'decision', id: answer.object_id }) : routeHash({ view: 'work-items' })}>查看{label}</a></span>
        : <span>已送出「{promotion.title}」，等對方同意後才會建立{label}。{promotionExpiryDays} 天沒回應會自動作廢。</span>}
      <button type="button" onClick={onClose}>關閉</button>
    </div>
  );
}
