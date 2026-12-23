import {
  defaultTierLabels, invitationAccepted, invitationCreate, invitationCreated, invitationList, lateChanges, memberApiPaths, memberDetailList,
  memberTierList,
  memberWithTier, tierChangeApiPaths, tierChangeConfirm, tierChangeList, tierChangeRecord, tierNameTaken, tierSettings,
  tierSettingsUpdate, tierUpdate,
  workspaceAdminResult, workspaceAdminTransfer, workspaceApiPaths, workspaceLeaveRefusal,
} from '@brain-ripple/contracts/members';
import type { AdminSuccessor, Invitation, LateChanges, MemberDetail, Tier, TierChange, TierSettings } from '@brain-ripple/contracts/members';
import type { z } from 'zod';

import { ApiFailure, approveRefusals, request } from './api.ts';
import { tierName } from './tier-names.ts';

export type MemberWithTier = z.infer<typeof memberWithTier>;
export type InvitationCreateInput = z.input<typeof invitationCreate>;
export type InvitationCreated = z.infer<typeof invitationCreated>;
export type { Invitation, LateChanges, MemberDetail, Tier, TierChange, TierSettings };

const messages = {
  get 400() { return `請檢查填寫的資料：不能改自己的身分，邀請${tierName('guest')}要選頻道，到期日要在 30 天內。`; },
  403: '你沒有執行這項操作的權限。',
  404: '找不到這筆資料，可能已被撤銷或過期。',
  409: '目前狀態無法這樣變更（例如還有成員的圈，或邀請已不是待接受）。',
};
// A spread copies the 400 text once, so each copy reads it again when a request fails.
const withMessages = (more: Readonly<Record<number, string>>) => ({ ...messages, get 400() { return messages[400]; }, ...more });
const coreMessages = withMessages({ 403: '沒有完成：你可能已經不是主要管理員，或對象是主要管理員。畫面已更新為目前的狀態。' });
const coreSend = (path: string, body?: object, method?: string) => request(path, body, method, coreMessages);
// The form sends nothing else the API answers 400 to.
const settingsMessages = withMessages({ 400: tierNameTaken });
const leaveMessages = withMessages({ 409: workspaceLeaveRefusal });
const send = (path: string, body?: object, method?: string) => request(path, body, method, messages);
const id = (value: string) => encodeURIComponent(value);

export const tierRetry = { wait: (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); }) };
const busyText = '系統忙碌，請稍後再試。';
const busy = withMessages({ 503: busyText });
const coreBusy = withMessages({ 403: coreMessages[403], 503: busyText });
async function sendChange(path: string, body: object | undefined, method: string, texts: Readonly<Record<number, string>> = busy,
  spoken: readonly string[] = []) {
  try {
    return await request(path, body, method, texts, spoken);
  } catch (problem) {
    if (!(problem instanceof ApiFailure) || problem.status !== 503) throw problem;
    await tierRetry.wait(1000);
    return request(path, body, method, texts, spoken);
  }
}

export interface MembersApi {
  members(): Promise<MemberWithTier[]>;
  /** The same people with email, departments and, for guests, channels; only for someone who manages tiers. */
  details(): Promise<MemberDetail[]>;
  setTier(userId: string, tier: Tier): Promise<MemberWithTier>;
  remove(userId: string): Promise<void>;
  settings(): Promise<TierSettings>;
  saveSettings(input: z.input<typeof tierSettingsUpdate>): Promise<TierSettings>;
  invitations(): Promise<Invitation[]>;
  invite(input: InvitationCreateInput): Promise<InvitationCreated>;
  cancelInvitation(invitationId: string): Promise<void>;
  accept(invitationId: string): Promise<z.infer<typeof invitationAccepted>>;
  tierChanges(): Promise<TierChange[]>;
  /** `proof`: the desktop app's signature (human-press.ts signedByHuman). */
  confirmTierChange(changeId: string, proof?: string): Promise<TierChange>;
  rejectTierChange(changeId: string): Promise<TierChange>;
  withdrawTierChange(changeId: string): Promise<TierChange>;
  /** Permission changes that wait for too long; only for the workspace admin. */
  lateChanges(): Promise<LateChanges>;
  transferAdmin(userId: string): Promise<string>;
  successor(): Promise<AdminSuccessor | null | undefined>;
  leave(expectedSuccessorId?: string): Promise<void>;
}

export const httpMembersApi: MembersApi = {
  async members() { return memberTierList.parse(await send(memberApiPaths.members)).items; },
  async details() { return memberDetailList.parse(await send(memberApiPaths.memberDetails)).items; },
  async setTier(userId, tier) {
    return memberWithTier.parse(await sendChange(memberApiPaths.memberTier(id(userId)), tierUpdate.parse({ tier }), 'PUT', coreBusy));
  },
  async remove(userId) { await sendChange(memberApiPaths.member(id(userId)), undefined, 'DELETE', coreBusy); },
  async settings() { return tierSettings.parse(await send(memberApiPaths.tierSettings)); },
  async saveSettings(input) {
    return tierSettings.parse(await request(memberApiPaths.tierSettings, tierSettingsUpdate.parse(input), 'PUT', settingsMessages));
  },
  async invitations() { return invitationList.parse(await send(memberApiPaths.invitations)).items; },
  async invite(input) { return invitationCreated.parse(await send(memberApiPaths.invitations, invitationCreate.parse(input))); },
  async cancelInvitation(invitationId) { await send(memberApiPaths.invitation(id(invitationId)), undefined, 'DELETE'); },
  async accept(invitationId) {
    return invitationAccepted.parse(await request(memberApiPaths.acceptInvitation(id(invitationId)), {}, 'POST', {
      401: '請先用受邀 email 的 Google 或 GitHub 帳號登入。',
      403: '這份邀請不是給目前登入的帳號。請改用受邀 email 的 Google 或 GitHub 帳號登入。',
      404: '這份邀請已失效：可能已被撤銷、過期或已經用過。請向邀請人要一個新的連結。',
      409: '你已經是這個工作區的成員。',
    }));
  },
  async tierChanges() { return tierChangeList.parse(await send(tierChangeApiPaths.list)).items; },
  async confirmTierChange(changeId, proof) {
    return tierChangeRecord.parse(await sendChange(tierChangeApiPaths.confirm(id(changeId)),
      tierChangeConfirm.parse({ desktop_proof: proof }), 'POST', busy, approveRefusals));
  },
  async rejectTierChange(changeId) {
    return tierChangeRecord.parse(await sendChange(tierChangeApiPaths.reject(id(changeId)), {}, 'POST'));
  },
  async withdrawTierChange(changeId) {
    return tierChangeRecord.parse(await sendChange(tierChangeApiPaths.withdraw(id(changeId)), {}, 'POST'));
  },
  async lateChanges() { return lateChanges.parse(await send(workspaceApiPaths.lateChanges)); },
  async transferAdmin(userId) {
    return workspaceAdminResult.parse(await coreSend(workspaceApiPaths.admin, workspaceAdminTransfer.parse({ user_id: userId })))
      .admin_user_id;
  },
  async successor() { return tierChangeList.parse(await send(tierChangeApiPaths.list)).admin_successor; },
  async leave(expectedSuccessorId) {
    await request(workspaceApiPaths.leave, expectedSuccessorId ? { expected_successor_id: expectedSuccessorId } : {}, 'POST', leaveMessages);
  },
};

/** Visible tiers in order, with the workspace's own names. */
export function visibleTiers(settings: TierSettings | undefined): Tier[] {
  const all: Tier[] = ['core', 'inner', 'outer', 'guest'];
  return all.filter(tier => !settings?.hidden_tiers.includes(tier));
}
export function tierLabel(settings: TierSettings | undefined, tier: Tier) {
  return settings?.tier_labels[tier] ?? defaultTierLabels[tier];
}


/** Any core member but the proposer may confirm or decline a company agent's change; the server decides. */
export function confirmAllowed(change: TierChange, viewerId: string) {
  return change.status === 'pending_confirmation' && viewerId !== change.requested_by && viewerId !== change.target_id;
}

export function adminOf(members: readonly MemberWithTier[] | undefined) {
  return members?.find(member => member.is_admin === true);
}

// Both member pages ask these two, so they always agree on who may be changed; the server decides.

/** Nobody changes themselves or the admin, and only the admin changes a core member. */
export function mayChangeMember(member: MemberWithTier, me: string, isAdmin: boolean) {
  return member.id !== me && member.is_admin !== true && (isAdmin || member.tier !== 'core');
}

/** The tiers a member may be put in: the visible ones and their own; core only by the admin. */
export function tierChoices(member: MemberWithTier, isAdmin: boolean, settings: TierSettings | undefined): Tier[] {
  return [...new Set([...visibleTiers(settings), ...(member.tier ? [member.tier] : [])])]
    .filter(tier => isAdmin || tier !== 'core' || member.tier === 'core');
}

