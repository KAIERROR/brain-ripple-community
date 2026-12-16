import { useEffect, useState } from 'react';
import type { SubmitEvent } from 'react';
import type { Approval } from '@brain-ripple/contracts/a2a';
import type { Agent } from '@brain-ripple/contracts/agents';
import type { SessionUser } from '@brain-ripple/contracts/auth';
import type { Member } from '@brain-ripple/contracts/chat';
import { promotionTargetLabels } from '@brain-ripple/contracts/promotions';
import { decisionTransitions, workGraph, workItemTransitions } from '@brain-ripple/contracts/work-graph';
import type { Decision, DecisionStatus, WorkItem, WorkStatus } from '@brain-ripple/contracts/work-graph';

import {
  ApiFailure, addDecision, addWork, changeDecision, changeWork, listWorkspace, reloadDecision, reloadWork,
} from './api.ts';
import type { Bridge } from './agents-api.ts';
import { agentLabel, liveBridges } from './agents-views.tsx';
import type { RevisedSend } from './approval-edit.ts';
import { ApprovalCardView, type ApprovalEditing } from './cards/approval-card.tsx';
import { RevisedSendNote } from './cards/approval-edit-view.tsx';
import { taskAlreadyEnded, taskEndedNotice } from './cards/card-rules.ts';
import { DecisionCardView } from './cards/decision-card.tsx';
import { TakeoverCardView } from './cards/takeover-card.tsx';
import { useNow } from './cards/use-now.ts';
import { DispatchInbox } from './dispatch-inbox.tsx';
import type { DispatchApi } from './dispatch-api.ts';
import type { Inbox } from './cards/use-inbox.ts';
import type { PromotionRequests } from './cards/use-promotions.ts';
import { routeHash } from './route.ts';
import type { Route } from './route.ts';
import type { S5aApi } from './s5a-api.ts';
import { StatusSelect } from './status-select.tsx';
import type { AgentsState } from './use-agents.ts';
import { AgentAvatar } from './agent-avatar/agent-avatar.tsx';

const workStatus = workGraph['work-items'].status;
const workNames: Record<WorkStatus, string> = {
  open: '待接', in_progress: '進行中', waiting: '等待中', in_review: '待審', done: '完成', cancelled: '取消',
};
const decisionNames: Record<DecisionStatus, string> = {
  proposed: '提案中', decided: '已決定', superseded: '已被取代', withdrawn: '已撤回',
};
const dateOnly = new Intl.DateTimeFormat('zh-TW', { dateStyle: 'short' });
const updatedTime = new Intl.DateTimeFormat('zh-TW', { dateStyle: 'short', timeStyle: 'short' });
const conflictMessage = '這一筆剛被其他人變更，已重新載入最新狀態。';

function field(form: FormData, name: string) {
  const value = form.get(name);
  return typeof value === 'string' ? value : '';
}

function putFirst<T extends { id: string }>(list: T[], item: T) {
  return [item, ...list.filter(current => current.id !== item.id)];
}
function replace<T extends { id: string }>(list: T[], item: T) {
  return list.map(current => current.id === item.id ? item : current);
}

export function errorMessage(problem: unknown) {
  return problem instanceof ApiFailure ? problem.message : '目前無法讀取或儲存資料，請確認本機服務已啟動後再試。';
}

// ---- 要我處理 -----------------------------------------------------------------------------------

/** How many things wait on me: the sidebar badge and the section heading use the same count. */
export function needsMeCount(
  agents: Pick<AgentsState, 'approvals'>, inbox: Pick<Inbox, 'cards' | 'kept'> & Partial<Pick<Inbox, 'takeovers'>>,
  requests?: Pick<PromotionRequests, 'items'>, now = Date.now(),
) {
  const waiting = inbox.takeovers?.filter(card => card.state === 'waiting' && Date.parse(card.expires_at) > now).length ?? 0;
  return agents.approvals.length + inbox.kept.length + inbox.cards.filter(card => card.status === 'pending').length + waiting
    + (requests?.items.length ?? 0);
}

export function NeedsMe({ agents, inbox, api, me, dispatch, meName, members, requests }: {
  agents: AgentsState; inbox: Inbox; api: S5aApi; me: string;
  dispatch?: DispatchApi | undefined;
  meName?: string;
  members?: ReadonlyMap<string, Member>;
  requests?: PromotionRequests | undefined;
}) {
  const name = (agentId: string) => agentLabel(agents, agentId);
  const count = needsMeCount(agents, inbox, requests, useNow());
  const [ended, setEnded] = useState('');
  const [revised, setRevised] = useState<RevisedSend[]>([]);
  const editFor = (approval: Approval): ApprovalEditing | undefined => api.approvalDraft && api.reviseApproval ? {
    draft: async () => await api.approvalDraft?.(approval.id) ?? null,
    async send(draft, version) {
      const decided = await api.reviseApproval?.(approval.id, { ...version, base_hash: draft.hash });
      if (!decided) return;
      agents.settle(decided);
      setRevised(current => [{
        approval_id: approval.id, agent_id: approval.agent_id, action: approval.action, original: { subject: draft.subject, body: draft.body }, sent: version,
        edited_at: decided.decided_at ?? new Date().toISOString(),
      }, ...current.filter(item => item.approval_id !== approval.id)]);
    },
  } : undefined;
  const cancel = async (taskId: string) => {
    setEnded('');
    try {
      agents.remember(await api.cancelTask(taskId));
    } catch (problem) {
      if (!taskAlreadyEnded(problem)) throw problem;
      setEnded(taskEndedNotice);
      await Promise.all([agents.refresh(), inbox.refresh()]);
    }
  };
  return (
    <section className="needs-me content home-section" aria-labelledby="home-needs-me">
      <header className="section-header">
        <h2 id="home-needs-me">要我處理{count > 0 && <span className="count">（{count}）</span>}</h2>
      </header>
      {ended && <p className="muted" role="status">{ended}</p>}
      {!dispatch && count === 0 && inbox.cards.length === 0 && inbox.takeovers.length === 0 && <p className="muted">目前沒有要你處理的事。</p>}
      <div className="card-list">
        {inbox.takeovers.map(card => (
          <TakeoverCardView key={card.id} card={card}
            onResolve={async result => {
              try { inbox.updateTakeover(await api.resolveTakeover(card.id, result)); }
              catch (problem) { void inbox.refreshTakeovers(); throw problem; }
            }}
            onReopen={async () => {
              try { inbox.updateTakeover(await api.reopenTakeover(card.id)); }
              catch (problem) { void inbox.refreshTakeovers(); throw problem; }
            }} />
        ))}
        {inbox.cards.map(card => (
          <DecisionCardView key={card.id} card={card} agentName={name(card.agent_id)} me={me}
            onAnswer={async optionId => { inbox.answered(await api.answerDecisionCard(card.id, optionId)); }}
            onCancelTask={() => cancel(card.task_id)} />
        ))}
        {agents.approvals.map(approval => (
          <ApprovalCardView key={approval.id} approval={approval} agentName={name(approval.agent_id)} me={me}
            onDecide={async decision => {
              const decided = await api.decideApproval(approval.id, decision);
              agents.settle(decided);
              if (decided.status === 'kept') inbox.keep(decided);
            }}
            onResubmit={() => Promise.resolve()} onCancelTask={() => cancel(approval.task_id)} edit={editFor(approval)} />
        ))}
        {revised.map(sent => (
          <RevisedSendNote key={sent.approval_id} sent={sent} agentName={name(sent.agent_id)}
            onDismiss={() => { setRevised(current => current.filter(item => item.approval_id !== sent.approval_id)); }} />
        ))}
        {inbox.kept.map(approval => (
          <ApprovalCardView key={approval.id} approval={approval} agentName={name(approval.agent_id)} me={me}
            onDecide={() => Promise.resolve()}
            onResubmit={async () => {
              await api.resubmitApproval(approval.id);
              inbox.dropKept(approval.id);
              // The new pending card also arrives as approval.requested; read it now in case the push is late.
              await agents.refresh();
            }}
            onCancelTask={async () => { await cancel(approval.task_id); inbox.dropKept(approval.id); }} />
        ))}
      </div>
      {requests && <PromotionAsks requests={requests} name={id => members?.get(id)?.name ?? '成員'} />}
      {dispatch && <DispatchInbox api={dispatch} me={me} name={party => {
        const previewName = dispatch.partyName?.(party);
        if (previewName) return previewName;
        if (party.id === me) return meName ?? '你';
        return party.kind === 'agent' ? name(party.id) : members?.get(party.id)?.name ?? '成員';
      }} />}
    </section>
  );
}

export function PromotionAsks({ requests, name }: { requests: PromotionRequests; name: (userId: string) => string }) {
  return <>
    {requests.failed && <p className="error" role="alert">讀不到私訊升級的申請。
      <button type="button" onClick={() => { void requests.refresh(); }}>再試一次</button></p>}
    {requests.items.length > 0 && (
      <ul className="row-list promotion-asks" aria-label="私訊升級的申請">
        {requests.items.map(item => (
          <li key={item.id}><span>{name(item.requested_by)} 想把私訊裡的 {item.message_count} 則訊息升級成{promotionTargetLabels[item.target_kind]}</span>
            <a href={routeHash({ view: 'dm', id: item.dm_id })}>看內容再決定</a></li>
        ))}
      </ul>
    )}
  </>;
}

// ---- 我的 Agent 和 Bridge --------------------------------------------------------------------------

const agentStatusWords: Record<Agent['status'], string> = { idle: '閒置', busy: '忙碌', waiting: '等待中', stopped: '已停止' };

/** My own 幕僚 and personal agents (never someone else's or a company agent). */
export function myOwnAgents(agents: readonly Agent[], me: string) {
  return agents.filter(agent => agent.owner_id === me && (agent.kind === 'staff' || agent.kind === 'personal'));
}

export function MyAgentsStatus({ agents, me, onNavigate }: { agents: AgentsState; me: string; onNavigate: (route: Route) => void }) {
  const [bridges, setBridges] = useState<Bridge[]>();
  const { api } = agents;
  useEffect(() => {
    let active = true;
    api.bridges().then(list => { if (active) setBridges(list); }, () => { if (active) setBridges([]); });
    return () => { active = false; };
  }, [api]);
  const mine = myOwnAgents(agents.agents, me);
  return (
    <section className="my-agents content home-section" aria-labelledby="home-my-agents">
      <header className="section-header"><h2 id="home-my-agents">我的 Agent 和 Bridge</h2></header>
      <ul className="status-list" aria-label="我的 Agent">
        {mine.length === 0 && <li className="muted">你還沒有自己的 Agent。</li>}
        {mine.map(agent => {
          const open = agents.openTasks.filter(task => task.agent_id === agent.id).length;
          return (
            <li key={agent.id}>
              <span className={'agent-dot ' + agent.status} aria-hidden="true" />
              <strong>{agent.kind !== 'staff' && <AgentAvatar agent={agent} />}{agent.name}</strong>
              <span className="muted">{agent.kind === 'staff' ? '幕僚' : '個人 Agent'} · {agentStatusWords[agent.status]}
                {open > 0 && ` · ${String(open)} 項工作進行中`}</span>
              <button type="button" className="link" onClick={() => {
                onNavigate(agent.kind === 'staff' ? { view: 'staff' } : { view: 'agent-dm', id: agent.id });
              }}>私訊</button>
            </li>
          );
        })}
      </ul>
      <BridgeStatusList bridges={bridges} onNavigate={onNavigate} />
    </section>
  );
}

export function BridgeStatusList({ bridges, onNavigate }: { bridges: readonly Bridge[] | undefined; onNavigate: (route: Route) => void }) {
  const live = bridges && liveBridges(bridges);
  return (
    <ul className="status-list" aria-label="Brain Bridge">
      {live === undefined && <li className="muted" role="status">正在讀取 Brain Bridge…</li>}
      {live?.length === 0 && (
        <li><span className="muted">還沒有連上的 Brain Bridge，Agent 工作會先等著。</span>
          <button type="button" className="link" onClick={() => { onNavigate({ view: 'settings' }); }}>到設定配對</button></li>
      )}
      {live?.map(bridge => (
        <li key={bridge.id}>
          <span className={'agent-dot ' + (bridge.online ? 'idle online' : 'stopped')} aria-hidden="true" />
          <strong>{bridge.device_name}</strong>
          <span className="muted">{bridge.online ? '在線' : '離線'} · {bridge.accounts.length > 0
            ? `${String(bridge.accounts.length)} 個 AI 帳號` : '沒有可用的 AI 帳號'}</span>
        </li>
      ))}
    </ul>
  );
}


const workLists = {
  mine: { heading: '我負責的工作項', empty: '你目前沒有負責的工作項。', has: (item: WorkItem, me: string) => item.owner_id === me },
  claimable: { heading: '可領取的工作項', empty: '目前沒有待領取的工作。', has: (item: WorkItem) => item.status === 'open' },
};

/** The home page's work items and decisions; with `only`, one of 「工作」's lists of work items. */
export function Home({ user, members, onUnauthorized, only }: {
  user: SessionUser;
  members: ReadonlyMap<string, Member>;
  onUnauthorized: () => void;
  only?: keyof typeof workLists;
}) {
  const [data, setData] = useState<Awaited<ReturnType<typeof listWorkspace>>>();
  const [busy, setBusy] = useState(false);
  const [section, setSection] = useState<'work' | 'decisions'>('work');
  const [showForm, setShowForm] = useState(false);
  const [filter, setFilter] = useState<WorkStatus | ''>('');
  const [error, setError] = useState('');
  const [replacementFor, setReplacementFor] = useState('');

  useEffect(() => {
    let active = true;
    listWorkspace().then(workspace => { if (active) setData(workspace); }, (problem: unknown) => {
      if (!active) return;
      if (problem instanceof ApiFailure && problem.status === 401) onUnauthorized();
      else setError(errorMessage(problem));
    });
    return () => { active = false; };
  }, [onUnauthorized]);

  // reload: on 409 the row is stale, so fetch that one record again and keep the explanation on screen.
  async function perform(action: () => Promise<void>, reload?: () => Promise<void>) {
    setError('');
    setBusy(true);
    try {
      await action();
    } catch (problem) {
      if (problem instanceof ApiFailure && problem.status === 401) { onUnauthorized(); return; }
      if (problem instanceof ApiFailure && problem.status === 409 && reload) {
        try {
          await reload();
          setError(conflictMessage);
          return;
        } catch (again) {
          setError(errorMessage(again));
          return;
        }
      }
      setError(errorMessage(problem));
    } finally {
      setBusy(false);
    }
  }

  function updateWork(item: WorkItem, first = true) {
    setData(current => current ? { ...current, work: first ? putFirst(current.work, item) : replace(current.work, item) } : current);
  }
  function updateDecision(item: Decision, first = true) {
    setData(current => current
      ? { ...current, decisions: first ? putFirst(current.decisions, item) : replace(current.decisions, item) } : current);
  }

  function navigate(next: typeof section) {
    setSection(next);
    setShowForm(false);
    setReplacementFor('');
    setError('');
  }

  if (!data) {
    return <main className="content">{error ? <p className="error" role="alert">{error}</p> : <p role="status">正在載入工作區…</p>}</main>;
  }

  const isWork = section === 'work';
  const list = only && workLists[only];
  const listed = list ? data.work.filter(item => list.has(item, user.id)) : data.work;
  const items = listed.filter(item => !filter || item.status === filter);
  const heading = isWork ? '工作項' : '決策';
  const memberName = (id: string) => id === user.id ? user.name : members.get(id)?.name ?? id;
  const actor = user.id;

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const title = field(form, 'title');
    void perform(async () => {
      if (isWork) {
        const date = field(form, 'due');
        updateWork(await addWork({
          title, description: field(form, 'description'), owner_id: actor,
          due_at: date ? new Date(date + 'T00:00:00').toISOString() : undefined,
        }));
        setFilter('');
      } else {
        updateDecision(await addDecision({
          title, context: field(form, 'context'), decision: field(form, 'decision'), decided_by: actor,
        }));
      }
      setShowForm(false);
    });
  }

  return (
    <main className="content">
      {!list && <nav className="tabs" aria-label="首頁">
        <button aria-current={isWork ? 'page' : undefined} disabled={busy} onClick={() => { navigate('work'); }}>工作項</button>
        <button aria-current={isWork ? undefined : 'page'} disabled={busy} onClick={() => { navigate('decisions'); }}>決策</button>
      </nav>}
      <header className="section-header">
        <h1>{list?.heading ?? heading}</h1>
        {only !== 'claimable' && <button className="primary" aria-expanded={showForm} disabled={busy} onClick={() => {
          setShowForm(!showForm);
          setError('');
        }}>新增{heading}</button>}
      </header>
      {error && <p className="error" role="alert">{error}</p>}
      {showForm && (
        <form className="entry-form" aria-label={`新增${heading}`} onSubmit={submit}>
          <label>標題<input name="title" required maxLength={200} /></label>
          {isWork ? <>
            <label>說明<textarea name="description" maxLength={16000} /></label>
            <div className="form-grid">
              <label>負責人<input value={user.name} readOnly /></label>
              <label>期限<input type="date" name="due" /></label>
            </div>
          </> : <>
            <label>背景<textarea name="context" maxLength={16000} /></label>
            <label>決定內容<textarea name="decision" required maxLength={16000} /></label>
            <p className="muted">決定人：{user.name}</p>
          </>}
          <div className="form-actions">
            <button className="primary" type="submit" disabled={busy}>建立{heading}</button>
            <button type="button" onClick={() => { setShowForm(false); setError(''); }}>取消</button>
          </div>
        </form>
      )}
      {isWork && only !== 'claimable' && (
        <label className="filter">狀態篩選
          <select value={filter} onChange={event => {
            const result = workStatus.safeParse(event.currentTarget.value);
            setFilter(result.success ? result.data : '');
          }}>
            <option value="">全部狀態</option>
            {workStatus.options.map(status => <option key={status} value={status}>{workNames[status]}</option>)}
          </select>
        </label>
      )}
      <div className="table-wrap">
        {isWork ? (
          <table aria-label="工作項列表">
            <thead><tr><th>標題</th><th>負責人</th><th>狀態</th><th>期限</th><th>更新時間</th><th>操作</th></tr></thead>
            <tbody>
              {items.length === 0 && <tr><td colSpan={6} className="empty">
                {list && !filter ? list.empty : '這個狀態目前沒有工作項。'}</td></tr>}
              {items.map(item => <tr key={item.id}>
                <td><strong>{item.title}</strong>{item.description && <small>{item.description}</small>}</td>
                <td>{memberName(item.owner_id)}</td>
                <td><span className={`state ${item.status}`}>{workNames[item.status]}</span></td>
                <td><span className="nowrap">{item.due_at ? dateOnly.format(new Date(item.due_at)) : '—'}</span></td>
                <td>{updatedTime.format(new Date(item.updated_at))}</td>
                <td><StatusSelect key={item.status} id={item.id} label={`變更狀態：${item.title}`} options={workItemTransitions[item.status]}
                  names={workNames} disabled={busy} onChange={status => {
                    void perform(async () => { updateWork(await changeWork(item.id, status)); },
                      async () => { updateWork(await reloadWork(item.id), false); });
                  }} /></td>
              </tr>)}
            </tbody>
          </table>
        ) : (
          <table aria-label="決策列表">
            <thead><tr><th>標題</th><th>決定內容</th><th>決定人</th><th>狀態</th><th>操作</th></tr></thead>
            <tbody>
              {data.decisions.length === 0 && <tr><td colSpan={5} className="empty">目前沒有決策。</td></tr>}
              {data.decisions.map(item => {
              const replacements = data.decisions.filter(other => other.id !== item.id && other.status === 'decided');
              const reload = async () => { updateDecision(await reloadDecision(item.id), false); };
              return <tr key={item.id}>
                <td><strong>{item.title}</strong>{item.context && <small>{item.context}</small>}</td>
                <td>{item.decision}</td>
                <td>{memberName(item.decided_by)}</td>
                <td><span className={`state ${item.status}`}>{decisionNames[item.status]}</span></td>
                <td>{replacementFor === item.id ? (<>
                  <select aria-label={`替代決策：${item.title}`} value="" disabled={busy} onChange={event => {
                    const replacement = event.currentTarget.value;
                    void perform(async () => {
                      updateDecision(await changeDecision(item.id, 'superseded', replacement));
                      setReplacementFor('');
                    }, reload);
                  }}>
                    <option value="" disabled>選擇替代決策</option>
                    {replacements.map(other => <option key={other.id} value={other.id}>{other.title}</option>)}
                  </select>
                  <button onClick={() => { setReplacementFor(''); }}>取消</button>
                </>) : <StatusSelect key={item.status} id={item.id} label={`變更狀態：${item.title}`}
                  options={decisionTransitions[item.status].filter(status => status !== 'superseded' || replacements.length > 0)}
                  names={decisionNames} disabled={busy} onChange={status => {
                    if (status === 'superseded') setReplacementFor(item.id);
                    else void perform(async () => { updateDecision(await changeDecision(item.id, status)); }, reload);
                  }} />}</td>
              </tr>;
            })}</tbody>
          </table>
        )}
      </div>
    </main>
  );
}
