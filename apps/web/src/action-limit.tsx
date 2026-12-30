import { useState } from 'react';
import { actionLevelRank } from '@brain-ripple/contracts/policy';
import type { ActionLevel } from '@brain-ripple/contracts/policy';

import { actionPromise } from './agent-thread/thread-model.ts';

/** A limit the person picked for the next message, or '' for the automatic one. */
export type PickedLimit = ActionLevel | '';

/** True when the choice lets the Agent do more than what is picked now: that needs a yes at that moment. */
export function widensLimit(now: PickedLimit, next: PickedLimit, automatic: ActionLevel) {
  return actionLevelRank[next || automatic] > actionLevelRank[now || automatic];
}

/** The question on the way to a wider limit: what the Agent may do then, in full. */
export function WiderLimitQuestion({ next, automatic, words, onConfirm, onCancel }: {
  next: PickedLimit; automatic: ActionLevel; words: Record<ActionLevel, string>; onConfirm: () => void; onCancel: () => void;
}) {
  const level = next || automatic;
  const name = next ? words[level] : `自動（${words[level]}）`;
  return (
    <div className="confirm wider-limit" role="alertdialog" aria-label="確認放寬動作上限" aria-describedby="wider-limit-text"
      onKeyDown={event => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        onCancel();
      }}>
      <p id="wider-limit-text">要改成「{name}」嗎？{actionPromise(level)}。對外動作會先問你；你先前允許過的工具或 App，可能不再問。</p>
      <div className="form-actions">
        <button type="button" onClick={onConfirm}>確定放寬</button>
        <button type="button" autoFocus onClick={onCancel}>取消</button>
      </div>
    </div>
  );
}

export interface ActionLimitProps {
  label: string; value: PickedLimit; automatic: ActionLevel; automaticText: string; options: readonly ActionLevel[];
  words: Record<ActionLevel, string>; onChange: (next: PickedLimit) => void;
}

/** The select, and the question while a wider limit waits for a yes. The select keeps the old limit until then. */
export function ActionLimitView({ label, value, automatic, automaticText, options, words, onChange, asked, onAsk }: ActionLimitProps & {
  asked: PickedLimit | undefined; onAsk: (next: PickedLimit | undefined) => void;
}) {
  // Sending a message puts the limit back to the automatic one: a question left open then has nothing to widen.
  const asking = asked !== undefined && widensLimit(value, asked, automatic) ? asked : undefined;
  return (
    <>
      <label>{label}
        <select value={value} onChange={event => {
          const next = event.currentTarget.value as PickedLimit;
          if (widensLimit(value, next, automatic)) { onAsk(next); return; }
          onAsk(undefined);
          onChange(next);
        }}>
          <option value="">{automaticText}</option>
          {options.map(level => <option key={level} value={level}>{words[level]}</option>)}
        </select>
      </label>
      {asking !== undefined && (
        <WiderLimitQuestion next={asking} automatic={automatic} words={words}
          onConfirm={() => { onAsk(undefined); onChange(asking); }} onCancel={() => { onAsk(undefined); }} />
      )}
    </>
  );
}

/** The action limit of a composer. A lower limit applies at once; a wider one only after the question. */
export function ActionLimitField(props: ActionLimitProps) {
  const [asked, setAsked] = useState<PickedLimit>();
  return <ActionLimitView {...props} asked={asked} onAsk={setAsked} />;
}

