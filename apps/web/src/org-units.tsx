import { useCallback, useEffect, useState } from 'react';
import { orgUnitKindLabels, orgUnitRoleLabels } from '@brain-ripple/contracts/org-units';

import { ApiFailure } from './api.ts';
import type { OrgUnitDetail, OrgUnitListItem, OrgUnitMember, OrgUnitsApi, OrgUnitView } from './org-units-api.ts';
import { isNameOnly, sortUnits, unitNotFound, unitRights } from './org-units-api.ts';
import type { Route } from './route.ts';
import { tierName } from './tier-names.ts';

export interface Person { id: string; name: string }

const problemText = (problem: unknown) => problem instanceof ApiFailure ? problem.message : '載入失敗，請稍後再試。';

// ---- the list, shared by the sidebar and the list page ---------------------------------------------------------

export interface UnitsState {
  status: 'loading' | 'ready' | 'error';
  /** Kept after a failed reload (spec §4: an error does not clear what was loaded). */
  items: readonly OrgUnitListItem[];
  retry: () => void;
}

export function useOrgUnits(api: OrgUnitsApi): UnitsState {
  const [state, setState] = useState<{ status: UnitsState['status']; items: readonly OrgUnitListItem[] }>({ status: 'loading', items: [] });
  const [reloads, setReloads] = useState(0);
  useEffect(() => {
    let active = true;
    api.list().then(
      items => { if (active) setState({ status: 'ready', items }); },
      () => { if (active) setState(current => ({ status: 'error', items: current.items })); },
    );
    return () => { active = false; };
  }, [api, reloads]);
  const retry = useCallback(() => {
    setState(current => ({ status: current.items.length > 0 ? current.status : 'loading', items: current.items }));
    setReloads(count => count + 1);
  }, []);
  return { ...state, retry };
}

// ---- the list page -------------------------------------------------------------------------------------------

export function OrgUnitList({ units, canCreateDepartment, canCreateProject, onNavigate }: {
  units: UnitsState;
  canCreateDepartment: boolean;
  canCreateProject: boolean;
  onNavigate: (route: Route) => void;
}) {
  const group = (kind: 'project' | 'department') => sortUnits(units.items.filter(unit => unit.kind === kind));
  const row = (unit: OrgUnitListItem) => (
    <li key={unit.id} className={'unit-row' + (unit.archived ? ' archived' : '')}>
      <button type="button" className="link" onClick={() => { onNavigate({ view: 'org-unit', id: unit.id }); }}>{unit.name}</button>
      {unit.archived && <span className="archived-badge">已封存</span>}
      {isNameOnly(unit)
        ? <small className="muted">只看得到名稱</small>
        : <small className="muted">{String(unit.member_count)} 位成員{unit.my_role ? '・我是' + orgUnitRoleLabels[unit.my_role] : ''}
          {!unit.has_lead && '・目前沒有負責人'}</small>}
    </li>
  );
  const section = (kind: 'project' | 'department', heading: string, create: boolean) => {
    const items = group(kind);
    return (
      <section aria-labelledby={`units-${kind}`}>
        <h2 id={`units-${kind}`}>{heading}</h2>
        {units.status === 'loading' && items.length === 0
          ? <p className="skeleton-row" aria-hidden="true" />
          : items.length > 0 ? <ul className="unit-list">{items.map(row)}</ul> : <p className="muted">目前沒有{orgUnitKindLabels[kind]}。</p>}
        {create && <button type="button" onClick={() => { onNavigate({ view: 'new-org-unit', kind }); }}>＋建立{orgUnitKindLabels[kind]}</button>}
      </section>
    );
  };
  return (
    <section className="content org-units-page" aria-busy={units.status === 'loading'}>
      <header className="section-header"><h1>部門與專案</h1></header>
      {units.status === 'loading' && <p className="muted" role="status">載入中…</p>}
      {units.status === 'error' && <p className="error" role="alert">載入失敗，<button type="button" className="link" onClick={units.retry}>重試</button></p>}
      {section('project', '專案', canCreateProject)}
      {section('department', '部門', canCreateDepartment)}
    </section>
  );
}

// ---- one unit's page -------------------------------------------------------------------------------------------

export interface UnitPageProps {
  api: OrgUnitsApi;
  id: string;
  me: string;
  /** Core tier (agents.tier): adds agents and guests, assigns leads, archives. */
  core: boolean;
  /** Everyone in the workspace (people who can be added). */
  people: readonly Person[];
  /** Company agents I can see (core adds them). */
  companyAgents: readonly Person[];
  onNavigate: (route: Route) => void;
  /** A unit changed (name, archive, members): the sidebar and the channel list reload. */
  onChanged?: () => void;
}

export function OrgUnitPage({ api, id, me, core, people, companyAgents, onNavigate, onChanged }: UnitPageProps) {
  const [unit, setUnit] = useState<OrgUnitView>();
  const [loadProblem, setLoadProblem] = useState<{ missing: boolean; text: string }>();
  const [reloads, setReloads] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    api.get(id).then(
      found => { if (active) { setUnit(found); setLoadProblem(undefined); } },
      (problem: unknown) => {
        if (!active) return;
        const missing = problem instanceof ApiFailure && problem.status === 404;
        // A unit that went away (or out of my reach) is not shown any more, even if it was on screen.
        if (missing) setUnit(undefined);
        setLoadProblem({ missing, text: missing ? unitNotFound : problemText(problem) });
      },
    );
    return () => { active = false; };
  }, [api, id, reloads]);
  const run = (work: () => Promise<OrgUnitDetail | undefined>) => {
    setBusy(true);
    setError('');
    work().then(next => { if (next) setUnit(next); else setReloads(count => count + 1); onChanged?.(); }, (problem: unknown) => {
      setError(problemText(problem));
      if (problem instanceof ApiFailure && (problem.status === 404 || problem.status === 403)) setReloads(count => count + 1);
    }).finally(() => { setBusy(false); });
  };
  if (loadProblem?.missing) return <UnitMissing onNavigate={onNavigate} />;
  if (!unit) {
    return <section className="content org-unit-page">
      {loadProblem ? <p className="error" role="alert">{loadProblem.text}
        <button type="button" className="link" onClick={() => { setReloads(count => count + 1); }}>重試</button></p>
        : <p className="muted" role="status">載入中…</p>}
    </section>;
  }
  return <UnitView unit={unit} me={me} core={core} people={people} companyAgents={companyAgents} busy={busy} error={error}
    onNavigate={onNavigate}
    onSave={patch => { run(() => api.update(unit.id, patch)); }}
    onAdd={input => { run(() => api.addMember(unit.id, input)); }}
    onRemove={member => { run(async () => { await api.removeMember(unit.id, member.member_kind, member.member_id); return undefined; }); }} />;
}

export function UnitMissing({ onNavigate }: { onNavigate: (route: Route) => void }) {
  return (
    <section className="content org-unit-page">
      <h1>{unitNotFound}</h1>
      <p className="muted">可能已被刪除，或你不在裡面。</p>
      <button type="button" onClick={() => { onNavigate({ view: 'org-units' }); }}>回到部門與專案</button>
    </section>
  );
}

export interface UnitViewProps {
  unit: OrgUnitView;
  me: string;
  core: boolean;
  people: readonly Person[];
  companyAgents: readonly Person[];
  busy?: boolean;
  error?: string;
  onNavigate: (route: Route) => void;
  onSave: (patch: { name?: string; description?: string; due_on?: string | null; archived?: boolean }) => void;
  onAdd: (input: { member_kind: 'user' | 'agent'; member_id: string; role: 'lead' | 'member' }) => void;
  onRemove: (member: OrgUnitMember) => void;
}

/** The page itself, without loading (unit tests render it as static markup). */
export function UnitView({ unit, me, core, people, companyAgents, busy = false, error = '', onNavigate, onSave, onAdd, onRemove }: UnitViewProps) {
  const [editing, setEditing] = useState(false);
  const back = <button type="button" className="link back" onClick={() => { onNavigate({ view: 'org-units' }); }}>← 部門與專案</button>;
  if (isNameOnly(unit)) {
    return (
      <section className="content org-unit-page">
        {back}
        <header className="section-header"><h1>{unit.name}</h1><span className="kind-badge">部門</span>
          {unit.archived && <span className="archived-badge">已封存</span>}</header>
        <p className="muted">你不在這個部門，只看得到名稱。</p>
      </section>
    );
  }
  const rights = unitRights(unit, me, core);
  const kind = orgUnitKindLabels[unit.kind];
  const leads = unit.members.filter(member => member.role === 'lead');
  const canRemove = (member: OrgUnitMember) => !unit.archived && (member.member_kind === 'agent' ? core
    : member.role === 'lead' ? rights.assignLead : rights.addPeople);
  return (
    <section className={'content org-unit-page' + (unit.archived ? ' archived' : '')} aria-label={kind + '：' + unit.name}>
      {back}
      <header className="section-header">
        <h1>{unit.name}</h1><span className="kind-badge">{kind}</span>
        {unit.archived && <span className="archived-badge">已封存</span>}
      </header>
      {error && <p className="error" role="alert">{error}</p>}
      {unit.description && <p className="unit-description">{unit.description}</p>}
      <dl className="unit-facts">
        {unit.kind === 'project' && <><dt>截止日</dt><dd>{unit.due_on ?? '未設定'}</dd></>}
        <dt>負責人</dt><dd>{leads.length > 0 ? leads.map(lead => lead.name).join('、') : '目前沒有負責人'}</dd>
        <dt>成員</dt><dd>{String(unit.member_count)} 位</dd>
      </dl>
      <div className="unit-links">
        {unit.channel_id && <button type="button" className="primary"
          onClick={() => { if (unit.channel_id) onNavigate({ view: 'channel', id: unit.channel_id }); }}>進入頻道</button>}
        {/* Only projects have a knowledge space; core makes it in the knowledge settings. */}
        {unit.kind === 'project' && (unit.space_id
          ? <button type="button" onClick={() => { onNavigate({ view: 'kb' }); }}>專案知識空間</button>
          : <span className="muted">專案知識空間還沒建立（由{tierName('core')}在知識庫設定建立）。</span>)}
      </div>
      {rights.edit && (editing
        ? <UnitEditForm unit={unit} busy={busy} onCancel={() => { setEditing(false); }}
          onSave={patch => { onSave(patch); setEditing(false); }} />
        : <button type="button" onClick={() => { setEditing(true); }}>編輯名稱與說明</button>)}
      <section aria-labelledby="unit-members">
        <h2 id="unit-members">成員</h2>
        <ul className="unit-members">
          {unit.members.map(member => (
            <li key={member.member_kind + ':' + member.member_id}>
              <span>{member.name}{member.member_kind === 'agent' && '（Agent）'}</span>
              <small className="muted">{orgUnitRoleLabels[member.role]}</small>
              {canRemove(member) && <button type="button" className="link" disabled={busy}
                aria-label={`把 ${member.name} 移出${kind}`} onClick={() => { onRemove(member); }}>移出</button>}
            </li>
          ))}
        </ul>
        {rights.addPeople && <AddMemberForm unit={unit} rights={rights} people={people} companyAgents={companyAgents} busy={busy} onAdd={onAdd} />}
      </section>
      {/* A lead's page has no archive button (spec §4): core or a project's 督導 only. */}
      {rights.archive && (
        <div className="form-actions danger-zone">
          <button type="button" disabled={busy} onClick={() => { onSave({ archived: !unit.archived }); }}>
            {unit.archived ? '解除封存' : unit.kind === 'project' ? '結案並封存' : '封存部門'}
          </button>
        </div>
      )}
    </section>
  );
}

function UnitEditForm({ unit, busy, onSave, onCancel }: {
  unit: OrgUnitDetail; busy: boolean; onCancel: () => void;
  onSave: (patch: { name?: string; description?: string; due_on?: string | null }) => void;
}) {
  return (
    <form className="entry-form" aria-label="編輯" onSubmit={event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const text = (name: string) => { const value = form.get(name); return typeof value === 'string' ? value : ''; };
      const due = text('due_on');
      onSave({ name: text('name'), description: text('description'), ...(unit.kind === 'project' && { due_on: due || null }) });
    }}>
      <label>名稱<input name="name" required maxLength={60} defaultValue={unit.name} /></label>
      <label>說明<textarea name="description" maxLength={2000} defaultValue={unit.description} /></label>
      {unit.kind === 'project' && <label>截止日<input name="due_on" type="date" defaultValue={unit.due_on ?? ''} /></label>}
      <div className="form-actions">
        <button className="primary" type="submit" disabled={busy}>儲存</button>
        <button type="button" onClick={onCancel}>取消</button>
      </div>
    </form>
  );
}

function AddMemberForm({ unit, rights, people, companyAgents, busy, onAdd }: {
  unit: OrgUnitDetail;
  rights: ReturnType<typeof unitRights>;
  people: readonly Person[];
  companyAgents: readonly Person[];
  busy: boolean;
  onAdd: UnitViewProps['onAdd'];
}) {
  const inUnit = new Set(unit.members.map(member => member.member_kind + ':' + member.member_id));
  const choices = [
    ...people.filter(person => !inUnit.has('user:' + person.id)).map(person => ({ value: 'user:' + person.id, label: person.name })),
    // Company agents: core only (spec §4: adding agents is core only).
    ...(rights.addAgents ? companyAgents.filter(agent => !inUnit.has('agent:' + agent.id))
      .map(agent => ({ value: 'agent:' + agent.id, label: agent.name + '（Agent）' })) : []),
  ];
  if (choices.length === 0) return <p className="muted">所有人都已經在這裡了。</p>;
  return (
    <form className="entry-form add-member" aria-label="加入成員" onSubmit={event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const picked = form.get('member');
      if (typeof picked !== 'string') return;
      const [kind, ...rest] = picked.split(':');
      const memberKind = kind === 'agent' ? 'agent' : 'user';
      onAdd({ member_kind: memberKind, member_id: rest.join(':'),
        role: memberKind === 'user' && rights.assignLead && form.get('role') === 'lead' ? 'lead' : 'member' });
    }}>
      <label>加入成員<select name="member" required>{choices.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}</select></label>
      {/* Assigning a lead: core or a project's 督導 (spec §4: the lead button is core only). */}
      {rights.assignLead && <label>角色<select name="role" defaultValue="member">
        <option value="member">成員</option><option value="lead">負責人（只能指定人）</option>
      </select></label>}
      <div className="form-actions"><button type="submit" disabled={busy}>加入</button></div>
    </form>
  );
}

// ---- inside a unit's channel ---------------------------------------------------------------------------------

/** Beside a unit channel's title: the way back to its page. */
export function UnitChannelLinks({ unit, onNavigate }: { unit: { id: string; kind: 'department' | 'project' }; onNavigate: (route: Route) => void }) {
  return <button type="button" className="link unit-page-link" onClick={() => { onNavigate({ view: 'org-unit', id: unit.id }); }}>
    {orgUnitKindLabels[unit.kind]}頁
  </button>;
}
