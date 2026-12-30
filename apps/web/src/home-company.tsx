// The company's own things on the home page (design 10, 15-1, 15-2). Under 要你處理, for the people who manage
// knowledge only: one card for all new folders that wait for someone to say who may read them. Under 等待中, for
// whoever may invite: each of my own invitations that nobody has used yet, with its link to copy. Colleagues and
// guests have neither. Both are read again when the person comes back to the page, so a card that someone else
// already handled goes away; a read that fails says so and is never shown as nothing to do.
import { useMemo, useState } from 'react';
import type { Invitation, Tier } from '@brain-ripple/contracts/members';

import { dateOnly } from './home.tsx';
import { useFocusRefetch } from './hooks/use-resource.ts';
import { spaceName } from './kb-api.ts';
import type { KbApi } from './kb-api.ts';
import type { MembersApi } from './members-api.ts';
import { CopyLink, inviteLink } from './members-views.tsx';
import type { Route } from './route.ts';

export interface CompanyCards {
  /** The folders waiting to be set up, as 「source/folder」; undefined while not read or when the read failed. */
  folders: readonly { key: string; name: string }[] | undefined;
  foldersFailed: boolean;
  /** My own invitations that still wait; undefined while not read or when the read failed. */
  invitations: readonly Invitation[] | undefined;
  invitationsFailed: boolean;
  /** The folder card was put off with 「晚點」 for exactly these folders. */
  later: boolean;
  putOff: () => void;
  retry: () => void;
  /** What the folder card adds to 要你處理 and the home number: one card, only when it is shown. */
  needsMe: number;
}

export type LaterStore = Pick<Storage, 'getItem' | 'setItem'>;
const browserStore = (): LaterStore | undefined => {
  try { return typeof localStorage === 'undefined' ? undefined : localStorage; } catch { return undefined; }
};
const laterKey = (me: string) => `br-home-later-folders:${me}`;

/** A short mark of which folders wait, so 「晚點」 can be kept without keeping their names on the device. */
export function folderMark(keys: readonly string[]) {
  let hash = 0x811c9dc5;
  for (const char of [...keys].sort().join('\n')) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${String(keys.length)}:${hash.toString(36)}`;
}

function readLater(me: string, store: LaterStore | undefined) {
  try { return store?.getItem(laterKey(me)) ?? undefined; } catch { return undefined; }
}

/** What the home page asks for. Folders only for the people who manage knowledge; invitations only for whoever may
 *  invite, and of those only the ones I sent that still wait. Nothing is asked for that the person may not see. */
export function companyReads({ kb, members, me, core, canInvite }: {
  kb: Pick<KbApi, 'sources'>; members: Pick<MembersApi, 'invitations'>; me: string; core: boolean; canInvite: boolean;
}) {
  return {
    folders: async () => {
      if (!core) return null;
      const sources = await kb.sources();
      return sources?.flatMap(source => (source.awaiting_setup_folders ?? [])
        .map(folder => ({ key: source.id + '/' + folder, name: spaceName(folder) }))) ?? null;
    },
    invitations: async () => {
      if (!canInvite) return [];
      return (await members.invitations()).filter(item => item.inviter_id === me && item.status === 'pending');
    },
  };
}

interface Read<T> { data: T | undefined; error: unknown }

/** The cards from what was read. A failed read is said as failed, never as nothing waiting. */
export function companyCards({ core, canInvite, folders, invitations, later }: {
  core: boolean; canInvite: boolean; later: string | undefined;
  folders: Read<readonly { key: string; name: string }[] | null>; invitations: Read<readonly Invitation[]>;
}) {
  const waiting = folders.error === undefined ? folders.data ?? undefined : undefined;
  const mark = waiting && waiting.length > 0 ? folderMark(waiting.map(folder => folder.key)) : undefined;
  const isLater = mark !== undefined && later === mark;
  return {
    mark,
    folders: waiting,
    foldersFailed: core && folders.error !== undefined,
    invitations: invitations.error === undefined ? invitations.data : undefined,
    invitationsFailed: canInvite && invitations.error !== undefined,
    later: isLater,
    needsMe: mark !== undefined && !isLater ? 1 : 0,
  };
}

export function useCompanyCards({ kb, members, me, tier, canInvite, store = browserStore() }: {
  kb: Pick<KbApi, 'sources'>; members: Pick<MembersApi, 'invitations'>; me: string;
  /** Unknown while the person's own record is read: nothing is asked for until then. */
  tier: Tier | undefined; canInvite: boolean; store?: LaterStore | undefined;
}): CompanyCards {
  const core = tier === 'core';
  const reads = useMemo(() => companyReads({ kb, members, me, core, canInvite }), [kb, members, me, core, canInvite]);
  const folders = useFocusRefetch(`home-company-folders:${me}:${String(core)}`, reads.folders);
  const invitations = useFocusRefetch(`home-company-invitations:${me}:${String(canInvite)}`, reads.invitations);
  const [later, setLater] = useState(() => readLater(me, store));
  const { mark, ...cards } = companyCards({ core, canInvite, folders, invitations, later });
  return {
    ...cards,
    putOff: () => {
      if (!mark) return;
      setLater(mark);
      try { store?.setItem(laterKey(me), mark); } catch { /* private mode: shown again next time */ }
    },
    retry: () => { folders.reload(); invitations.reload(); },
  };
}

const shownNames = 3;

/** 要你處理: all new folders in one card. It opens the page where folders are set up. */
export function CompanyFolderCard({ company, onNavigate }: { company: CompanyCards; onNavigate: (route: Route) => void }) {
  if (company.foldersFailed) {
    return <p className="error" role="alert">讀不到等設定的資料夾。
      <button type="button" onClick={company.retry}>再試一次</button></p>;
  }
  const folders = company.folders ?? [];
  if (folders.length === 0 || company.later) return null;
  const names = folders.slice(0, shownNames).map(folder => `「${folder.name}」`).join('、');
  const more = folders.length > shownNames ? ` 等 ${String(folders.length)} 個` : '';
  return (
    <article className="task-card company-card" aria-label="公司：新資料夾">
      <p className="company-tag"><span className="badge">公司</span> 資料</p>
      <h3>{folders.length} 個新資料夾，誰可以看？</h3>
      <p className="muted">{names}{more}。設定好之前，連管理員也讀不到。</p>
      <div className="actions">
        <button type="button" onClick={() => { onNavigate({ view: 'kb' }); }}>去設定</button>
        <button type="button" className="outline" onClick={company.putOff}>晚點</button>
      </div>
    </article>
  );
}

/** 等待中: my own invitations nobody has used yet. Only the person who sent one sees it here. */
export function CompanyInvitations({ company, core }: { company: CompanyCards; core: boolean }) {
  if (company.invitationsFailed) {
    return <p className="error" role="alert">讀不到你發出的邀請。
      <button type="button" onClick={company.retry}>再試一次</button></p>;
  }
  return <>
    {(company.invitations ?? []).map(item => (
      <article key={item.id} className="task-card company-card" aria-label={'還沒加入：' + item.email}>
        {core && <p className="company-tag"><span className="badge">公司</span> 人員</p>}
        <h3><bdi>{item.email}</bdi> 還沒加入</h3>
        <p className="muted">你發的邀請・連結到 {dateOnly.format(new Date(item.expires_at))} 有效</p>
        <div className="actions"><CopyLink link={inviteLink(item.id)} /></div>
      </article>
    ))}
  </>;
}

