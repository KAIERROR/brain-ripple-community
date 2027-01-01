import { useEffect, useRef, useState } from 'react';
import { dataLevel } from '@brain-ripple/contracts/policy';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import {
  promotionExpiryDays, promotionLevelNotes, promotionLevels, promotionMaxMessages, promotionTargetKind, promotionTargetLabels,
} from '@brain-ripple/contracts/promotions';
import type { PromotionCreate, PromotionMade, PromotionResult, PromotionTargetKind } from '@brain-ripple/contracts/promotions';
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

/**
 * Whether a press is one on the row itself, which ticks its message: not on a link or a control in it, and not inside a
 * file opened from it. React passes that last one to the row too, though the open file is elsewhere on the page.
 */
export function pressesRow(row: Element, target: EventTarget): boolean {
  if (!(target instanceof Element)) return true;
  return row.contains(target) && !target.closest('a, button, input, label');
}

const readers: Readonly<Record<DataLevel, readonly Tier[]>> = {
  public: ['core', 'inner', 'outer', 'guest'], internal: ['core', 'inner', 'outer'], confidential: ['core', 'inner'], secret: ['core'],
};

const reads = (tier: Tier, level: DataLevel) => readers[level].includes(tier);

/** The level the server uses when none is named: 機密 for a DM's copy (data_level defaults to it), else contracts promotionLevels. */
const defaultLevel = (source: PromoteSource, target: PromotionTargetKind): DataLevel =>
  source.kind === 'dm' ? 'confidential' : promotionLevels(target, source.level)[0] ?? 'confidential';

/**
 * The levels I may pick for the copy, widest first; none when there is nothing to pick. The server's rules (promotions.ts):
 * only core and inner pick, never wider than the channel, never a level they do not read, and never for a DM.
 */
export function levelChoices(source: PromoteSource, target: PromotionTargetKind, tier: Tier | undefined): readonly DataLevel[] {
  if (source.kind === 'dm' || (tier !== 'core' && tier !== 'inner')) return [];
  const allowed = promotionLevels(target, source.level);
  const choices = dataLevel.options.filter(level => allowed.includes(level) && reads(tier, level));
  return choices.length > 1 ? choices : [];
}

/** The level on the form: the default until I pick one. A picked level that can no longer be picked is not replaced:
 *  there is none until I pick again, unless it is the default anyway. */
export function formLevel(picked: DataLevel | undefined, choices: readonly DataLevel[], byDefault: DataLevel): DataLevel | undefined {
  if (picked === undefined || picked === byDefault) return byDefault;
  return choices.includes(picked) ? picked : undefined;
}

/** Who can read the copy, and whether I am one of them: a decision may be above the level I read. */
export function whoReads(source: PromoteSource, target: PromotionTargetKind, count: number, tierName: (tier: Tier) => string,
  { level = defaultLevel(source, target), tier }: { level?: DataLevel | undefined; tier?: Tier | undefined } = {}) {
  const copied = `這 ${String(count)} 則訊息會複製成一筆${promotionTargetLabels[target]}，`;
  if (level === 'public') return `${copied}資料等級是「${levelNames.public}」，全公司都看得到，包含${tierName('guest')}。`;
  const names = readers[level].map(tierName);
  const who = names.length > 1 ? names.slice(0, -1).join('、') + '和' + String(names.at(-1)) : names.join('');
  const also = source.kind === 'channel' && tier && !reads(tier, level) ? '建立後你自己看不到'
    : `不只這個${source.kind === 'dm' ? '私訊裡的人' : '頻道的成員'}`;
  return `${copied}資料等級是「${levelNames[level]}」，${who}看得到，${also}。`;
}

/** Why I can promote nothing from this channel, if so: I would not read the work item (the server answers 403), and then
 *  no decision can be made here either. A DM's copy is made by the person who accepts it, so it is not refused here. */
export function workItemRefusal(source: PromoteSource, tier: Tier | undefined, tierName: (tier: Tier) => string) {
  if (source.kind === 'dm' || tier === undefined) return undefined;
  const level = defaultLevel(source, 'work_item');
  return reads(tier, level) ? undefined
    : `從這個頻道升級的工作項，資料等級是「${levelNames[level]}」，你的身分「${tierName(tier)}」讀不到。請找能讀的成員代升。`;
}

/** Why 決策 cannot be picked here, if so. My tier is undefined until the server has said who I am: 決策 stays off until then. */
export function decisionRefusal(source: PromoteSource, tier: Tier | undefined, tierName: (tier: Tier) => string) {
  if (source.kind === 'dm') return undefined;
  const refusal = workItemRefusal(source, tier, tierName);
  if (refusal) return refusal;
  if (promotionLevels('decision', source.level).length === 0) {
    return `這個頻道的資料等級是「${levelNames[source.level]}」。只有資料等級為「公開」或「內部」的頻道，訊息才能升級成決策。`;
  }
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

/** 送出 is on with a message, a title, nothing sending, and a target that is still allowed: if what was picked stopped being
 * allowed meanwhile (the channel's level or my tier changed), pick again first. */
export function promoteReady({ count, title, busy, refusal }: {
  count: number; title: string; busy: boolean; refusal: string | undefined;
}) {
  return count > 0 && title.trim() !== '' && !busy && refusal === undefined;
}

/** data_level only when there was a choice; without it the server takes its default. */
export interface PromoteDraft { target_kind: PromotionTargetKind; title: string; note: string; data_level?: DataLevel | undefined }

/** What the filled form hands over: the picked level when there was a choice. */
export function promoteDraft({ target, title, note, choices, level }: {
  target: PromotionTargetKind; title: string; note: string; choices: readonly DataLevel[]; level: DataLevel;
}): PromoteDraft {
  return { target_kind: target, title: title.trim(), note, ...(choices.length > 0 && { data_level: level }) };
}

/** What is sent for a draft. A DM's copy is always a work item at the server's own level. */
export function promoteInput(from: { kind: 'channel' | 'dm'; id: string }, messageIds: string[], draft: PromoteDraft): PromotionCreate {
  const rest = { message_ids: messageIds, title: draft.title, ...(draft.note.trim() && { note: draft.note }) };
  if (from.kind === 'dm') return { source_kind: 'dm', dm_id: from.id, target_kind: 'work_item', ...rest };
  return { source_kind: 'channel', channel_id: from.id, target_kind: draft.target_kind,
    ...(draft.data_level && { data_level: draft.data_level }), ...rest };
}

/** The level menu; a wide level says who else will read the copy. */
export function PromoteLevel({ choices, level, onChange }: {
  choices: readonly DataLevel[]; level: DataLevel | undefined; onChange: (level: DataLevel) => void;
}) {
  const note = level === 'public' || level === 'internal' ? promotionLevelNotes[level] : undefined;
  return (
    <>
      <label>資料等級
        <select value={level ?? ''} aria-invalid={level === undefined || undefined}
          aria-describedby={level === undefined ? 'promote-pick-again' : note && 'promote-level-note'}
          onChange={event => { const next = choices.find(item => item === event.currentTarget.value); if (next) onChange(next); }}>
          {level === undefined && <option value="" disabled>請重新選擇</option>}
          {choices.map(item => <option key={item} value={item}>{levelNames[item]}</option>)}
        </select>
      </label>
      {level && note && <p id="promote-level-note" className="muted" role="status">選「{levelNames[level]}」：{note}。</p>}
    </>
  );
}

export function PromoteForm({ source, count, gone, peer, tier, busy, error, tierName, onSubmit, onBack, onCancel }: {
  source: PromoteSource; count: number; gone: number; peer: string; tier: Tier | undefined; busy: boolean; error: string; tierName: (tier: Tier) => string;
  onSubmit: (draft: PromoteDraft) => void; onBack: () => void; onCancel: () => void;
}) {
  const [target, setTarget] = useState<PromotionTargetKind>('work_item');
  const [title, setTitle] = useState('');
  const [note, setNote] = useState('');
  const [picked, setPicked] = useState<DataLevel>();
  const titleInput = useRef<HTMLInputElement>(null);
  // Scrolls only as far as the field needs: a browser's own scroll to a focused field may put it in the middle, and
  // then who can read the copy is no longer in sight.
  useEffect(() => {
    titleInput.current?.focus({ preventScroll: true });
    titleInput.current?.scrollIntoView({ block: 'nearest' });
  }, []);
  const blocked = workItemRefusal(source, tier, tierName);
  const refusal = decisionRefusal(source, tier, tierName);
  const refused = target === 'decision' ? refusal : blocked;
  const choices = levelChoices(source, target, tier);
  const byDefault = defaultLevel(source, target);
  const level = formLevel(picked, choices, byDefault);
  // After a pick the menu stays, also when only the default is left: that is what can be picked again. When the whole
  // form is refused there is no menu, only the refusal.
  const menu = choices.length === 0 && picked && !refused ? [byDefault] : choices;
  const ready = level !== undefined && promoteReady({ count, title, busy, refusal: refused });
  return (
    <form className="promote-form" aria-label="升級訊息" aria-busy={busy}
      onSubmit={event => { event.preventDefault(); if (level && ready) onSubmit(promoteDraft({ target, title, note, choices, level })); }}
      onKeyDown={event => { if (event.key === 'Escape' && !busy) { event.stopPropagation(); onCancel(); } }}>
      <h2>升級 {count} 則訊息</h2>
      <Gone gone={gone} />
      {source.kind === 'channel' && (
        <fieldset disabled={busy}>
          <legend>要建立什麼</legend>
          {promotionTargetKind.options.map(option => (
            <label key={option}>
              <input type="radio" name="promote-target" value={option} checked={target === option}
                disabled={(option === 'decision' ? refusal : blocked) !== undefined}
                aria-describedby={(option === 'decision' ? refusal : blocked) ? 'promote-refusal' : undefined}
                onChange={() => { setTarget(option); setPicked(undefined); }} />
              {promotionTargetLabels[option]}
            </label>
          ))}
          {menu.length > 0 && <PromoteLevel choices={menu} level={level} onChange={setPicked} />}
          {refusal && <p id="promote-refusal" className={blocked ? 'error' : 'muted'} role={blocked && 'alert'}>{refusal}</p>}
        </fieldset>
      )}
      {!blocked && level && <section className="promote-readers" aria-label="誰看得到">
        <h3>誰看得到</h3>
        {source.kind === 'dm' && <p><strong>{peer} 同意後才會建立。</strong>{peer} 會看到你選的訊息、標題和補充；{promotionExpiryDays} 天沒回應會自動作廢。</p>}
        <p>{source.kind === 'dm' && '同意後，'}{whoReads(source, target, count, tierName, { level, tier })}</p>
        <p>你填的標題和補充，這些人也看得到。會一起複製每則訊息是誰寫的和時間。附檔不會複製。刪除原本的訊息，不會刪掉已經複製出去的內容。</p>
        <p>之後 Agent 處理這筆{promotionTargetLabels[target]}時，可能會讀到這段內容。</p>
      </section>}
      <label>標題
        <input ref={titleInput} value={title} maxLength={200} required disabled={busy} onChange={event => { setTitle(event.currentTarget.value); }} />
      </label>
      <label>補充（可以不填）
        <textarea value={note} maxLength={2000} rows={2} disabled={busy} onChange={event => { setNote(event.currentTarget.value); }} />
      </label>
      <div className="promote-send">
        {error && <p className="error" role="alert">{error}</p>}
        {!level && !refused && <p id="promote-pick-again" className="error" role="alert">你選的資料等級現在不能選了。請重新選擇資料等級，再送出。</p>}
        <div className="form-actions">
          <button type="submit" className="primary" disabled={!ready} aria-describedby={blocked ? 'promote-refusal' : level ? undefined : 'promote-pick-again'}>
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

