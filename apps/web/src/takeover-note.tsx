import { createContext, useContext } from 'react';

import type { AgentTask } from './agents-api.ts';
import { takenOverBy, takenOverFrom } from './takeover.ts';

export interface WorkspaceNames {
  /** Undefined for someone this workspace no longer lists (or a masked id). */
  member(userId: string): string | undefined;
  channel(channelId: string): string | undefined;
  /** The company's own name; undefined until the server has told it. */
  company?: string | undefined;
}
export const WorkspaceNamesContext = createContext<WorkspaceNames>({ member: () => undefined, channel: () => undefined });

export function TakeoverNote({ task }: { task: AgentTask }) {
  const names = useContext(WorkspaceNamesContext);
  const name = (userId: string) => names.member(userId) ?? '同事';
  const entry = task.handoff.entry;
  const from = task.taken_over_from_user_id;
  const by = task.taken_over_by;
  return (
    <>
      {from && <p className="takeover-note" role="note">{takenOverFrom(name(from))}</p>}
      {by && (
        <p className="takeover-note" role="note">
          {takenOverBy(name(by), entry?.kind === 'channel' ? names.channel(entry.channel_id) : undefined)}
        </p>
      )}
    </>
  );
}
