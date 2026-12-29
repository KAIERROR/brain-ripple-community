import { useEffect } from 'react';

import { AgentText } from '../agent-text.tsx';
import { useSteadyText } from '../steady-text.ts';

/** What the Agent has written so far, until its final message is there. `stopped`: this is all there will be. */
export function LiveReply({ text, stopped, onGrow }: { text: string; stopped: boolean; onGrow: () => void }) {
  const { words, behind } = useSteadyText(text, !stopped);
  useEffect(() => { onGrow(); }, [onGrow, words]);
  // Busy while words are still coming out, so that a screen reader can wait for more than a letter or two.
  return (
    <div className={'stream' + (stopped ? ' partial' : '')} aria-live="polite" aria-busy={behind}>
      {stopped && <small>停止前的內容，可能不完整：</small>}
      <AgentText text={words} />
    </div>
  );
}
