import { useId } from 'react';
import type { ActionLevel } from '@brain-ripple/contracts/policy';

import { actionPromise } from './agent-thread/thread-model.ts';

/** A limit the person picked for the next message, or '' for the automatic one. */
export type PickedLimit = ActionLevel | '';

/** The action limit of a composer. Every choice applies at once, wider or lower: the line under the select says what the
 *  Agent may do with the limit that applies now. */
export function ActionLimitField({ label, value, applies, automaticText, options, words, onChange }: {
  label: string; value: PickedLimit; automaticText: string; options: readonly ActionLevel[]; words: Record<ActionLevel, string>;
  /** What applies with this choice: the picked limit, or what 自動 comes to. null: it cannot be used now, so no line. */
  applies: ActionLevel | 'ask' | null; onChange: (next: PickedLimit) => void;
}) {
  const note = useId();
  return (
    <>
      <label>{label}
        <select value={value} aria-describedby={applies ? note : undefined} onChange={event => { onChange(event.currentTarget.value as PickedLimit); }}>
          <option value="">{automaticText}</option>
          {options.map(level => <option key={level} value={level}>{words[level]}</option>)}
        </select>
      </label>
      {applies && <p id={note} className="muted" aria-live="polite">這一則{actionPromise(applies)}。</p>}
    </>
  );
}
