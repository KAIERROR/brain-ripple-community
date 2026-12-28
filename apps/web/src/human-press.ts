import { useEffect } from 'react';
import { isTauri } from '@tauri-apps/api/core';

import { agentApiPaths, desktopProofNeeded } from '@brain-ripple/contracts/a2a';
import { desktopConfirmNotPaired } from '@brain-ripple/contracts/desktop';
import type { DesktopProofFields } from '@brain-ripple/contracts/desktop';

import { request } from './api.ts';
import { DesktopMismatch } from './desktop-ipc.tsx';
import { confirmHumanClick, confirmWithTouchId } from './notch.tsx';
import type { ButtonClick, HumanAction } from './notch.tsx';
import { DesktopFailure, tauriDesktop } from './this-mac/desktop-api.ts';

export const touchIdFailedText = '沒有通過 Touch ID 或密碼確認，沒有送出。';

/** The app did not take the press as the person's own; `message` says what to do. Nothing was sent. */
export class HumanPressRefused extends Error {
  override name = 'HumanPressRefused';
}

/** A key event, as noteKey reads it (a DOM KeyboardEvent fits). */
export interface KeyNote {
  type: string; key: string; repeat: boolean; isTrusted: boolean; isComposing: boolean; keyCode: number; target: unknown;
}

/** As long as the app keeps a key (notch.rs CLICK_FRESH). */
const KEY_FRESH_MS = 500;
let lastKey: { target: unknown; at: number } | undefined;

/** Notes the person's own key that presses the focused button, as the browser does: Return on the way down, Space on
 * the way back up. Not a key a page script made (isTrusted), a held key's repeats, or an input method's choice
 * (isComposing; keyCode 229 in Safari and Tauri's WebKit, as mentions.tsx imeComposing). Any other key going down
 * forgets it. Exported for the tests; the page listens with it below. */
export function noteKey(event: KeyNote) {
  const presses = (event.type === 'keydown' && event.key === 'Enter') || (event.type === 'keyup' && event.key === ' ');
  const own = event.isTrusted && !event.repeat && !event.isComposing && event.keyCode !== 229;
  if (presses && own) lastKey = { target: event.target, at: Date.now() };
  else if (event.type === 'keydown') lastKey = undefined;
}
if (typeof document !== 'undefined') {
  document.addEventListener('keydown', noteKey, true);
  document.addEventListener('keyup', noteKey, true);
}

/** Whether the last key pressed this very button just now. Used up: one key press backs one stop. */
function keyedOn(target: unknown) {
  const key = lastKey;
  lastKey = undefined;
  return key !== undefined && key.target === target && Date.now() - key.at <= KEY_FRESH_MS;
}

/** Resolves when the desktop app confirmed this press as the person's own; rejects with the words to show
 * otherwise. Call it first thing in the button's onClick and send only after it resolves:
 *   onClick={event => { const human = pressedByHuman('approve', event); act(() => human.then(send)); }}
 * A stop of one's own work by the person's own Return or Space on this button needs no Touch ID when the app agrees
 * (it checks the key too); every other press without a mouse asks Touch ID. */
export function pressedByHuman(action: HumanAction, event: ButtonClick): Promise<undefined> {
  if (!isTauri()) return Promise.resolve(undefined);
  const keyboard = action === 'stop' && event.detail === 0 && keyedOn(event.currentTarget);
  const click = confirmHumanClick(action, event, keyboard);
  return click.then(async result => {
    if (result.ok) return undefined;
    if (result.code !== 'not_mouse') throw new HumanPressRefused(result.message);
    if (!await confirmWithTouchId(action, '')) throw new HumanPressRefused(touchIdFailedText);
    return undefined;
  });
}

/** What the signature says: which card, which answer, and when the card was made (its created_at, as the server sent it).
 *  Never an MCP change: desktop_confirm does not sign one (contracts desktopConfirm). */
export type SignedAnswer = Pick<DesktopProofFields, 'id' | 'answer' | 'issued_at'> & { kind: Exclude<DesktopProofFields['kind'], 'mcp_change'> };

export const approveOf = (card: { id: string; created_at: string; kind?: string | undefined }): SignedAnswer => ({
  kind: card.kind === 'computer_use' ? 'computer_use_step' : 'approval', id: card.id, answer: 'approve', issued_at: card.created_at,
});

/** 'conversation_tool': every later call of the card's MCP tool in this conversation, for 24 hours. */
// Not in a task that has read confidential data or Google Drive: the server still asks there, for every call.
// 'conversation_app': looking, scrolling and typing in the card's App in this conversation, for 24 hours (contract: goesWithoutAsking).
export type SignedScope = Extract<DesktopProofFields['scope'], 'once' | 'conversation_tool' | 'conversation_app'>;

let signer: Pick<DesktopProofFields, 'tenant_id' | 'user_id'> | undefined;
/** Whether the server wants the app's proof on this person's approves now: only while their Computer Use may run. The app
 * asks Touch ID or the Mac's password for every signature, so it is asked to sign only then. Until the server answers,
 * or when it cannot, the app is asked; when this is out of date the other way, the server refuses the approve without a
 * proof, and the next press signs, as each press reads it again. A Computer Use step is always signed (its card is),
 * and so is a tool or an App allowed for the conversation. */
let proofNeeded = true;
/** Who is signed in, for the signature and for pairing this Mac; undefined after signing out (auth-shell.tsx). */
export function setSigner(next: typeof signer) {
  const changed = next?.tenant_id !== signer?.tenant_id || next?.user_id !== signer?.user_id;
  signer = next;
  if (!changed) return;
  proofNeeded = true;
  if (next && isTauri()) void refreshProofNeeded();
}

/** Asks the server again whether a proof is needed (proofNeeded). */
export function refreshProofNeeded(): Promise<void> {
  return request(agentApiPaths.computerUseProofNeeded).then(
    answer => { proofNeeded = desktopProofNeeded.parse(answer).needed; },
    () => { proofNeeded = true; },
  );
}
export const signedInAs = () => signer;

/** For a card whose approve goes through signedByHuman: asks again when the card starts to wait for the person. What
 * the server said at sign-in or at the last press may be out of date, and a press goes by what was learned last.
 * `waiting` is false or '' while nothing waits; a list passes which of its cards wait, so that it asks again when those
 * change. */
export function useProofNeededCheck(waiting: boolean | string) {
  useEffect(() => {
    if (waiting && isTauri()) void refreshProofNeeded();
  }, [waiting]);
}

/** The press of a Mac that signs nothing for this person: the app confirms the click itself, and the server decides
 * whether it takes the answer without a proof. A prepared change always asks for Touch ID or the Mac's password, as
 * the app does before it signs one; other cards ask for it only when the press was not a mouse click. */
async function confirmedUnsigned(action: HumanAction, about: SignedAnswer, held: ButtonClick): Promise<undefined> {
  if (about.kind !== 'change_draft') return pressedByHuman(action, held);
  const result = await confirmHumanClick(action, held);
  if (!result.ok && result.code !== 'not_mouse') throw new HumanPressRefused(result.message);
  if (!await confirmWithTouchId(action, '')) throw new HumanPressRefused(touchIdFailedText);
  return undefined;
}

export const notSignedText = '這台 Mac 沒有簽名，沒有送出。請重新整理頁面，再試一次。';

/** Like pressedByHuman, for an approve: resolves with the desktop app's proof to send along, or undefined when there
 * is nothing to sign with, and the server then decides whether it takes the answer without one:
 *  - a plain browser;
 *  - the server said no proof is needed now (refreshProofNeeded), for anything but a Computer Use step
 *    or a tool or an App allowed for the conversation;
 *  - a Mac that is not paired for this person (desktopConfirmNotPaired: the app has not used the click, so it is
 *    confirmed without a signature).
 * The app asks for Touch ID or the Mac's password itself, for every signature, so the page does not ask again when it signs.
 * With scope 'conversation_tool' or 'conversation_app' the app is always asked, and nothing is sent without a proof: a
 * browser and a Mac that is not paired are refused.
 * Rejects, with the words to show, when the app refused the press or the signature: nothing is sent.
 * One press is checked once: desktop_confirm checks the click itself, so confirm_human_click is not asked first. */
export function signedByHuman(action: HumanAction, about: SignedAnswer, event: ButtonClick, scope: SignedScope = 'once'): Promise<string | undefined> {
  const withoutProof = (click: ButtonClick) =>
    scope === 'once' ? confirmedUnsigned(action, about, click) : Promise.reject(new HumanPressRefused(notSignedText));
  if (!isTauri()) return scope === 'once' ? Promise.resolve(undefined) : withoutProof(event); // no app to confirm with
  const { left, top, width, height } = event.currentTarget.getBoundingClientRect();
  const rect = { left, top, width, height };
  const held: ButtonClick = {
    detail: event.detail, clientX: event.clientX, clientY: event.clientY, currentTarget: { getBoundingClientRect: () => rect },
  };
  const needed = proofNeeded || about.kind === 'computer_use_step' || scope !== 'once';
  if (signer) void refreshProofNeeded(); // for the next press
  if (!signer || !needed) return withoutProof(held);
  return tauriDesktop().call('desktop_confirm', {
    fields: { ...about, scope, ...signer }, click: { detail: held.detail, x: held.clientX, y: held.clientY, rect },
  }).then(signed => signed.proof, (problem: unknown) => {
    if (problem instanceof DesktopFailure && problem.code === desktopConfirmNotPaired) return withoutProof(held);
    throw new HumanPressRefused(whyNotSigned(problem));
  });
}

function whyNotSigned(problem: unknown) {
  // The app's own sentence (bridge.rs try_credentials). Tauri's errors are strings too, but in English: not for the person.
  if (typeof problem === 'string' && /^\p{Script=Han}/u.test(problem)) return problem;
  if (problem instanceof DesktopMismatch) return problem.message; // says which side to update
  if (!(problem instanceof DesktopFailure) || problem.code === 'refused' || problem.code === 'invalid') return notSignedText;
  return problem.code === 'not_mouse' ? touchIdFailedText : problem.message;
}
