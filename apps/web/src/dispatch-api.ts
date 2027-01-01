import type { Agent } from '@brain-ripple/contracts/agents';
import type { DispatchCardDetail, DispatchParty, DispatchStatus, ReturnCode } from '@brain-ripple/contracts/dispatch';

import { ApiFailure } from './api.ts';

export type DispatchCommand =
  | { type: 'accept' | 'confirm' | 'withdraw' }
  | { type: 'return'; code: ReturnCode; reason: string }
  | { type: 'transfer'; to: DispatchParty; reason: string }
  | { type: 'decide'; approve: boolean; note: string }
  /**
   * 「完成，請驗收」 for dispatched work; `complete` is the one-step 「完成」 when you dispatched it to yourself.
   * `files`: B9 附檔 names. The contract has no attachment field yet, so only an adapter with `canAttach` takes them.
   */
  | { type: 'submit' | 'complete'; summary: string; files?: readonly string[] }
  /** B4 改派 a returned card to someone new (never to who returned it); not counted as a transfer. */
  | { type: 'redispatch'; to: DispatchParty }
  /** 驗收 or 退回修改 (note required when not accepted). */
  | { type: 'review'; accept: boolean; note: string }
  /** `shareLocal`: the asker said yes to their local content going back to who dispatched it (contract dispatchReclaim). */
  | { type: 'reclaim'; shareLocal?: true }
  | { type: 'cancel'; reason: string };

/** Contract `dispatchCancel`: the reason for 取消這一項 is 1..500 characters. */
export const maxCancelReason = 500;

export interface DispatchChoice { party: DispatchParty; name: string }

export interface DispatchOutcome {
  summary?: string;
  archivedTo?: string;
  autoAccepted?: boolean;
  redoNote?: string;
  /** How many times 退回修改 sent it back (B13 「第幾次修改」). */
  redoCount?: number;
  /** The dispatching Agent was unsure and handed 驗收 to the original asker (B12; the 3-day clock keeps running). */
  askedOrigin?: boolean;
  /** B9 附檔 names delivered with the result. */
  files?: string[];
}

/** B9: at most this many 附檔 per delivery (preview limit until the contract sets one). */
export const maxDispatchFiles = 5;
export const maxRedoNote = 1000;

export function isSelfDispatch(card: DispatchCardDetail, me: string) {
  return card.assignee.kind === 'user' && card.assignee.id === me && card.origin_user_id === me
    && (card.dispatcher.kind === 'agent' || card.dispatcher.id === me);
}

/**
 * The card holds results from the asker's local files or local notes (has_local_content: the asker alone gets it), and it
 * would go to someone who is neither the asker nor one of the asker's own Agents. 改派 cannot send it there (the server answers
 * 422 CARD_WORDS_LIMITED); 收回 asks the asker first.
 */
export function sharesLocalContent(card: DispatchCardDetail, me: string, to: DispatchParty, api: Pick<DispatchApi, 'ownAgent'>) {
  if (card.has_local_content !== true) return false;
  return to.kind === 'user' ? to.id !== me : api.ownAgent?.(to) !== true;
}

/** Is this party an Agent of `me` alone: their 幕僚 or a personal one? The server's rule (local-scope.ts askersOwn). */
export function ownAgentAmong(agents: readonly Pick<Agent, 'id' | 'kind' | 'owner_id'>[], me: string) {
  return (party: DispatchParty) => party.kind === 'agent' && agents.some(agent => agent.id === party.id && agent.owner_id === me
    && (agent.kind === 'staff' || agent.kind === 'personal'));
}

export const localContentSentence = '這張卡含你的本機內容，只能派給你自己的 Agent。';
/** For a card that does not say it holds local content: only the asker is told that. */
const limitedContentSentence = '這項工作有只給部分人看的內容，只能派給提問人自己的 Agent。';

/** 422 CARD_WORDS_LIMITED: why the card cannot go there. Sending it again would not help. */
export function limitedRefusal(card: DispatchCardDetail, failure: unknown) {
  if (!(failure instanceof ApiFailure) || failure.status !== 422 || failure.code !== 'CARD_WORDS_LIMITED') return undefined;
  return card.has_local_content === true ? localContentSentence : limitedContentSentence;
}

/** 400 KEY_IN_TEXT: the sentence that says what did not happen. Sending the same words again would not help. */
export function keyRefusal(failure: unknown) {
  return failure instanceof ApiFailure && failure.status === 400 && failure.code === 'KEY_IN_TEXT' ? failure.message : undefined;
}

/** 409 LOCAL_CONTENT_CONFIRM: 收回 needs the asker's yes first, which this page did not know. */
export function asksLocalConfirm(failure: unknown) {
  return failure instanceof ApiFailure && failure.status === 409 && failure.code === 'LOCAL_CONTENT_CONFIRM';
}

/** 409 CARD_CHANGED, or NOT_SUBMITTED when 自動驗收 got there first: the card changed under you, so reload it. */
export function changedUnderYou(failure: unknown) {
  return failure instanceof ApiFailure && failure.status === 409
    && (failure.code === 'CARD_CHANGED' || failure.code === 'NOT_SUBMITTED');
}

/** The server's answer to 確認 on a card that a stop ended: the only server sentence shown for that refusal. */
export const stoppedCardSentence = '這張卡已停止，不能再確認。需要的話請重新派一張。';

/** 409 NOT_ALLOWED_NOW to 確認: the card no longer waits for it. The sentence when the server says a stop ended it. */
export function confirmRefusal(command: DispatchCommand, failure: unknown) {
  if (command.type !== 'confirm' || !(failure instanceof ApiFailure) || failure.status !== 409 || failure.code !== 'NOT_ALLOWED_NOW') {
    return undefined;
  }
  const said = (failure.body as { error?: { message?: unknown } } | undefined)?.error?.message;
  return said === stoppedCardSentence ? stoppedCardSentence : '這項工作已經變了。請確認最新狀態再試一次。';
}

/** One child result under 成果總整理: readable ones carry their card, the rest say only that they exist. */
export type RollupLink =
  | { visible: true; card_id: string; work_item_id: string; title: string; status: DispatchStatus; accepted_at: string | null }
  | { visible: false };

export interface DispatchRollup {
  parent_work_item_id: string;
  note: string | null;
  version: number;
  links: RollupLink[];
  can_edit: boolean;
}

export interface DispatchApi {
  /** Preview only: the delivery form offers 附檔. Leave unset until the contract carries attachments. */
  canAttach?: boolean;
  partyName?(party: DispatchParty): string | undefined;
  parentTitle?(id: string): string | undefined;
  outcome?(id: string): DispatchOutcome | undefined;
  /** B15 preview: the card's upper task waits for an approval. The contract has no such field yet. */
  parentWaiting?(id: string): boolean;
  /** 成果總整理 of a parent work item; 404 (ApiFailure) when the reader may not see it. */
  rollup?(workItemId: string): Promise<DispatchRollup>;
  saveRollupNote?(workItemId: string, expectedVersion: number, note: string): Promise<DispatchRollup>;
  list(): Promise<DispatchCardDetail[]>;
  candidates(id: string): Promise<DispatchChoice[]>;
  /** An Agent of the person signed in: a card with their local content may go to it. Left unset, no Agent counts as theirs. */
  ownAgent?(party: DispatchParty): boolean;
  act(card: DispatchCardDetail, command: DispatchCommand): Promise<DispatchCardDetail>;
}
