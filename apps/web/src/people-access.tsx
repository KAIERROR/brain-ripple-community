// Settings, people and access: everyone in the workspace in three groups, with a search and two filters. A tier is
// changed, or a member removed, in a dialog that first says what it does. Only for people who manage tiers. The
// 「進階」 tab is in people-advanced.tsx.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { Channel } from '@brain-ripple/contracts/chat';
import { tierAtLeast, tierCapabilities } from '@brain-ripple/contracts/members';
import type { MyPermissions } from '@brain-ripple/contracts/members';

import { ApiFailure } from './api.ts';
import { pressedByHuman } from './human-press.ts';
import { levelNames } from './kb-api.ts';
import { adminOf, mayChangeMember, tierChoices, tierLabel, visibleTiers } from './members-api.ts';
import type { Invitation, LateChanges, MemberDetail, MembersApi, MemberWithTier, Tier, TierChange, TierSettings } from './members-api.ts';
import { actionProblem, InvitationRows, leavingText, removalText, useRereadOnReturn } from './members-views.tsx';
import { Modal } from './modal.tsx';
import { PeopleAdvanced, waitingChanges } from './people-advanced.tsx';

/** A longer group starts with this many people; 「全部顯示」 shows the rest. */
export const firstPeople = 20;

export interface PeopleFilter { query: string; tier: Tier | undefined; department: string | undefined }
const everyone: PeopleFilter = { query: '', tier: undefined, department: undefined };

/** The departments that have someone in them, by name. */
export function departmentsOf(members: readonly MemberDetail[]) {
  return [...new Map(members.flatMap(member => member.departments).map(unit => [unit.id, unit])).values()]
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-TW'));
}

/** The three groups, filtered: the admin first, then the other core members, each in the server's order. An invitation has no department yet. */
export function peopleGroups(members: readonly MemberDetail[], invitations: readonly Invitation[], { query, tier, department }: PeopleFilter) {
  const wanted = query.trim().toLocaleLowerCase();
  const shown = (texts: readonly string[], has: Tier, departments: readonly { id: string }[]) =>
    texts.some(text => text.toLocaleLowerCase().includes(wanted)) && (tier === undefined || has === tier)
    && (department === undefined || departments.some(unit => unit.id === department));
  const rank = (member: MemberDetail) => member.is_admin ? 0 : member.tier === 'core' ? 1 : 2;
  const people = members.filter(member => shown([member.name, member.email], member.tier, member.departments));
  return {
    company: people.filter(member => member.tier !== 'guest').sort((a, b) => rank(a) - rank(b)),
    outside: people.filter(member => member.tier === 'guest'),
    waiting: invitations.filter(item => shown([item.email], item.tier, [])),
  };
}

const topLevel = (tier: Tier) => levelNames[tierCapabilities[tier].max_data_level];
/** The first character as a person reads it, for the avatar. */
export const firstCharacter = (text: string) => new Intl.Segmenter().segment(text)[Symbol.iterator]().next().value?.segment ?? '';

/**
 * The small line under a name: departments, a guest's channels, the email a search may have found them by, and since when.
 * The server leaves out channels the reader may not see, so an empty list never says that there are none.
 */
export function memberLine(member: MemberDetail, searching: boolean) {
  const channels = member.tier === 'guest' ? member.channels : undefined;
  return [
    member.departments.map(unit => unit.name).join('、'),
    channels && (channels.length > 0 ? '可以進：' + channels.map(channel => '# ' + channel.name).join('、') : '沒有加入你看得到的頻道'),
    searching && member.email,
    new Date(member.joined_at).toLocaleDateString('zh-TW') + ' 加入',
  ].filter(Boolean).join(' · ');
}

/** What a person in this tier can see and do, in one line. */
export function tierMeans(tier: Tier, settings: TierSettings | undefined) {
  if (tier === 'core') return `可以改別人的身分；資料最高看到「${topLevel(tier)}」`;
  if (tier === 'inner') {
    const invites = tierCapabilities.inner.may_invite.map(item => tierLabel(settings, item)).join('和');
    return `可以邀請${invites}；資料最高看到「${topLevel(tier)}」`;
  }
  if (tier === 'outer') return `一般公司成員；資料最高看到「${topLevel(tier)}」`;
  return `客戶、外包、顧問；只看得到被加入的頻道和「${topLevel(tier)}」資料`;
}

/** What the change does, said before it is made. */
export function tierEffect(member: Pick<MemberWithTier, 'name' | 'tier'>, to: Tier, settings: TierSettings | undefined) {
  const from = member.tier;
  const core = tierLabel(settings, 'core');
  const told = from === 'core' || to === 'core' ? `立即生效，會通知當事人和全體${core}。` : '';
  if (from !== undefined && tierAtLeast(from, to)) {
    return `改成${tierLabel(settings, to)}後，${member.name} 會退出等級較高的頻道（主要管理員特別加入的除外），最高只看得到「${topLevel(to)}」資料。`
      + `之後改回${tierLabel(settings, from)}，也要重新加入頻道。${told}`;
  }
  return `改成${tierLabel(settings, to)}後，${member.name} 最高看得到「${topLevel(to)}」資料，不會自動加入頻道。${told}`;
}

/** The tier of one member: pick, read what it does, confirm. Nothing is sent before that. */
export function TierDialog({ member, isAdmin, adminName, settings, busy, error, onSave, onRemove, onClose }: {
  member: MemberDetail; isAdmin: boolean; adminName: string | undefined; settings: TierSettings | undefined;
  busy: boolean; error: string;
  /** `human`: send only after it resolves. */
  onSave: (to: Tier, human: Promise<void>) => void; onRemove: (human: Promise<void>) => void; onClose: () => void;
}) {
  const [picked, setPicked] = useState(member.tier);
  const [removing, setRemoving] = useState(false);
  const choices = tierChoices(member, isAdmin, settings);
  const core = tierLabel(settings, 'core');
  const problem = error && <p className="error" role="alert">{error}</p>;
  if (removing) {
    return (
      <Modal key="remove" label={`移除 ${member.name}`} locked={busy} onClose={onClose}>
        <h2>移除 {member.name}</h2>
        <p className="muted">{member.email}</p>
        <p>{removalText(member, settings)}</p>
        <p>{leavingText('他')}</p>
        {problem}
        <div className="people-dialog-actions">
          <button type="button" className="danger" disabled={busy} onClick={event => { onRemove(pressedByHuman('approve', event)); }}>
            {busy ? '移除中…' : '確定移除'}</button>
          <button type="button" data-first disabled={busy} onClick={() => { setRemoving(false); }}>返回</button>
        </div>
      </Modal>
    );
  }
  const changed = picked !== member.tier;
  return (
    <Modal key="tier" label={`${member.name} 的身分`} locked={busy} onClose={onClose}>
      <h2>{member.name} 的身分</h2>
      <p className="muted">{member.email}</p>
      <fieldset disabled={busy}>
        <legend className="sr-only">選一個身分</legend>
        {[...new Set([...visibleTiers(settings), ...choices])].map(tier => {
          const open = choices.includes(tier);
          return (
            <label key={tier} className="tier-choice">
              <input type="radio" name="member-tier" value={tier} checked={picked === tier} disabled={!open}
                onChange={() => { setPicked(tier); }} />
              <span><strong>{tierLabel(settings, tier)}</strong>{tier === member.tier && <span className="state">目前</span>}
                <small>{open ? tierMeans(tier, settings) : `只有主要管理員${adminName ? `（${adminName}）` : ''}能調整${core}`}</small></span>
            </label>
          );
        })}
      </fieldset>
      <div aria-live="polite">{changed && <p className="tier-effect">{tierEffect(member, picked, settings)}</p>}</div>
      {problem}
      <div className="people-dialog-actions">
        <button type="button" className="primary" disabled={busy || !changed} onClick={event => {
          if (changed) onSave(picked, pressedByHuman('approve', event));
        }}>{busy ? '儲存中…' : changed ? `確定改成${tierLabel(settings, picked)}` : '還沒有變更'}</button>
        <button type="button" disabled={busy} onClick={onClose}>取消</button>
        <button type="button" className="link danger-link" disabled={busy} onClick={() => { setRemoving(true); }}>移除 {member.name}…</button>
      </div>
    </Modal>
  );
}

function FilterDialog({ filter, departments, settings, onFilter, onClose }: {
  filter: PeopleFilter; departments: ReturnType<typeof departmentsOf>; settings: TierSettings | undefined;
  onFilter: (filter: PeopleFilter) => void; onClose: () => void;
}) {
  return (
    <Modal label="篩選" onClose={onClose}>
      <h2>篩選</h2>
      {departments.length > 0 && (
        <fieldset className="tier-chips">
          <legend>部門</legend>
          {[undefined, ...departments].map(item => (
            <label key={item?.id ?? 'all'} className="tier-chip">
              <input type="radio" name="department-filter" checked={filter.department === item?.id}
                onChange={() => { onFilter({ ...filter, department: item?.id }); }} />
              {item?.name ?? '全部'}
            </label>
          ))}
        </fieldset>
      )}
      <fieldset className="tier-chips">
        <legend>身分</legend>
        {[undefined, ...visibleTiers(settings)].map(item => (
          <label key={item ?? 'all'} className="tier-chip">
            <input type="radio" name="tier-filter" checked={filter.tier === item} onChange={() => { onFilter({ ...filter, tier: item }); }} />
            {item ? tierLabel(settings, item) : '全部'}
          </label>
        ))}
      </fieldset>
      <div className="people-dialog-actions">
        <button type="button" onClick={() => { onFilter({ ...everyone, query: filter.query }); }}>清除</button>
        <button type="button" className="primary" onClick={onClose}>看結果</button>
      </div>
    </Modal>
  );
}

/** One group of members. 「全部顯示」 only when nothing is filtered: a search shows everyone it finds. */
export function PeopleGroup({ id, title, note, people, me, isAdmin, settings, filtered, searching, onEdit }: {
  id: string; title: string; note: string; people: readonly MemberDetail[]; me: string; isAdmin: boolean;
  settings: TierSettings | undefined; filtered: boolean; searching: boolean; onEdit: (member: MemberDetail) => void;
}) {
  const [all, setAll] = useState(false);
  if (people.length === 0) return null;
  const shown = all || filtered ? people : people.slice(0, firstPeople);
  return (
    <section className={'people-group ' + id} aria-labelledby={'people-' + id}>
      <header><h2 id={'people-' + id}>{title} {people.length}</h2><span className="muted">{note}</span></header>
      <ul>
        {shown.map(member => {
          const label = tierLabel(settings, member.tier);
          return (
            <li key={member.id} data-member={member.id}>
              <span className="avatar" aria-hidden="true">{firstCharacter(member.name)}</span>
              <div>
                <strong>{member.name}</strong>{member.id === me && '（你）'}
                {member.is_admin && <span className="admin-badge">主要管理員</span>}
                <small>{memberLine(member, searching)}</small>
              </div>
              {mayChangeMember(member, me, isAdmin)
                ? <button type="button" className="tier-button" aria-haspopup="dialog" aria-label={`${member.name} 的身分：${label}`}
                  onClick={() => { onEdit(member); }}>{label}<span aria-hidden="true">⌄</span></button>
                : <span className="muted">{label}</span>}
            </li>
          );
        })}
        {shown.length < people.length && (
          <li><span className="muted">還有 {people.length - shown.length} 人</span>
            <button type="button" className="link" onClick={() => { setAll(true); }}>全部顯示</button></li>
        )}
      </ul>
    </section>
  );
}

function People({ api, me, permissions, settings, channels, onStale }: {
  api: MembersApi; me: string; permissions: MyPermissions; settings: TierSettings | undefined;
  channels: readonly Channel[]; onStale: () => void;
}) {
  const [members, setMembers] = useState<MemberDetail[]>();
  const [invitations, setInvitations] = useState<Invitation[]>();
  const [problems, setProblems] = useState({ members: '', invitations: '' });
  const [filter, setFilter] = useState(everyone);
  const [filtering, setFiltering] = useState(false);
  const [editing, setEditing] = useState<string>();
  const [canceling, setCanceling] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  // Only the newest read is shown, so an answer from before a change never undoes it on screen.
  const reads = useRef(0);

  const reload = useCallback(async () => {
    const read = reads.current += 1;
    const newest = () => read === reads.current;
    await Promise.all([
      api.details().then(items => {
        if (!newest()) return;
        setMembers(items);
        setProblems(current => ({ ...current, members: '' }));
        // Someone who left, or whom I may no longer change, closes the dialog.
        const isAdmin = adminOf(items)?.id === me;
        setEditing(id => items.some(item => item.id === id && mayChangeMember(item, me, isAdmin)) ? id : undefined);
      }, (problem: unknown) => {
        if (newest()) setProblems(current => ({ ...current, members: actionProblem(problem) }));
        if (problem instanceof ApiFailure && problem.status === 403) onStale();
      }),
      api.invitations().then(items => { if (newest()) { setInvitations(items); setProblems(current => ({ ...current, invitations: '' })); } },
        (problem: unknown) => { if (newest()) setProblems(current => ({ ...current, invitations: actionProblem(problem) })); }),
    ]);
  }, [api, me, onStale]);
  useEffect(() => { void reload(); }, [reload]);
  useRereadOnReturn(useCallback(() => { onStale(); void reload(); }, [onStale, reload]));

  /** One change. Nothing on screen changes until the server took it; then, or when it did not, the lists are read again. */
  const act = async (send: () => Promise<void>, said: string) => {
    setBusy(true);
    setError('');
    setDone('');
    try {
      await send();
      setDone(said);
      setEditing(undefined);
    } catch (problem) {
      setError(actionProblem(problem));
      if (problem instanceof ApiFailure && problem.status === 403) onStale();
    } finally {
      setBusy(false);
      void reload();
    }
  };

  const admin = adminOf(members);
  const isAdmin = members ? admin?.id === me : permissions.workspace_admin === true;
  const member = members?.find(item => item.id === editing);
  const departments = departmentsOf(members ?? []);
  // A department nobody is in any more filters nothing.
  const department = departments.find(item => item.id === filter.department);
  const groups = peopleGroups(members ?? [], invitations ?? [], { ...filter, department: department?.id });
  const searching = filter.query.trim() !== '';
  const picked = (filter.tier ? 1 : 0) + (department ? 1 : 0);
  const filtered = searching || picked > 0;
  const nobody = groups.company.length + groups.outside.length + groups.waiting.length === 0;
  const clear = () => { setFilter(everyone); };
  const edit = (person: MemberDetail) => { setError(''); setDone(''); setEditing(person.id); };
  const group = { me, isAdmin, settings, filtered, searching, onEdit: edit };

  return (
    <>
      <div className="people-search">
        <input type="search" aria-label="搜尋姓名或 Email" placeholder="搜尋姓名或 Email" value={filter.query}
          onChange={event => { setFilter({ ...filter, query: event.currentTarget.value }); }} />
        {departments.length > 0 && (
          <select aria-label="部門" value={department?.id ?? ''} onChange={event => {
            setFilter({ ...filter, department: event.currentTarget.value || undefined });
          }}>
            <option value="">部門：全部</option>
            {departments.map(item => <option key={item.id} value={item.id}>部門：{item.name}</option>)}
          </select>
        )}
        <select aria-label="身分" value={filter.tier ?? ''} onChange={event => {
          setFilter({ ...filter, tier: visibleTiers(settings).find(tier => tier === event.currentTarget.value) });
        }}>
          <option value="">身分：全部</option>
          {visibleTiers(settings).map(tier => <option key={tier} value={tier}>身分：{tierLabel(settings, tier)}</option>)}
        </select>
        <button type="button" className="people-filter" aria-haspopup="dialog" onClick={() => { setFiltering(true); }}>
          篩選{picked > 0 && <span className="badge">{picked}</span>}</button>
      </div>
      {picked > 0 && (
        <div className="people-filters">
          {department && <button type="button" aria-label={`拿掉篩選：${department.name}`}
            onClick={() => { setFilter({ ...filter, department: undefined }); }}>部門：{department.name} ✕</button>}
          {filter.tier && <button type="button" aria-label={`拿掉篩選：${tierLabel(settings, filter.tier)}`}
            onClick={() => { setFilter({ ...filter, tier: undefined }); }}>身分：{tierLabel(settings, filter.tier)} ✕</button>}
          <button type="button" onClick={clear}>全部清除</button>
        </div>
      )}
      <p role="status" className="people-done">{done}</p>
      {error && !member && <p className="error" role="alert">{error}</p>}
      {problems.members && <p className="error" role="alert">{problems.members} <button type="button" className="link"
        onClick={() => { void reload(); }}>再試一次</button></p>}
      {members === undefined ? !problems.members && <p className="muted">載入中…</p> : <>
        <PeopleGroup key="company" id="company" title="公司的人" note="主要管理員排最前面" people={groups.company} {...group} />
        <PeopleGroup key="outside" id="outside" title="外部人員" note={`只看得到被加入的頻道和「${topLevel('guest')}」資料。這裡只列你看得到的頻道`} people={groups.outside} {...group} />
      </>}
      {problems.invitations && <p className="error" role="alert">沒有載入還沒接受的邀請：{problems.invitations}</p>}
      {groups.waiting.length > 0 && (
        <section className="people-group waiting" aria-labelledby="people-waiting">
          <header><h2 id="people-waiting">還沒加入 {groups.waiting.length}</h2></header>
          <InvitationRows items={groups.waiting} settings={settings} channels={channels} canceling={canceling} onCancel={id => {
            setCanceling(id);
            void act(() => api.cancelInvitation(id), '已撤銷邀請。').finally(() => { setCanceling(undefined); });
          }} />
        </section>
      )}
      {filtered && nobody && members && <p className="placeholder">找不到符合的人。 <button type="button" className="link" onClick={clear}>全部清除</button></p>}
      {filtering && <FilterDialog filter={{ ...filter, department: department?.id }} departments={departments} settings={settings} onFilter={setFilter}
        onClose={() => { setFiltering(false); }} />}
      {member && (
        <TierDialog key={member.id} member={member} isAdmin={isAdmin} adminName={admin?.name} settings={settings} busy={busy} error={error}
          onClose={() => { setEditing(undefined); setError(''); }}
          onSave={(to, human) => {
            void act(async () => {
              await human;
              const saved = await api.setTier(member.id, to);
              setMembers(current => current?.map(item => item.id === saved.id ? { ...item, tier: saved.tier ?? to } : item));
            }, `已把 ${member.name} 改成${tierLabel(settings, to)}。`);
          }}
          onRemove={human => {
            void act(async () => {
              await human;
              await api.remove(member.id);
              setMembers(current => current?.filter(item => item.id !== member.id));
            }, `已移除 ${member.name}。`);
          }} />
      )}
    </>
  );
}

/** What the admin is told while permission changes wait for the permission service for more than five minutes. */
export function lateText({ count, since }: LateChanges) {
  if (count === 0 || since === null) return undefined;
  const from = new Date(since).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return `有 ${String(count)} 筆權限變更還沒生效，最早的一筆從 ${from} 等到現在。這段時間有些文件可能打不開，Agent 在頻道回答也可能不引用文件。`
    + '系統會一直重試，生效後這段話會自己消失。超過一小時還在，請找負責主機的人。';
}

/** Read apart from the page's lists: those ask the permission service, and this is about its not answering. */
function LateNotice({ api }: { api: MembersApi }) {
  const [late, setLate] = useState<LateChanges>();
  const read = useCallback(() => { api.lateChanges().then(setLate, () => { /* The last answer stays. */ }); }, [api]);
  useEffect(() => {
    read();
    const timer = setInterval(read, 60_000);
    return () => { clearInterval(timer); };
  }, [read]);
  useRereadOnReturn(read);
  const text = late && lateText(late);
  return text ? <p className="notice" role="status">{text}</p> : null;
}

/** For the workspace admin only: who that is comes with the tier settings, which the database answers alone. */
function AdminLateNotice({ api, me, settings }: { api: MembersApi; me: string; settings: TierSettings | undefined }) {
  return settings?.admin_user_id === me ? <LateNotice api={api} /> : null;
}

export type PeopleTab = 'people' | 'advanced';

/** The page with its tabs. The changes waiting for a confirmation are read here: their number is on 「進階」 on every tab. */
function PeopleTabs({ api, me, permissions, settings, channels, tab, onTab, onInvite, onSettings, onOrgUnits, onAudit, onStale }: {
  api: MembersApi; me: string; permissions: MyPermissions; settings: TierSettings | undefined; channels: readonly Channel[];
  tab: PeopleTab; onTab: (tab: PeopleTab) => void; onInvite: () => void; onSettings: (settings: TierSettings) => void;
  onOrgUnits: () => void; onAudit: () => void; onStale: () => void;
}) {
  const [changes, setChanges] = useState<TierChange[]>();
  const [changesProblem, setChangesProblem] = useState('');
  const reads = useRef(0);
  const readChanges = useCallback(() => {
    const read = reads.current += 1;
    api.tierChanges().then(items => { if (read === reads.current) { setChanges(items); setChangesProblem(''); } },
      (problem: unknown) => {
        if (read === reads.current) setChangesProblem(actionProblem(problem));
        if (problem instanceof ApiFailure && problem.status === 403) onStale();
      });
  }, [api, onStale]);
  useEffect(() => { readChanges(); }, [readChanges]);
  useRereadOnReturn(readChanges);
  const waiting = waitingChanges(changes);
  const button = (to: PeopleTab, label: string, extra?: ReactNode) => (
    <button type="button" className="people-tab" aria-current={tab === to ? 'page' : undefined}
      onClick={() => { onTab(to); }}>{label}{extra}</button>
  );
  return (
    <section className="content people-page">
      <header className="section-header"><h1>人員與權限</h1>
        {tab === 'people' && permissions.invite.length > 0 && <button type="button" className="primary" onClick={onInvite}>＋ 邀請同事</button>}</header>
      <nav className="people-tabs" aria-label="人員與權限的分頁">
        {button('people', '人員')}
        {button('advanced', '進階', waiting > 0 && <> <span className="badge" title={`${String(waiting)} 項等確認`}>{waiting}</span></>)}
      </nav>
      <AdminLateNotice api={api} me={me} settings={settings} />
      {tab === 'advanced'
        ? <PeopleAdvanced api={api} me={me} settings={settings} changes={changes} changesProblem={changesProblem}
          onChanges={readChanges} onSettings={onSettings} onPeople={() => { onTab('people'); }} onOrgUnits={onOrgUnits}
          onAudit={onAudit} onStale={onStale} />
        : <People api={api} me={me} permissions={permissions} settings={settings} channels={channels} onStale={onStale} />}
    </section>
  );
}

export function PeopleAccessPage({ permissions, tab = 'people', ...rest }: {
  api: MembersApi; me: string; permissions: MyPermissions | undefined; settings: TierSettings | undefined;
  channels: readonly Channel[]; tab?: PeopleTab; onTab: (tab: PeopleTab) => void; onInvite: () => void;
  onSettings: (settings: TierSettings) => void; onOrgUnits: () => void; onAudit: () => void; onStale: () => void;
}) {
  // My permissions come from the permission service. While it does not answer, the admin still reads here what waits for it.
  if (!permissions) return <section className="content people-page">
    <AdminLateNotice api={rest.api} me={rest.me} settings={rest.settings} /><p className="muted">載入中…</p></section>;
  if (!permissions.manage_tiers) {
    return <section className="content"><header className="section-header"><h1>人員與權限</h1></header>
      <p role="alert">找不到這個頁面，或你沒有權限。</p></section>;
  }
  return <PeopleTabs permissions={permissions} tab={tab} {...rest} />;
}

