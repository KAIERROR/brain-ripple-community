import { useEffect, useState } from 'react';

import { autoSpeakOn } from './agent-messages.tsx';

/** AgentPauseRecord: agent_id null pauses every Agent in the channel. The record has no name; the screen looks it up. */
export interface AgentPause { id: string; scope: 'channel'; agent_id: string | null; channel_id: string; paused_by: string; paused_at: string }
export interface PauseCandidate { id: string; name: string }
/** The part of the channel record this screen reads; only the owner's copy carries agent_auto_speak_blocked. */
export interface AutoSpeakChannel { id: string; agent_auto_speak?: boolean | undefined; agent_auto_speak_blocked?: boolean | undefined }
/** What a save changes in the channel list. */
export interface AutoSpeakState { agent_auto_speak: boolean; agent_auto_speak_blocked?: boolean }

export interface ChannelAgentSettingsApi {
  setAutoSpeak(channelId: string, enabled: boolean): Promise<AutoSpeakChannel>;
  pauses(channelId: string): Promise<AgentPause[]>;
  /** POST /api/agent-pauses { scope: 'channel', agent_id, channel_id }. */
  pause(channelId: string, agentId: string): Promise<AgentPause>;
  /** DELETE /api/agent-pauses/:id. */
  resume(pauseId: string): Promise<void>;
}

/** The Agents the owner can pause here: those that spoke in this channel (also when the message was removed since) and
 * the company Agents the reader can use. Never a personal or 幕僚 Agent that has not spoken here. */
export function pauseCandidatesOf(
  lines: readonly { agent?: { agent_id: string; agent_name?: string | null | undefined } | undefined }[],
  agentOptions: readonly { id: string; name: string; kind: string }[], agentNames?: ReadonlyMap<string, string>): PauseCandidate[] {
  const found = new Map<string, PauseCandidate>();
  for (const { agent } of lines) {
    if (agent && !found.has(agent.agent_id)) {
      found.set(agent.agent_id, { id: agent.agent_id, name: agent.agent_name ?? agentNames?.get(agent.agent_id) ?? 'Agent' });
    }
  }
  for (const { id, name, kind } of agentOptions) {
    if (kind === 'team' && !found.has(id)) found.set(id, { id, name });
  }
  return [...found.values()];
}

export const autoSpeakLabel = '允許 Agent 自動發言';
/** Shown in place of the switch while it is off: nothing on this screen turns it on. */
export const notOpenText = '這個功能還沒開放。Agent 只在被 @ 時回覆。';
export const stillOnText = '這個功能還沒開放，開著時 Agent 也只在被 @ 時回覆。關掉後不能再打開。';
export const saveFailedText = '設定沒有存好，請再試一次';
export const ownerOnlyText = '只有頻道管理者可以改這些設定。';
export const pausesFailedText = '暫停清單讀不到，請再試一次';
export const allAgentsPausedText = '這個頻道的所有 Agent';

/** The name on a paused row: 「這個頻道的所有 Agent」 for a channel-wide pause, else the candidate's name. */
export function pausedName(item: AgentPause, candidates: readonly PauseCandidate[]) {
  if (item.agent_id === null) return allAgentsPausedText;
  return candidates.find(agent => agent.id === item.agent_id)?.name ?? 'Agent';
}

/** What the panel shows for a channel: always the row in the channel list, so it follows every later change. */
export function channelAgentState(channel: (Partial<AutoSpeakChannel> & { my_role?: string | null | undefined }) | undefined) {
  return { enabled: autoSpeakOn(channel), owner: channel?.my_role === 'owner' };
}

export function afterSave(channel: AutoSpeakChannel): AutoSpeakState {
  const { agent_auto_speak_blocked: blocked } = channel;
  return { agent_auto_speak: channel.agent_auto_speak === true, ...(blocked !== undefined && { agent_auto_speak_blocked: blocked }) };
}

export interface ChannelAgentSettingsProps {
  api: ChannelAgentSettingsApi;
  channelId: string;
  enabled: boolean;
  owner: boolean;
  candidates: readonly PauseCandidate[];
  onSaved: (change: AutoSpeakState) => void;
  onClose: () => void;
}

export function ChannelAgentSettings({ api, channelId, enabled, owner, candidates, onSaved, onClose }: ChannelAgentSettingsProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [pauses, setPauses] = useState<AgentPause[] | 'loading' | 'failed'>('loading');
  const [reloads, setReloads] = useState(0);
  const [choice, setChoice] = useState('');

  useEffect(() => {
    let active = true;
    api.pauses(channelId).then(list => { if (active) setPauses(list); }, () => { if (active) setPauses('failed'); });
    return () => { active = false; };
  }, [api, channelId, reloads]);

  const change = (work: () => Promise<void>) => {
    setBusy(true);
    setError('');
    work().catch(() => { setError(saveFailedText); }).finally(() => { setBusy(false); });
  };
  const list = Array.isArray(pauses) ? pauses : [];
  // A channel-wide pause already covers every Agent here.
  const pausable = list.some(item => item.agent_id === null) ? [] : candidates.filter(agent => !list.some(item => item.agent_id === agent.id));

  return (
    <ChannelAgentSettingsView enabled={enabled} owner={owner} busy={busy} error={error}
      pauses={pauses} candidates={candidates} pausable={pausable} choice={pausable.some(agent => agent.id === choice) ? choice : pausable[0]?.id ?? ''}
      onTurnOff={() => { change(async () => { onSaved(afterSave(await api.setAutoSpeak(channelId, false))); }); }} onChoose={setChoice}
      onPause={agentId => { change(async () => { const added = await api.pause(channelId, agentId); setPauses([...list, added]); }); }}
      onResume={pauseId => { change(async () => { await api.resume(pauseId); setPauses(list.filter(item => item.id !== pauseId)); }); }}
      onRetry={() => { setPauses('loading'); setReloads(count => count + 1); }} onClose={onClose} />
  );
}

export interface ChannelAgentSettingsViewProps {
  enabled: boolean;
  owner: boolean;
  busy: boolean;
  error: string;
  pauses: AgentPause[] | 'loading' | 'failed';
  candidates: readonly PauseCandidate[];
  pausable: readonly PauseCandidate[];
  choice: string;
  onTurnOff: () => void;
  onChoose: (agentId: string) => void;
  onPause: (agentId: string) => void;
  onResume: (pauseId: string) => void;
  onRetry: () => void;
  onClose: () => void;
}

/** The panel under the channel's top; a whole page on a phone (style.css). Only the owner gets buttons. */
export function ChannelAgentSettingsView(props: ChannelAgentSettingsViewProps) {
  const { enabled, owner, busy, error, pauses, pausable, choice } = props;
  return (
    <section className="channel-settings" aria-labelledby="channel-settings-heading">
      <div className="channel-settings-head">
        <h2 id="channel-settings-heading">頻道設定</h2>
        <button type="button" className="link" onClick={props.onClose}>關閉</button>
      </div>
      {!owner && <p className="muted" role="note">{ownerOnlyText}</p>}
      {enabled ? (
        <>
          <label className="switch-row">
            <input type="checkbox" role="switch" checked disabled={!owner || busy} aria-describedby="auto-speak-note" onChange={props.onTurnOff} />
            <span>{autoSpeakLabel}</span>
            <span className="muted">已開</span>
          </label>
          <p id="auto-speak-note" className="muted">{stillOnText}</p>
        </>
      ) : <p className="muted">{autoSpeakLabel}：{notOpenText}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <h3>暫停某個 Agent 在這個頻道</h3>
      {pauses === 'loading' ? <p className="muted" role="status">載入中…</p>
        : pauses === 'failed' ? <p className="error" role="alert">{pausesFailedText}
          <button type="button" onClick={props.onRetry}>重新載入</button></p>
          : (
            <>
              {pauses.length === 0 ? <p className="muted">目前沒有暫停的 Agent。</p> : (
                <ul className="paused-agents">
                  {pauses.map(item => (
                    <li key={item.id}>
                      <span>{pausedName(item, props.candidates)}</span>
                      {owner && <button type="button" disabled={busy} onClick={() => { props.onResume(item.id); }}>恢復</button>}
                    </li>
                  ))}
                </ul>
              )}
              {owner && pausable.length > 0 && (
                <div className="row">
                  <select aria-label="要暫停的 Agent" value={choice} onChange={event => { props.onChoose(event.currentTarget.value); }}>
                    {pausable.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
                  </select>
                  <button type="button" disabled={busy || !choice} onClick={() => { props.onPause(choice); }}>暫停</button>
                </div>
              )}
            </>
          )}
    </section>
  );
}

