import { useEffect, useState } from 'react';

import { autoSpeakOn } from './agent-messages.tsx';
import { ApiFailure } from './api.ts';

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
export const guestPresentText = '這個頻道有訪客或外部成員，不能開';
export const saveFailedText = '設定沒有存好，請再試一次';
export const ownerOnlyText = '只有頻道管理者可以改這些設定。';
export const pausesFailedText = '暫停清單讀不到，請再試一次';
export const allAgentsPausedText = '這個頻道的所有 Agent';

/** The name on a paused row: 「這個頻道的所有 Agent」 for a channel-wide pause, else the candidate's name. */
export function pausedName(item: AgentPause, candidates: readonly PauseCandidate[]) {
  if (item.agent_id === null) return allAgentsPausedText;
  return candidates.find(agent => agent.id === item.agent_id)?.name ?? 'Agent';
}
export const confirmText = '開啟後，這個頻道裡的 Agent 可以自己發言、互相提問（每個 Agent 每天最多 15 則）。';

export function isGuestPresent(problem: unknown) {
  return problem instanceof ApiFailure && problem.status === 409 && problem.code === 'guest_present';
}

export function guestBlocked(channel: object | undefined) {
  return !!channel && 'agent_auto_speak_blocked' in channel && channel.agent_auto_speak_blocked === true;
}

/** What the panel shows for a channel: always the row in the channel list, so it follows every later change. */
export function channelAgentState(channel: (Partial<AutoSpeakChannel> & { my_role?: string | null | undefined }) | undefined) {
  return { enabled: autoSpeakOn(channel), owner: channel?.my_role === 'owner', blocked: guestBlocked(channel) };
}

export function afterSave(channel: AutoSpeakChannel): AutoSpeakState {
  const { agent_auto_speak_blocked: blocked } = channel;
  return { agent_auto_speak: channel.agent_auto_speak === true, ...(blocked !== undefined && { agent_auto_speak_blocked: blocked }) };
}

/** A guest came in before the save: the switch goes off and locks, and the panel says why. Anything else: try again. */
export function afterFailedSave(problem: unknown): { change?: AutoSpeakState; error: string } {
  if (isGuestPresent(problem)) return { change: { agent_auto_speak: false, agent_auto_speak_blocked: true }, error: '' };
  return { error: saveFailedText };
}

export interface ChannelAgentSettingsProps {
  api: ChannelAgentSettingsApi;
  channelId: string;
  enabled: boolean;
  owner: boolean;
  blocked: boolean;
  candidates: readonly PauseCandidate[];
  onSaved: (change: AutoSpeakState) => void;
  onClose: () => void;
}

export function ChannelAgentSettings({ api, channelId, enabled, owner, blocked, candidates, onSaved, onClose }: ChannelAgentSettingsProps) {
  const [confirming, setConfirming] = useState(false);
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

  const save = (next: boolean) => {
    setBusy(true);
    setError('');
    api.setAutoSpeak(channelId, next).then(channel => {
      setConfirming(false);
      onSaved(afterSave(channel));
    }, (problem: unknown) => {
      setConfirming(false);
      const { change: guestJoined, error: text } = afterFailedSave(problem);
      if (guestJoined) onSaved(guestJoined);
      setError(text);
    }).finally(() => { setBusy(false); });
  };
  const change = (work: () => Promise<void>) => {
    setBusy(true);
    setError('');
    work().catch(() => { setError(saveFailedText); }).finally(() => { setBusy(false); });
  };
  const list = Array.isArray(pauses) ? pauses : [];
  // A channel-wide pause already covers every Agent here.
  const pausable = list.some(item => item.agent_id === null) ? [] : candidates.filter(agent => !list.some(item => item.agent_id === agent.id));

  return (
    <ChannelAgentSettingsView enabled={enabled} owner={owner} guest={blocked} busy={busy} confirming={confirming && !blocked} error={error}
      pauses={pauses} candidates={candidates} pausable={pausable} choice={pausable.some(agent => agent.id === choice) ? choice : pausable[0]?.id ?? ''}
      onToggle={() => { if (enabled) save(false); else setConfirming(true); }}
      onConfirm={() => { save(true); }} onCancel={() => { setConfirming(false); }} onChoose={setChoice}
      onPause={agentId => { change(async () => { const added = await api.pause(channelId, agentId); setPauses([...list, added]); }); }}
      onResume={pauseId => { change(async () => { await api.resume(pauseId); setPauses(list.filter(item => item.id !== pauseId)); }); }}
      onRetry={() => { setPauses('loading'); setReloads(count => count + 1); }} onClose={onClose} />
  );
}

export interface ChannelAgentSettingsViewProps {
  enabled: boolean;
  owner: boolean;
  guest: boolean;
  busy: boolean;
  confirming: boolean;
  error: string;
  pauses: AgentPause[] | 'loading' | 'failed';
  candidates: readonly PauseCandidate[];
  pausable: readonly PauseCandidate[];
  choice: string;
  onToggle: () => void;
  onConfirm: () => void;
  onCancel: () => void;
  onChoose: (agentId: string) => void;
  onPause: (agentId: string) => void;
  onResume: (pauseId: string) => void;
  onRetry: () => void;
  onClose: () => void;
}

/** The panel under the channel's top; a whole page on a phone (style.css). Only the owner gets buttons. */
export function ChannelAgentSettingsView(props: ChannelAgentSettingsViewProps) {
  const { enabled, owner, guest, busy, confirming, error, pauses, pausable, choice } = props;
  // A channel with a guest can still turn it off (the server turns it off by itself, too).
  const locked = !owner || busy || (guest && !enabled);
  return (
    <section className="channel-settings" aria-labelledby="channel-settings-heading">
      <div className="channel-settings-head">
        <h2 id="channel-settings-heading">頻道設定</h2>
        <button type="button" className="link" onClick={props.onClose}>關閉</button>
      </div>
      {!owner && <p className="muted" role="note">{ownerOnlyText}</p>}
      <label className="switch-row">
        <input type="checkbox" role="switch" checked={enabled} disabled={locked} aria-describedby="auto-speak-note"
          onChange={props.onToggle} />
        <span>{autoSpeakLabel}</span>
        <span className="muted">{enabled ? '已開' : '已關'}</span>
      </label>
      <p id="auto-speak-note" className="muted">
        {guest ? guestPresentText : '預設關。開了以後，Agent 在這個頻道可以自己發言；沒開時只回應真人交辦的工作。'}
      </p>
      {confirming && (
        <div className="confirm-auto-speak" role="alertdialog" aria-label="確認開啟">
          <p>{confirmText}</p>
          <div className="form-actions">
            <button className="primary" type="button" disabled={busy} onClick={props.onConfirm}>開啟</button>
            <button type="button" disabled={busy} onClick={props.onCancel}>取消</button>
          </div>
        </div>
      )}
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
