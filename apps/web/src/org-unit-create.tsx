import { useState } from 'react';
import { orgUnitKindLabels } from '@brain-ripple/contracts/org-units';

import { ApiFailure } from './api.ts';
import type { OrgUnitCreateInput, OrgUnitDetail, OrgUnitKind, OrgUnitsApi } from './org-units-api.ts';
import type { Person } from './org-units.tsx';
import type { Route } from './route.ts';
import { tierName } from './tier-names.ts';

export interface OrgUnitCreateProps {
  api: OrgUnitsApi;
  kind: OrgUnitKind;
  me: string;
  core: boolean;
  /** Inner tier and up (permissions.create_channel). */
  canCreateProject: boolean;
  people: readonly Person[];
  companyAgents: readonly Person[];
  onNavigate: (route: Route) => void;
  onCreated?: (unit: OrgUnitDetail) => void;
}

/** Who may open this form at all; the server checks again. */
export const mayCreate = (kind: OrgUnitKind, core: boolean, canCreateProject: boolean) =>
  kind === 'department' ? core : core || canCreateProject;

export function OrgUnitCreate({ api, kind, me, core, canCreateProject, people, companyAgents, onNavigate, onCreated }: OrgUnitCreateProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const label = orgUnitKindLabels[kind];
  if (!mayCreate(kind, core, canCreateProject)) {
    return (
      <section className="content">
        <header className="section-header"><h1>建立{label}</h1></header>
        <p className="muted">{kind === 'department' ? `只有${tierName('core')}可以建立部門。` : '你沒有建立專案的權限。'}</p>
      </section>
    );
  }
  const others = people.filter(person => person.id !== me);
  return (
    <section className="content">
      <header className="section-header"><h1>建立{label}</h1></header>
      <p className="muted">
        {kind === 'project' ? '建立後會自動有一個同名的私人頻道和專案知識空間的位置；你是這個專案的督導。'
          : '建立後會自動有一個同名的私人頻道。部門沒有知識空間。'}
      </p>
      {error && <p className="error" role="alert">{error}</p>}
      <form className="entry-form" aria-label={'建立' + label} onSubmit={event => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const text = (name: string) => { const value = form.get(name); return typeof value === 'string' ? value : ''; };
        const lead = text('lead');
        const input: OrgUnitCreateInput = {
          kind, name: text('name'), description: text('description'),
          ...(kind === 'project' && text('due_on') && { due_on: text('due_on') }),
          ...(core && lead && lead !== me && { lead_user_id: lead }),
          member_ids: form.getAll('member_ids').filter((value): value is string => typeof value === 'string'),
          ...(core && { agent_ids: form.getAll('agent_ids').filter((value): value is string => typeof value === 'string') }),
        };
        setBusy(true);
        setError('');
        api.create(input).then(unit => {
          onCreated?.(unit);
          onNavigate({ view: 'org-unit', id: unit.id });
        }, (problem: unknown) => {
          setError(problem instanceof ApiFailure ? problem.message : '建立失敗，請稍後再試。');
        }).finally(() => { setBusy(false); });
      }}>
        <label>名稱<input name="name" required maxLength={60} /></label>
        <label>說明<textarea name="description" maxLength={2000} /></label>
        {kind === 'project' && <label>截止日（可不填）<input name="due_on" type="date" /></label>}
        {/* Choosing someone else as lead: core only (spec §4). Otherwise the creator leads. */}
        {core && <label>負責人<select name="lead" defaultValue={me}>
          <option value={me}>我自己</option>
          {others.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}
        </select></label>}
        {others.length > 0 && <fieldset className="choices">
          <legend>成員</legend>
          {others.map(person => <label key={person.id}><input type="checkbox" name="member_ids" value={person.id} />{person.name}</label>)}
        </fieldset>}
        {core && companyAgents.length > 0 && <fieldset className="choices">
          <legend>公司 Agent（只有{tierName('core')}能加）</legend>
          {companyAgents.map(agent => <label key={agent.id}><input type="checkbox" name="agent_ids" value={agent.id} />{agent.name}</label>)}
        </fieldset>}
        <div className="form-actions">
          <button className="primary" type="submit" disabled={busy}>建立{label}</button>
          <button type="button" onClick={() => { onNavigate({ view: 'org-units' }); }}>取消</button>
        </div>
      </form>
    </section>
  );
}
