import { useCallback, useEffect, useState } from 'react';

import type { AgentLimitsMe } from '@brain-ripple/contracts/a2a';
import { agentLimitStreakDays } from '@brain-ripple/contracts/a2a';
import { a2aOwnerDailyLimit } from '@brain-ripple/contracts/policy';

import type { AgentDetail } from './agents-api.ts';

export interface AgentA2aApi {
  limits(): Promise<AgentLimitsMe>;
  setAccept(agentId: string, accept: boolean): Promise<AgentDetail>;
  /** Every Agent of mine. */
  pauseAll(): Promise<void>;
  resume(pauseId: string): Promise<void>;
}

export const acceptLabel = '接受別人 Agent 的提問';
export const acceptUnusedText = '這個開關目前還用不到。';
export const pauseAllLabel = '暫停我所有 Agent';
export const limitsFailedText = '用量讀不到，請再試一次';
export const saveFailedText = '設定沒有存好，請再試一次';
export const streakText = `你的 Agent 連續 ${String(agentLimitStreakDays)} 天碰到上限，請檢查設定`;
export const companyStreakText = `公司 Agent 連續 ${String(agentLimitStreakDays)} 天碰到上限，請檢查設定`;

/** Only the owner's own 幕僚 and personal Agents: never someone else's, never a company Agent. */
export function showsA2aSettings(agent: { kind: string; owner_id: string }, me: string) {
  return agent.kind !== 'team' && !!me && agent.owner_id === me;
}

export function usageText(today: number, limit: number) {
  return `今天 ${String(today)}／${String(limit)} 則`;
}

type Load<T> = T | 'loading' | 'failed';

function useLimits(api: AgentA2aApi) {
  const [limits, setLimits] = useState<Load<AgentLimitsMe>>('loading');
  const [reloads, setReloads] = useState(0);
  useEffect(() => {
    let active = true;
    api.limits().then(found => { if (active) setLimits(found); }, () => { if (active) setLimits('failed'); });
    return () => { active = false; };
  }, [api, reloads]);
  /** Reads again and keeps showing the last numbers meanwhile. */
  const reload = useCallback(() => { setReloads(count => count + 1); }, []);
  return [limits, reload] as const;
}

/** `accept`: detail.accept_agent_questions; null or undefined (not a personal Agent, not loaded yet) shows no switch. */
export function AgentA2aSettings({ api, agentId, accept, onSaved }: {
  api: AgentA2aApi; agentId: string; accept: boolean | null | undefined; onSaved: (detail: AgentDetail) => void;
}) {
  const [limits, reload] = useLimits(api);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch {
      setError(saveFailedText);
    } finally {
      setBusy(false);
    }
  }
  return (
    <AgentA2aSettingsView limits={limits} agentId={agentId} accept={accept} busy={busy} error={error} onRetry={reload}
      onAccept={next => { void run(async () => { onSaved(await api.setAccept(agentId, next)); }); }}
      // Read again even after a failure: another window may have paused or resumed meanwhile.
      onPauseAll={() => { void run(() => api.pauseAll()).then(reload); }}
      onResume={pauseId => { void run(() => api.resume(pauseId)).then(reload); }} />
  );
}

export interface AgentA2aSettingsViewProps {
  limits: Load<AgentLimitsMe>; agentId: string; accept: boolean | null | undefined; busy: boolean; error: string;
  onAccept: (accept: boolean) => void; onPauseAll: () => void; onResume: (pauseId: string) => void; onRetry: () => void;
}

export function AgentA2aSettingsView({ limits, agentId, accept, busy, error, onAccept, onPauseAll, onResume, onRetry }: AgentA2aSettingsViewProps) {
  return (
    <section className="agent-a2a" aria-labelledby="agent-a2a-heading">
      <h2 id="agent-a2a-heading">和別人的 Agent 往來</h2>
      {typeof accept === 'boolean' && (
        <>
          <label className="switch-row">
            <input type="checkbox" role="switch" checked={accept} disabled={busy} aria-describedby="accept-note"
              onChange={() => { onAccept(!accept); }} />
            <span>{acceptLabel}</span>
            <span className="muted">{accept ? '接受' : '不接受'}</span>
          </label>
          <p id="accept-note" className="muted">{acceptUnusedText}</p>
        </>
      )}
      {limits === 'loading' ? <p className="muted" role="status">載入中…</p>
        : limits === 'failed' ? <p className="error" role="alert">{limitsFailedText}
          <button type="button" onClick={onRetry}>重新載入</button></p>
          : <LimitsBody limits={limits} agentId={agentId} busy={busy} onPauseAll={onPauseAll} onResume={onResume} />}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

function LimitsBody({ limits, agentId, busy, onPauseAll, onResume }:
Pick<AgentA2aSettingsViewProps, 'agentId' | 'busy' | 'onPauseAll' | 'onResume'> & { limits: AgentLimitsMe }) {
  const usage = limits.agents.find(item => item.agent_id === agentId);
  // Absent on a server without my_pauses: then neither a state nor a button, never a guess that nothing is paused.
  const pauses = limits.my_pauses;
  const all = pauses?.find(pause => pause.agent_id === null);
  const thisOne = pauses?.find(pause => pause.agent_id === agentId);
  return (
    <>
      <dl className="facts a2a-usage">
        {usage && <div><dt>這個 Agent</dt><dd>{usage.today === 0
          ? `今天還沒有回別人的 Agent（上限 ${String(usage.limit)} 則）`
          : usageText(usage.today, usage.limit) + (usage.today >= usage.limit ? '，已到上限' : '')}</dd></div>}
        <div><dt>我所有 Agent 合計</dt><dd>{usageText(limits.mine.today, a2aOwnerDailyLimit)
          + (limits.mine.today >= a2aOwnerDailyLimit ? '，已到上限' : '')}</dd></div>
      </dl>
      {thisOne && (
        <p className="a2a-paused" role="status">已單獨暫停這個 Agent，它不會在頻道裡自己發言或回別人的 Agent。
          <button type="button" disabled={busy} onClick={() => { onResume(thisOne.id); }}>恢復這個 Agent</button></p>
      )}
      {all ? (
        <p className="a2a-paused" role="status">已暫停你所有 Agent，它們不會在頻道裡自己發言或回別人的 Agent。
          <button type="button" disabled={busy} onClick={() => { onResume(all.id); }}>全部恢復</button></p>
      ) : pauses && <button type="button" disabled={busy} onClick={onPauseAll}>{pauseAllLabel}</button>}
    </>
  );
}

// ---- Home --------------------------------------------------------------------

/** The home reminder (the API answers my own days only, and the company's to core only). A failed read shows nothing. */
export function AgentLimitNotices({ api }: { api: AgentA2aApi }) {
  const [limits] = useLimits(api);
  return <AgentLimitNoticesView limits={typeof limits === 'object' ? limits : undefined} />;
}

export function AgentLimitNoticesView({ limits }: { limits: AgentLimitsMe | undefined }) {
  const lines = [...(limits?.reminder ? [streakText] : []), ...(limits?.company?.reminder ? [companyStreakText] : [])];
  if (lines.length === 0) return null;
  return (
    <section className="agent-limit-notices content home-section" aria-label="Agent 提醒">
      {lines.map(line => <p key={line} className="limit-streak" role="note">{line}</p>)}
    </section>
  );
}

