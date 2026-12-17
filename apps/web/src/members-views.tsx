// S4 screens: members and tiers (core tier only), invitations, tier names and hiding, and accepting an
// invitation. The invitation list, copy-link and accept flows follow the interaction of an MIT-licensed
// open-source app's invitations pages (rewritten for this app; see THIRD_PARTY_NOTICES.md). No email is sent.
import { useCallback, useEffect, useRef, useState } from 'react';
import { kbPersonalSpaceKeepDays, personalSpaceExportGraceDays } from '@brain-ripple/contracts/kb';
import { defaultInviteTier, tierCapabilities } from '@brain-ripple/contracts/members';
import { workspaceLeaveRefusal } from '@brain-ripple/contracts/members';
import type { AdminSuccessor, MyPermissions } from '@brain-ripple/contracts/members';
import type { Channel } from '@brain-ripple/contracts/chat';

import { ApiFailure, desktopSignInText, signIn, signInProblem } from './api.ts';
import { HumanPressRefused, pressedByHuman } from './human-press.ts';
import { SignInButtons } from './sign-in-buttons.tsx';
import type { Invitation, MembersApi, MemberWithTier, Tier, TierChange, TierSettings } from './members-api.ts';
import { adminOf, confirmAllowed, mayChangeMember, tierChoices, tierLabel, visibleTiers } from './members-api.ts';
import { tierName } from './tier-names.ts';

const dataNames = { public: '公開', internal: '內部', confidential: '機密', secret: '極機密' } as const;

export function assignablePositions(tier: Tier, shown: readonly Tier[]): Tier[] {
  const order: readonly Tier[] = ['core', 'inner', 'outer', 'guest'];
  return order.slice(order.indexOf(tier)).filter(position => shown.includes(position));
}
/** What happens to the personal knowledge base of whoever leaves (你) or is removed (他). The server deletes after both
 *  periods together. */
export const leavingText = (who: '他' | '你') => `${who}的個人知識庫會立刻鎖住，其他人都看不到，管理員也不行；`
  + `${String(personalSpaceExportGraceDays + kbPersonalSpaceKeepDays)} 天後永久刪除。`;
const askText = (tier: Tier) => tier === 'guest'
  ? `只有開了「${tierName('guest')}可提問」、把你列在名單上，或你在它所屬頻道的`
  : '全公司的公司 Agent 都可以';

/** What to show for a failed action. */
export const actionProblem = (problem: unknown) => problem instanceof ApiFailure || problem instanceof HumanPressRefused
  ? problem.message : '目前無法完成，請稍後再試。';

/** Runs `reread` when the person comes back to this tab. */
export function useRereadOnReturn(reread: () => void) {
  useEffect(() => {
    // Coming back to the tab fires both visibilitychange and focus: one reread for both.
    let last = 0;
    const back = () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < 1000) return;
      last = Date.now();
      reread();
    };
    window.addEventListener('focus', back);
    document.addEventListener('visibilitychange', back);
    return () => { window.removeEventListener('focus', back); document.removeEventListener('visibilitychange', back); };
  }, [reread]);
}

function useAction(onForbidden?: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const forbidden = useRef(onForbidden);
  useEffect(() => { forbidden.current = onForbidden; }, [onForbidden]);
  const run = useCallback(async (action: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (problem) {
      setError(actionProblem(problem));
      if (problem instanceof ApiFailure && problem.status === 403) forbidden.current?.();
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, run };
}

export function inviteLink(invitationId: string) {
  return new URL('/invite/' + encodeURIComponent(invitationId), window.location.origin).href;
}

export function CopyLink({ link, label = '複製連結' }: { link: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => { setCopied(false); }, 2000);
    return () => { clearTimeout(timer); };
  }, [copied]);
  return (
    <button type="button" className="outline" onClick={() => {
      void navigator.clipboard.writeText(link).then(() => { setCopied(true); }, () => { setCopied(false); });
    }}>{copied ? '已複製' : label}</button>
  );
}


const changeStatusNames: Record<string, string> = {
  confirmed: '已確認', rejected: '已拒絕', withdrawn: '已撤回', expired: '已失效', void: '已作廢',
};

/** What a change does, in words: 「Alice 提議將公司 Agent「研究員」升為 主管」. */
export function changeSummary(change: TierChange, settings: TierSettings | undefined) {
  const to = change.kind === 'remove' ? null : change.to_tier;
  const action = change.kind === 'scope'
    ? `放寬公司 Agent「${change.target_name}」的頻道範圍${change.to_channel_scope_id ? '（改到另一個頻道）' : '（全工作區）'}`
    : change.kind === 'promote' && to !== null
      ? `將公司 Agent「${change.target_name}」${change.from_tier ? `從 ${tierLabel(settings, change.from_tier)} ` : ''}升為 ${tierLabel(settings, to)}`
      : to === null || change.from_tier === null ? `將 ${change.target_name} 移出工作區`
        : `將 ${change.target_name} 從 ${tierLabel(settings, change.from_tier)} 降為 ${tierLabel(settings, to)}`;
  return `${change.requested_by_name} 提議${action}`;
}

/** Changes waiting for a second core member, with confirm / reject / withdraw. Pure so tests can render it. */
export function TierChangeList({ changes, me, settings, onConfirm, onReject, onWithdraw }: {
  changes: readonly TierChange[]; me: string; settings: TierSettings | undefined;
  onConfirm: (change: TierChange, human: Promise<void>) => void; onReject: (change: TierChange, human: Promise<void>) => void;
  onWithdraw: (change: TierChange) => void;
}) {
  const active = changes.filter(change => change.status === 'pending_confirmation');
  if (active.length === 0) return <p className="muted">目前沒有等確認的變更。</p>;
  return (
    <ul className="tier-changes" aria-label="待確認的公司 Agent 變更">
      {active.map(change => {
        const canConfirm = confirmAllowed(change, me);
        const canWithdraw = change.requested_by === me;
        return (
          <li key={change.id} data-tier-change={change.id} className="tier-change">
            <div>
              <strong>{changeSummary(change, settings)}</strong>
              <span className="muted">
                {` · 待另一位${tierLabel(settings, 'core')}確認${change.expires_at ? `，${new Date(change.expires_at).toLocaleDateString('zh-TW')} 前未確認自動失效` : ''}`}
              </span>
              {changeStatusNames[change.status] && <span className="muted"> · {changeStatusNames[change.status]}</span>}
              {change.status === 'pending_confirmation' && change.eligible_confirmers === 0 && (
                <p className="warn no-confirmer" role="note">目前沒有合格的確認人，這個申請會在 7 天後失效</p>
              )}
            </div>
            <div className="actions">
              {canConfirm && <button type="button" className="primary" onClick={event => {
                const human = pressedByHuman('approve', event);
                onConfirm(change, human);
              }}>確認</button>}
              {canConfirm && <button type="button" className="danger outline" onClick={event => {
                const human = pressedByHuman('reject', event);
                onReject(change, human);
              }}>拒絕</button>}
              {canWithdraw && <button type="button" className="outline" onClick={() => { onWithdraw(change); }}>撤回</button>}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/** The company-agent changes section. Pure so tests can render it. */
export function TierChangePanel({ changes, me, settings, error, onAction }: {
  changes: readonly TierChange[] | undefined; me: string; settings: TierSettings | undefined;
  error: string;
  onAction: (kind: 'confirm' | 'reject' | 'withdraw', change: TierChange, human: Promise<void>) => void;
}) {
  return (
    <section aria-labelledby="tier-change-heading" className="tier-changes-section">
      <h2 id="tier-change-heading">公司 Agent 變更確認</h2>
      <p className="muted">把公司 Agent 升到{tierLabel(settings, 'inner')}、或放寬它的頻道範圍，要另一位{tierLabel(settings, 'core')}確認；提出的人可以撤回。7 天內沒人確認就自動失效。</p>
      {error && <p className="error" role="alert">{error}</p>}
      {changes === undefined ? <p className="muted">載入中…</p> : <TierChangeList changes={changes} me={me}
        settings={settings} onConfirm={(change, human) => { onAction('confirm', change, human); }}
        onReject={(change, human) => { onAction('reject', change, human); }} onWithdraw={change => {
          // Withdrawing your own request decides nothing for anyone else: no K-5 press check.
          onAction('withdraw', change, Promise.resolve());
        }} />}
    </section>
  );
}


/** What the admin is told before a core change: 「立即生效，會通知當事人和全體管理員」. */
export function coreChangeText(member: Pick<MemberWithTier, 'name' | 'tier'>, to: Tier | null, settings: TierSettings | undefined) {
  const core = tierLabel(settings, 'core');
  const what = to === null ? `把 ${member.name} 移出工作區`
    : to === 'core' ? `把 ${member.name} 升為${core}`
      : `把 ${member.name} 從${core}降為${tierLabel(settings, to)}`;
  return `${what}？立即生效，會通知當事人和全體${core}。`;
}

/** What is said before a member is removed. */
export function removalText(member: Pick<MemberWithTier, 'name' | 'tier'>, settings: TierSettings | undefined) {
  return (member.tier === 'core' ? coreChangeText(member, null, settings) : `移除 ${member.name}？`)
    + '他會立刻登出，失去所有頻道、Agent 和進行中工作的權限。';
}

/** 「把主要管理員交給…」: the admin picks another core member; at once, and every core member hears of it. */
export function AdminHandover({ members, me, settings, busy, onHandOver }: {
  members: readonly MemberWithTier[]; me: string; settings: TierSettings | undefined; busy: boolean;
  /** `human`: K-5, send only after it resolves (handing the admin over is the biggest step here). */
  onHandOver: (member: MemberWithTier, human: Promise<void>) => void;
}) {
  const cores = members.filter(member => member.tier === 'core' && member.id !== me);
  const [picked, setPicked] = useState('');
  const [asking, setAsking] = useState(false);
  const target = cores.find(member => member.id === picked);
  const core = tierLabel(settings, 'core');
  return (
    <section aria-labelledby="admin-handover-heading" className="admin-handover">
      <h2 id="admin-handover-heading">把主要管理員交給…</h2>
      {cores.length === 0 ? <p className="muted">目前沒有其他{core}可以接手。先把要接手的人升為{core}。</p> : (
        <div className="row">
          <label>接手的人（只列{core}）
            <select value={picked} disabled={busy} onChange={event => { setPicked(event.currentTarget.value); setAsking(false); }}>
              <option value="">選擇{core}</option>
              {cores.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}
            </select>
          </label>
          <button type="button" className="outline" disabled={busy || !target} onClick={() => { setAsking(true); }}>交給他</button>
        </div>
      )}
      {asking && target && (
        <div className="confirm" role="alertdialog" aria-label="確認交出主要管理員">
          <p>把主要管理員交給 {target.name}？立刻生效，會通知全體{core}。交出後你仍是{core}，但不能再調整誰是{core}。</p>
          <button type="button" className="danger" disabled={busy} onClick={event => {
            const human = pressedByHuman('approve', event);
            setAsking(false);
            onHandOver(target, human);
          }}>確定交出</button>
          <button type="button" className="outline" onClick={() => { setAsking(false); }}>取消</button>
        </div>
      )}
    </section>
  );
}

export function LeaveWorkspace({ api, me, settings, onLeft }: {
  api: MembersApi; me: string; settings: TierSettings | undefined; onLeft: () => void;
}) {
  const [members, setMembers] = useState<MemberWithTier[]>();
  /** undefined = not loaded (or not the admin), null = nobody can take over. */
  const [heir, setHeir] = useState<AdminSuccessor | null>();
  const [loadError, setLoadError] = useState('');
  const [asking, setAsking] = useState(false);
  const { busy, error, run } = useAction();
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let active = true;
    api.members().then(async items => ({ items, next: adminOf(items)?.id === me ? await api.successor() : undefined }))
      .then(({ items, next }) => { if (active) { setMembers(items); setHeir(next); setLoadError(''); } },
        () => { if (active) setLoadError('目前無法載入成員和接手人，暫時不能離開工作區，請稍後重新整理。'); });
    return () => { active = false; };
  }, [api, me, version]);

  const admin = adminOf(members);
  const mine = admin?.id === me;
  const stuck = mine && heir === null;
  const core = tierLabel(settings, 'core');
  return (
    <section aria-labelledby="leave-heading" className="content settings leave-workspace">
      <h2 id="leave-heading">工作區</h2>
      <p>主要管理員：{members === undefined ? (loadError ? '無法載入' : '載入中…')
        : admin ? <strong>{admin.name}{mine && '（你）'}</strong> : '尚未指定'}</p>
      <h3>離開工作區</h3>
      <p className="muted">離開後你會立刻登出，失去所有頻道、Agent 和進行中工作的權限；之後要回來需要新的邀請。</p>
      {mine && heir && (
        <p role="note">你是主要管理員，離開時主要管理員將交給 <strong>{heir.name}（{tierLabel(settings, heir.tier)}）</strong>
          {heir.tier !== 'core' && `，並升為${core}`}，會通知對方和全體{core}。要交給別人，請先在成員頁用「把主要管理員交給…」。</p>
      )}
      {stuck && <p className="warn" role="note">{workspaceLeaveRefusal}沒有其他{tierLabel(settings, 'inner')}或{tierLabel(settings, 'outer')}能接手主要管理員（{tierLabel(settings, 'guest')}不能接手）。</p>}
      {(loadError || error) && <p className="error" role="alert">{loadError || error}</p>}
      <button type="button" className="danger outline" disabled={busy || members === undefined || loadError !== '' || stuck}
        onClick={() => { setAsking(true); }}>離開工作區</button>
      {asking && (
        <div className="confirm" role="alertdialog" aria-label="確認離開工作區">
          <p>{mine && heir ? `把主要管理員交給 ${heir.name}（立刻生效），然後離開工作區？` : '離開工作區？'}你會立刻登出，不能復原。</p>
          <p>{leavingText('你')}</p>
          <button type="button" className="danger" disabled={busy} onClick={() => {
            setAsking(false);
            void run(async () => {
              try {
                await api.leave(mine ? heir?.user_id : undefined);
              } catch (problem) {
                setVersion(value => value + 1);
                if (mine && heir && problem instanceof ApiFailure && problem.status === 409) {
                  throw new ApiFailure(409, { 409: '接手人已經變了，請再確認。' });
                }
                throw problem;
              }
              onLeft();
            });
          }}>確定離開</button>
          <button type="button" className="outline" onClick={() => { setAsking(false); }}>取消</button>
        </div>
      )}
    </section>
  );
}

// ---- Tier table -------------------------------------------------------------

export function TierTable({ settings }: { settings: TierSettings | undefined }) {
  const tiers = visibleTiers(settings);
  const yes = (value: boolean) => value ? '✓' : '—';
  const positions = (tier: Tier) => assignablePositions(tier, tiers).map(position => tierLabel(settings, position)).join('、');
  return (
    <>
    <table className="tier-table" aria-label="每一圈能做什麼">
      <thead><tr><th scope="col">能做的事</th>{tiers.map(tier => <th key={tier} scope="col">{tierLabel(settings, tier)}</th>)}</tr></thead>
      <tbody>
        <tr><th scope="row">建立頻道</th>{tiers.map(tier => <td key={tier}>{yes(tierCapabilities[tier].create_channel)}</td>)}</tr>
        <tr><th scope="row">建立和設定公司 Agent</th>{tiers.map(tier => <td key={tier}>{yes(tierCapabilities[tier].manage_team_agents)}</td>)}</tr>
        <tr><th scope="row">調整別人的職等</th>{tiers.map(tier => <td key={tier}>{yes(tierCapabilities[tier].manage_tiers)}</td>)}</tr>
        <tr><th scope="row">核准高風險動作（A3）</th>{tiers.map(tier => <td key={tier}>{yes(tierCapabilities[tier].approve_high_risk)}</td>)}</tr>
        <tr><th scope="row">自己加入公開頻道</th>{tiers.map(tier => <td key={tier}>{yes(tierCapabilities[tier].join_public_channels)}</td>)}</tr>
        <tr><th scope="row">交辦公司 Agent（A0–A2）：Agent 職位是</th>{tiers.map(tier => <td key={tier}>{positions(tier) || '—'}</td>)}</tr>
        <tr><th scope="row">核准公司 Agent 的高風險動作（A3）</th>{tiers.map(tier => <td key={tier}>
          {tierCapabilities[tier].approve_high_risk ? `職位是${positions(tier)}的` : '—'}</td>)}</tr>
        <tr><th scope="row">對公司 Agent 提問（A0）</th>{tiers.map(tier => <td key={tier}>{askText(tier)}</td>)}</tr>
        <tr><th scope="row">最高可看的資料</th>{tiers.map(tier => <td key={tier}>{dataNames[tierCapabilities[tier].max_data_level]}</td>)}</tr>
        <tr><th scope="row">可以邀請</th>{tiers.map(tier => <td key={tier}>
          {tierCapabilities[tier].may_invite.filter(item => tiers.includes(item)).map(item => tierLabel(settings, item)).join('、') || '—'}</td>)}</tr>
      </tbody>
    </table>
    <p className="muted tier-table-note">
      公司 Agent 依「職位」決定誰能用：職等和職位一樣或更高的人可以交辦。頻道專屬 Agent 只給該頻道的成員用。
      {tierLabel(settings, 'core')}可以另外把人或群組加進「可提問」「可交辦」例外名單（給不出核准）；排除名單永遠優先。幕僚和個人 Agent 只有本人能用。
    </p>
    </>
  );
}

// ---- Invitations --------------------------------------------------------------

export function InvitationRows({ items, settings, channels, canceling, onCancel }: {
  items: readonly Invitation[]; settings: TierSettings | undefined; channels: readonly Pick<Channel, 'id' | 'name'>[];
  canceling?: string | undefined; onCancel: (invitationId: string) => void;
}) {
  return (
    <ul className="invitation-list" aria-label="待接受的邀請">
      {items.map(item => (
        <li key={item.id} data-invitation={item.id}>
          <div>
            <strong>{item.email}</strong>
            <span className="muted"> · {tierLabel(settings, item.tier)}
              {item.channel_ids.length > 0 && ' · ' + item.channel_ids.map(channelId =>
                '#' + (channels.find(channel => channel.id === channelId)?.name ?? '頻道')).join('、')}
              {item.status === 'pending' ? ' · 到期 ' + new Date(item.expires_at).toLocaleDateString('zh-TW')
                : ' · 已失效：邀請人現在已經不能發這張邀請'}</span>
          </div>
          <div className="actions">
            {item.status === 'pending' && <CopyLink link={inviteLink(item.id)} />}
            <button type="button" className="danger outline" disabled={canceling === item.id} onClick={() => { onCancel(item.id); }}>{canceling === item.id ? '撤銷中…' : '撤銷'}</button>
          </div>
        </li>
      ))}
    </ul>
  );
}

export function InvitationsPanel({ api, permissions, settings, channels }: {
  api: MembersApi; permissions: MyPermissions; settings: TierSettings | undefined; channels: readonly Channel[];
}) {
  const allowed = visibleTiers(settings).filter(tier => permissions.invite.includes(tier)
    && (tier !== 'core' || permissions.workspace_admin === true));
  const [items, setItems] = useState<Invitation[]>();
  const [created, setCreated] = useState<{ email: string; link: string }>();
  const [tier, setTier] = useState<Tier>(allowed.includes(defaultInviteTier) ? defaultInviteTier : allowed.at(-1) ?? 'guest');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const { busy, error, run } = useAction();
  const cancel = useAction();
  const [canceling, setCanceling] = useState<string>();
  const mine = channels.filter(channel => channel.my_role !== null && !channel.archived);

  const load = useCallback(() => run(async () => { setItems(await api.invitations()); }), [api, run]);
  useEffect(() => { void load(); }, [load]);

  if (allowed.length === 0) return null;
  return (
    <section aria-labelledby="invite-heading" className="invitations">
      <h2 id="invite-heading">邀請</h2>
      <p className="muted">填對方用來登入的 Google 或 GitHub 帳號 email，建立後複製連結自己傳給對方。系統不會寄信。沒填到期日時，連結 7 天內有效。</p>
      {error && <p className="error" role="alert">{error}</p>}
      <form className="entry-form" aria-label="邀請成員" onSubmit={event => {
        event.preventDefault();
        const element = event.currentTarget;
        const form = new FormData(element);
        const text = (name: string) => { const value = form.get(name); return typeof value === 'string' ? value : ''; };
        const email = text('email').trim();
        const date = text('expires');
        const expires = date ? new Date(date + 'T23:59:00') : undefined;
        void run(async () => {
          const invitation = await api.invite({
            email, tier, channel_ids: [...picked], ...(expires && { expires_at: expires.toISOString() }),
          });
          setCreated({ email: invitation.email, link: invitation.invite_url });
          setPicked(new Set());
          element.reset();
          setItems(await api.invitations());
        });
      }}>
        <label>Email<input name="email" type="email" required maxLength={254} autoComplete="off" /></label>
        <label>職等
          <select value={tier} onChange={event => { setTier(event.currentTarget.value as Tier); }}>
            {allowed.map(item => <option key={item} value={item}>{tierLabel(settings, item)}</option>)}
          </select>
        </label>
        {tier === 'core' && <p className="muted" role="note">只有主要管理員能邀請人直接進{tierLabel(settings, 'core')}：對方接受時立即生效，不用確認，會通知全體{tierLabel(settings, 'core')}。主要管理員交給別人後，這份邀請就不能用了。</p>}
        <fieldset>
          <legend>加入的頻道{tier === 'guest' ? '（' + tierLabel(settings, 'guest') + '必選，只能進這些頻道）' : '（選填）'}</legend>
          {mine.length === 0 && <p className="muted">你還沒有加入任何頻道。</p>}
          {mine.map(channel => (
            <label key={channel.id} className="check">
              <input type="checkbox" checked={picked.has(channel.id)} onChange={event => {
                const next = new Set(picked);
                if (event.currentTarget.checked) next.add(channel.id); else next.delete(channel.id);
                setPicked(next);
              }} /># {channel.name}
            </label>
          ))}
        </fieldset>
        <label>到期日（選填，30 天內）<input name="expires" type="date" /></label>
        <div className="actions">
          <button className="primary" type="submit" disabled={busy || (tier === 'guest' && picked.size === 0)}>
            {busy ? '建立中…' : '建立邀請'}</button>
        </div>
      </form>
      {created && (
        <div className="invite-ready" role="status" aria-label="邀請已建立">
          <strong>邀請已建立</strong>
          <p>把這個連結傳給 {created.email}，對方用這個 email 的 Google 或 GitHub 帳號登入後就能加入。</p>
          <div className="link-row"><input readOnly value={created.link} aria-label="邀請連結" onFocus={event => { event.currentTarget.select(); }} />
            <CopyLink link={created.link} /></div>
        </div>
      )}
      <h3>待接受的邀請</h3>
      {cancel.error && <p className="error" role="alert">{cancel.error}</p>}
      {items === undefined ? <p className="muted">載入中…</p> : items.length === 0 ? <p className="muted">目前沒有待接受的邀請。</p> : (
        <InvitationRows items={items} settings={settings} channels={channels} canceling={canceling} onCancel={id => {
          setCanceling(id);
          void cancel.run(async () => {
            try {
              await api.cancelInvitation(id);
            } finally {
              setItems(await api.invitations().catch(() => items));
              setCanceling(undefined);
            }
          });
        }} />
      )}
    </section>
  );
}

// ---- Tier names and hiding ----------------------------------------------------------

function TierSettingsForm({ api, settings, members, onSaved }: {
  api: MembersApi; settings: TierSettings; members: readonly MemberWithTier[]; onSaved: (settings: TierSettings) => void;
}) {
  const [labels, setLabels] = useState(settings.tier_labels);
  const [hidden, setHidden] = useState(new Set(settings.hidden_tiers));
  const { busy, error, run } = useAction();
  const [saved, setSaved] = useState(false);
  const all: Tier[] = ['core', 'inner', 'outer', 'guest'];
  const used = new Set(members.map(member => member.tier).filter(Boolean));
  return (
    <form className="entry-form" aria-label="圈名與隱藏" onSubmit={event => {
      event.preventDefault();
      setSaved(false);
      void run(async () => {
        const next = await api.saveSettings({
          tier_labels: Object.fromEntries(all.map(tier => [tier, labels[tier].trim() || tierLabel(undefined, tier)])),
          hidden_tiers: all.filter(tier => tier !== 'core' && hidden.has(tier)) as Exclude<Tier, 'core'>[],
        });
        onSaved(next);
        setSaved(true);
      });
    }}>
      {error && <p className="error" role="alert">{error}</p>}
      {all.map(tier => {
        const locked = tier === 'core' || used.has(tier);
        return (
          <div key={tier} className="tier-setting">
            <label>{tierLabel(undefined, tier)}的名稱
              <input value={labels[tier]} maxLength={20} required onChange={event => {
                setLabels({ ...labels, [tier]: event.currentTarget.value });
              }} />
            </label>
            <label className="check" title={tier === 'core' ? `${tierLabel(settings, 'core')}不能隱藏` : used.has(tier) ? '這一級還有成員，不能隱藏' : ''}>
              <input type="checkbox" checked={hidden.has(tier)} disabled={locked && !hidden.has(tier)} onChange={event => {
                const next = new Set(hidden);
                if (event.currentTarget.checked) next.add(tier); else next.delete(tier);
                setHidden(next);
              }} />隱藏{tier === 'core' ? `（${tierLabel(settings, 'core')}不能隱藏）` : used.has(tier) ? '（還有成員，不能隱藏）' : ''}
            </label>
          </div>
        );
      })}
      <p className="muted">隱藏只是不在選單裡出現，不會改變任何人的權限。</p>
      <div className="actions"><button className="primary" type="submit" disabled={busy}>{busy ? '儲存中…' : '儲存'}</button>
        {saved && <span role="status">已儲存</span>}</div>
    </form>
  );
}

// ---- Members page -------------------------------------------------------------------

export function MembersPage({ api, me, permissions, settings, channels, onSettings, onStale }: {
  api: MembersApi; me: string; permissions: MyPermissions | undefined; settings: TierSettings | undefined;
  channels: readonly Channel[]; onSettings: (settings: TierSettings) => void;
  onStale?: () => void;
}) {
  const [members, setMembers] = useState<MemberWithTier[]>();
  const [changes, setChanges] = useState<TierChange[]>();
  const [removing, setRemoving] = useState<MemberWithTier>();
  const [coreChange, setCoreChange] = useState<{ member: MemberWithTier; to: Tier }>();
  const allowed = permissions?.manage_tiers === true;
  const staleRef = useRef(onStale);
  useEffect(() => { staleRef.current = onStale; }, [onStale]);
  const refetch = useCallback(() => {
    staleRef.current?.();
    if (!allowed) return;
    api.members().then(setMembers, () => { /* the page keeps what it shows */ });
    api.tierChanges().then(setChanges, () => { /* idem */ });
  }, [allowed, api]);
  const { busy, error, run } = useAction(refetch);
  useRereadOnReturn(refetch);

  const load = useCallback(() => run(async () => {
    setMembers(await api.members());
    setChanges(await api.tierChanges());
  }), [api, run]);
  useEffect(() => {
    if (!allowed) return;
    void load();
  }, [allowed, load]);

  if (!permissions) return <section className="content"><p className="muted">載入中…</p></section>;
  if (!allowed) {
    return <section className="content"><header className="section-header"><h1>成員</h1></header>
      <p role="alert">找不到這個頁面，或你沒有權限。</p></section>;
  }
  const core = tierLabel(settings, 'core');
  const admin = adminOf(members);
  const isAdmin = members ? admin?.id === me : permissions.workspace_admin === true;
  const mayChange = (member: MemberWithTier) => mayChangeMember(member, me, isAdmin);
  const applied = (member: MemberWithTier) => {
    setMembers(current => current?.map(item => item.id === member.id ? { ...item, ...member } : item));
  };

  const onAction = (kind: 'confirm' | 'reject' | 'withdraw', change: TierChange, human: Promise<void>) => {
    void run(async () => {
      await human;
      if (kind === 'confirm') await api.confirmTierChange(change.id);
      else if (kind === 'reject') await api.rejectTierChange(change.id);
      else await api.withdrawTierChange(change.id);
      setChanges(await api.tierChanges().catch(() => changes));
    });
  };

  return (
    <section className="content members-page">
      <header className="section-header"><h1>成員</h1></header>
      {error && <p className="error" role="alert">{error}</p>}
      {!isAdmin && <p className="muted" role="note">只有主要管理員能調整{core}（升為{core}、降出{core}、移除{core}成員）。</p>}
      <table className="member-table" aria-label="成員與職等">
        <thead><tr><th scope="col">成員</th><th scope="col">職等</th><th scope="col">加入時間</th><th scope="col"><span className="sr-only">動作</span></th></tr></thead>
        <tbody>
          {(members ?? []).map(member => (
            <tr key={member.id} data-member={member.id}>
              <th scope="row">{member.name}{member.id === me && <span className="muted">（你）</span>}
                {member.is_admin === true && <span className="admin-badge">主要管理員</span>}</th>
              <td>
                {mayChange(member) ? (
                  <select aria-label={member.name + ' 的職等'} value={member.tier ?? ''} disabled={busy}
                    onChange={event => {
                      const tier = event.currentTarget.value as Tier;
                      if (tier === 'core' || member.tier === 'core') { setCoreChange({ member, to: tier }); return; }
                      void run(async () => { applied(await api.setTier(member.id, tier)); });
                    }}>
                    {tierChoices(member, isAdmin, settings).map(tier => <option key={tier} value={tier}>{tierLabel(settings, tier)}</option>)}
                  </select>
                ) : <span aria-label={member.name + ' 的職等'}>{member.tier ? tierLabel(settings, member.tier) : ''}</span>}
              </td>
              <td>{member.joined_at ? new Date(member.joined_at).toLocaleDateString('zh-TW') : ''}</td>
              <td>{mayChange(member) && <button type="button" className="danger outline" disabled={busy}
                onClick={() => { setRemoving(member); }}>移除</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {coreChange && (
        <div className="confirm" role="alertdialog" aria-label={coreChange.to === 'core' ? '確認升為' + core : '確認降出' + core}>
          <p>{coreChangeText(coreChange.member, coreChange.to, settings)}</p>
          <button type="button" className="danger" disabled={busy} onClick={event => {
            const human = pressedByHuman('approve', event);
            const { member, to } = coreChange;
            void run(async () => {
              await human;
              applied(await api.setTier(member.id, to));
              setCoreChange(undefined);
            });
          }}>{coreChange.to === 'core' ? '確定升為' + core : '確定降出' + core}</button>
          <button type="button" className="outline" onClick={() => { setCoreChange(undefined); }}>取消</button>
        </div>
      )}
      {removing && (
        <div className="confirm" role="alertdialog" aria-label="確認移除成員">
          <p>{removalText(removing, settings)}</p>
          <p>{leavingText('他')}</p>
          <button type="button" className="danger" disabled={busy} onClick={event => {
            const human = pressedByHuman('approve', event);
            const target = removing;
            void run(async () => {
              await human;
              await api.remove(target.id);
              setMembers(current => current?.filter(item => item.id !== target.id));
              setRemoving(undefined);
            });
          }}>確定移除</button>
          <button type="button" className="outline" onClick={() => { setRemoving(undefined); }}>取消</button>
        </div>
      )}
      {isAdmin && members && <AdminHandover members={members} me={me} settings={settings} busy={busy} onHandOver={(target, human) => {
        void run(async () => {
          await human;
          await api.transferAdmin(target.id);
          setMembers(await api.members());
        });
      }} />}
      <TierChangePanel changes={changes} me={me} settings={settings} error={error} onAction={onAction} />
      <h2>每一圈能做什麼</h2>
      <TierTable settings={settings} />
      <InvitationsPanel api={api} settings={settings} channels={channels}
        permissions={{ ...permissions, workspace_admin: isAdmin }} />
      <h2>圈名與隱藏</h2>
      {settings && members && <TierSettingsForm api={api} settings={settings} members={members} onSaved={onSettings} />}
    </section>
  );
}

/** Inner-tier people may invite but not manage tiers: the invitation part only. */
export function InvitePage({ api, permissions, settings, channels, onStale }: {
  api: MembersApi; permissions: MyPermissions | undefined; settings: TierSettings | undefined; channels: readonly Channel[];
  onStale?: () => void;
}) {
  const staleRef = useRef(onStale);
  useEffect(() => { staleRef.current = onStale; }, [onStale]);
  useEffect(() => { staleRef.current?.(); }, []);
  if (!permissions) return <section className="content"><p className="muted">載入中…</p></section>;
  if (permissions.invite.length === 0) {
    return <section className="content"><header className="section-header"><h1>邀請</h1></header>
      <p role="alert">找不到這個頁面，或你沒有權限。</p></section>;
  }
  return <section className="content"><header className="section-header"><h1>邀請</h1></header>
    <InvitationsPanel api={api} permissions={permissions} settings={settings} channels={channels} /></section>;
}

// ---- Accepting an invitation --------------------------------------------------------

/**
 * Where invite_url opens. Not behind the workspace: the invitee is usually not a member yet. Signed out, it
 * offers Google or GitHub sign-in and comes back here; signed in, it accepts once and goes on to the workspace.
 */
export function AcceptInvite({ invitationId, signedIn, api, onJoined }: {
  invitationId: string; signedIn: boolean; api: MembersApi; onJoined: () => void;
}) {
  const [state, setState] = useState<'idle' | 'joining' | 'failed' | 'member'>('idle');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  async function accept() {
    setState('joining');
    try {
      await api.accept(invitationId);
      onJoined();
    } catch (problem) {
      const member = problem instanceof ApiFailure && problem.status === 409;
      setState(member ? 'member' : 'failed');
      setMessage(problem instanceof ApiFailure ? problem.message : '目前無法加入，請稍後再試。');
    }
  }

  return (
    <main className="signin">
      <section className="signin-card" aria-label="接受邀請">
        <h1>{state === 'joining' ? '正在加入 Bell Tech…' : '你受邀加入 Bell Tech 工作區'}</h1>
        {!signedIn ? (
          <>
            <p>請用收到邀請的那個 email 的 Google 或 GitHub 帳號登入，登入後會回到這裡。</p>
            <SignInButtons busy={busy} onSignIn={(provider) => {
              setBusy(true);
              signIn(window.location.pathname, provider).then((way) => {
                if (way === 'browser') { setMessage(desktopSignInText); setBusy(false); }
              }, (problem: unknown) => {
                setMessage(signInProblem(problem));
                setBusy(false);
              });
            }} />
          </>
        ) : state === 'member' ? (
          <>
            <p role="alert">{message}</p>
            <button className="primary" onClick={onJoined}>進入工作區</button>
          </>
        ) : (
          <>
            {state === 'failed' && <p role="alert">{message}</p>}
            <button className="primary" disabled={state === 'joining'} onClick={() => { void accept(); }}>
              {state === 'joining' ? '加入中…' : state === 'failed' ? '再試一次' : '接受邀請'}</button>
          </>
        )}
        {!signedIn && message && <p role="alert">{message}</p>}
      </section>
    </main>
  );
}
