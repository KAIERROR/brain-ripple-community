// Settings, people and access, 「進階」: company-agent changes waiting for a confirmation, what each tier may do, tier
// names and hiding, a way to departments and projects, and handing the primary admin over. Same rules as before; only
// where they are shown moved.
import { useCallback, useEffect, useState } from 'react';

import { ApiFailure } from './api.ts';
import { pressedByHuman } from './human-press.ts';
import { adminOf, tierLabel } from './members-api.ts';
import type { MembersApi, MemberWithTier, TierChange, TierSettings } from './members-api.ts';
import { actionProblem, TierChangePanel, TierSettingsForm, TierTable, useAction, useRereadOnReturn } from './members-views.tsx';
import { Modal } from './modal.tsx';

/** The changes still waiting for a second core member: the number on the 「進階」 tab. */
export const waitingChanges = (changes: readonly TierChange[] | undefined) =>
  (changes ?? []).filter(change => change.status === 'pending_confirmation').length;

/**
 * 「交接主要管理員」: the primary admin picks another core member and confirms in a dialog that starts on 取消. Anyone
 * else only reads who the primary admin is; with no other core member, the way to make one.
 */
export function AdminHandover({ members, me, settings, busy, error, onPeople, onHandOver }: {
  members: readonly MemberWithTier[]; me: string; settings: TierSettings | undefined; busy: boolean; error: string;
  onPeople: () => void;
  /** `human`: K-5, send only after it resolves (handing the admin over is the biggest step here). */
  onHandOver: (member: MemberWithTier, human: Promise<void>) => void;
}) {
  const [picked, setPicked] = useState('');
  const [asking, setAsking] = useState(false);
  const admin = adminOf(members);
  const core = tierLabel(settings, 'core');
  const cores = members.filter(member => member.tier === 'core' && member.id !== me);
  const target = cores.find(member => member.id === picked);
  const after = `交接後你仍是${core}，但不能再升降${core}。`;
  let body;
  if (admin?.id !== me) {
    body = <p className="muted">{admin ? `主要管理員是${admin.name}。只有${admin.name}能交接。` : '目前沒有主要管理員。'}</p>;
  } else if (cores.length === 0) {
    body = <p className="muted">目前沒有其他{core}可以接手。先到<button type="button" className="link" onClick={onPeople}>「人員」</button>
      把要接手的人改成{core}。</p>;
  } else {
    body = <>
      <p className="muted">現在是你（{admin.name}）。{after}</p>
      <div className="row">
        <label>接手的人（只列{core}）
          <select value={picked} disabled={busy} onChange={event => { setPicked(event.currentTarget.value); setAsking(false); }}>
            <option value="">選擇{core}</option>
            {cores.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}
          </select>
        </label>
        <button type="button" className="outline" disabled={busy || !target} onClick={() => { setAsking(true); }}>交給他…</button>
      </div>
    </>;
  }
  return (
    <section aria-labelledby="admin-handover-heading" className="people-card admin-handover">
      <h2 id="admin-handover-heading">交接主要管理員</h2>
      {body}
      {error && <p className="error" role="alert">{error}</p>}
      {asking && target && admin?.id === me && (
        <Modal label={`把主要管理員交給${target.name}？`} onClose={() => { setAsking(false); }}>
          <h2>把主要管理員交給{target.name}？</h2>
          <p>立刻生效，會通知全體{core}。{after}</p>
          <div className="people-dialog-actions">
            <button type="button" className="danger outline" onClick={event => {
              const human = pressedByHuman('approve', event);
              setAsking(false);
              onHandOver(target, human);
            }}>確定交接</button>
            <button type="button" className="outline" data-first onClick={() => { setAsking(false); }}>取消</button>
          </div>
        </Modal>
      )}
    </section>
  );
}

export function PeopleAdvanced({ api, me, settings, changes, changesProblem, onChanges, onSettings, onPeople, onOrgUnits, onAudit, onStale }: {
  api: MembersApi; me: string; settings: TierSettings | undefined;
  /** Read by the page, which also shows their number on the tab. */
  changes: readonly TierChange[] | undefined; changesProblem: string; onChanges: () => void;
  onSettings: (settings: TierSettings) => void; onPeople: () => void; onOrgUnits: () => void; onAudit: () => void;
  onStale: () => void;
}) {
  const [members, setMembers] = useState<MemberWithTier[]>();
  const [problem, setProblem] = useState('');
  const [done, setDone] = useState('');
  const changing = useAction(onStale);
  const handing = useAction(onStale);
  // Like the People tab: coming back, or a read refused (403), reads my permissions again.
  const reload = useCallback(() => api.members().then(items => { setMembers(items); setProblem(''); }, (failed: unknown) => {
    setProblem(actionProblem(failed));
    if (failed instanceof ApiFailure && failed.status === 403) onStale();
  }), [api, onStale]);
  useEffect(() => { void reload(); }, [reload]);
  useRereadOnReturn(useCallback(() => { onStale(); void reload(); }, [onStale, reload]));

  const onAction = (kind: 'confirm' | 'reject' | 'withdraw', change: TierChange, human: Promise<string | undefined>) => {
    void changing.run(async () => {
      const proof = await human;
      if (kind === 'confirm') await api.confirmTierChange(change.id, proof);
      else if (kind === 'reject') await api.rejectTierChange(change.id);
      else await api.withdrawTierChange(change.id);
    }).then(onChanges);
  };
  const changeError = changing.error || changesProblem;

  return (
    <>
      <p role="status" className="people-done">{done}</p>
      {(changeError || waitingChanges(changes) > 0) && (
        <div className="people-card waiting-changes">
          <TierChangePanel changes={changes} me={me} settings={settings} error={changeError} onAction={onAction} />
        </div>
      )}
      <section aria-labelledby="tier-table-heading" className="people-card">
        <h2 id="tier-table-heading">每種身分能做什麼</h2>
        <p className="muted">只能看，不能在這裡改</p>
        <TierTable settings={settings} />
      </section>
      <section aria-labelledby="tier-settings-heading" className="people-card">
        <h2 id="tier-settings-heading">身分名稱與隱藏</h2>
        {problem && <p className="error" role="alert">{problem} <button type="button" className="link"
          onClick={() => { void reload(); }}>再試一次</button></p>}
        {settings && members ? <TierSettingsForm api={api} settings={settings} members={members} onSaved={onSettings} />
          : !problem && <p className="muted">載入中…</p>}
      </section>
      <section aria-labelledby="org-units-heading" className="people-card people-link">
        <div><h2 id="org-units-heading">部門與專案</h2><p className="muted">分部門、開專案</p></div>
        <button type="button" className="outline" aria-label="打開部門與專案" onClick={onOrgUnits}>打開 ›</button>
      </section>
      {settings?.admin_user_id === me && <section aria-labelledby="audit-heading" className="people-card people-link">
        <div><h2 id="audit-heading">稽核紀錄</h2><p className="muted">查誰做了什麼、哪些事被擋下</p></div>
        <button type="button" className="outline" aria-label="打開稽核紀錄" onClick={onAudit}>打開 ›</button>
      </section>}
      {members && <AdminHandover members={members} me={me} settings={settings} busy={handing.busy} error={handing.error}
        onPeople={onPeople} onHandOver={(target, human) => {
          setDone('');
          void handing.run(async () => {
            await human;
            await api.transferAdmin(target.id);
            setDone(`已把主要管理員交給 ${target.name}。`);
          }).then(reload);
        }} />}
    </>
  );
}

