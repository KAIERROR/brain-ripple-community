import { useState } from 'react';

import { AgentAvatar } from './agent-avatar.tsx';
import type { AvatarAgent } from './agent-avatar.tsx';
import { agentAvatars, avatarFor, sharedAvatars } from './codes.ts';
import type { AgentAvatar as AvatarCode } from './codes.ts';

const known = (code: string): code is AvatarCode => (agentAvatars as readonly string[]).includes(code);

/**
 * What an edit sends: the pick, only when it differs from the picture shown now. A code this page does not know reads
 * as null (contracts agentRecord) and shows the default, so leaving 形象 alone sends nothing and the server's value
 * stays.
 */
export function avatarChange(agent: AvatarAgent, picked: AvatarCode | null): AvatarCode | undefined {
  return picked !== null && picked !== avatarFor(agent) ? picked : undefined;
}

/** The fields. `agentId`: the Agent being changed (its own blink beat); absent in the create form. */
export function AvatarPicker({ value, onChange, agentId }: {
  value: AvatarCode | null; onChange: (avatar: AvatarCode) => void; agentId?: string | undefined;
}) {
  return (
    <fieldset className="avatar-picker">
      <legend>形象</legend>
      <div className="avatar-preview">
        {value ? <AgentAvatar agent={{ id: agentId ?? 'new', avatar: value }} size="xl" animated />
          : <>
            <span className="avatar-auto" aria-hidden="true">?</span>
            <p>目前：<strong>自動分配</strong><br /><span className="muted">不挑也可以，建立後會固定用其中一個。</span></p>
          </>}
      </div>
      <div className="avatar-grid">
        {sharedAvatars.map(code => (
          <label key={code} className="avatar-option">
            <input type="radio" name="avatar" value={code} checked={value === code} aria-label={'形象 ' + String(Number(code.slice(2)))}
              onChange={() => { onChange(code); }} />
            <AgentAvatar agent={{ id: code, avatar: code }} size="lg" />
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** The Agent page's 「形象」, for whoever may change the Agent: the picture now and 更換形象. */
export function AgentAvatarSettings({ agent, onSave }: {
  agent: AvatarAgent; onSave: (avatar: AvatarCode) => Promise<void>;
}) {
  const shown = avatarFor(agent);
  const [editing, setEditing] = useState(false);
  const [picked, setPicked] = useState<AvatarCode | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const change = avatarChange(agent, picked);
  return (
    <section className="agent-avatar-settings" aria-labelledby="agent-avatar-heading">
      <h2 id="agent-avatar-heading">形象</h2>
      {!editing ? (
        <button type="button" onClick={() => {
          setPicked(known(shown) ? shown : null);
          setError('');
          setEditing(true);
        }}>更換形象</button>
      ) : (
        <form aria-label="形象" onSubmit={event => {
          event.preventDefault();
          if (!change) return;
          setBusy(true);
          setError('');
          onSave(change).then(() => { setEditing(false); },
            (problem: unknown) => { setError(problem instanceof Error ? problem.message : '目前無法儲存，請稍後再試。'); })
            .finally(() => { setBusy(false); });
        }}>
          <AvatarPicker value={picked} onChange={setPicked} agentId={agent.id} />
          {error && <p className="error" role="alert">{error}</p>}
          <div className="form-actions">
            <button className="primary" type="submit" disabled={busy || !change}>儲存</button>
            <button type="button" onClick={() => { setEditing(false); }}>取消</button>
          </div>
        </form>
      )}
    </section>
  );
}
