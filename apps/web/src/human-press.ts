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

/** Resolves when the desktop app confirmed this press as the person's own; rejects with the words to show
 * otherwise. Call it first thing in the button's onClick and send only after it resolves:
 *   onClick={event => { const human = pressedByHuman('approve', event); act(() => human.then(send)); }} */
export function pressedByHuman(action: HumanAction, event: ButtonClick): Promise<undefined> {
  if (!isTauri()) return Promise.resolve(undefined);
  const click = confirmHumanClick(action, event);
  return click.then(async result => {
    if (result.ok) return undefined;
    if (result.code !== 'not_mouse') throw new HumanPressRefused(result.message);
    if (!await confirmWithTouchId(action, '')) throw new HumanPressRefused(touchIdFailedText);
    return undefined;
  });
}

/** What the signature says: which card, which answer, and when the card was made (its created_at, as the server sent it). */
export type SignedAnswer = Pick<DesktopProofFields, 'kind' | 'id' | 'answer' | 'issued_at'>;

export const approveOf = (card: { id: string; created_at: string; kind?: string | undefined }): SignedAnswer => ({
  kind: card.kind === 'computer_use' ? 'computer_use_step' : 'approval', id: card.id, answer: 'approve', issued_at: card.created_at,
});

let signer: Pick<DesktopProofFields, 'tenant_id' | 'user_id'> | undefined;
/** Whether the server wants the app's proof on this person's approves now: only while their Computer Use may run. The app
 * asks Touch ID or the Mac's password for every signature, so it is asked to sign only then. Until the server answers,
 * or when it cannot, the app is asked; when this is out of date the other way, the server refuses the approve without a
 * proof, and the next press signs, as each press reads it again. A Computer Use step is always signed (its card is). */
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

export const notSignedText = '這台 Mac 沒有簽名，沒有送出。請重新整理頁面，再試一次。';

/** Like pressedByHuman, for an approve: resolves with the desktop app's proof to send along, or undefined when there
 * is nothing to sign with, and the server then decides whether it takes the answer without one:
 *  - a plain browser;
 *  - the server said no proof is needed now (refreshProofNeeded), for anything but a Computer Use step;
 *  - a Mac that is not paired for this person (desktopConfirmNotPaired: the app has not used the click, so it is
 *    confirmed the old way).
 * The app asks for Touch ID or the Mac's password itself, for every signature, so the page never does here.
 * Rejects, with the words to show, when the app refused the press or the signature: nothing is sent.
 * One press is checked once: desktop_confirm checks the click itself, so confirm_human_click is not asked first. */
export function signedByHuman(action: HumanAction, about: SignedAnswer, event: ButtonClick): Promise<string | undefined> {
  if (!isTauri()) return Promise.resolve(undefined);
  const { left, top, width, height } = event.currentTarget.getBoundingClientRect();
  const rect = { left, top, width, height };
  const held: ButtonClick = {
    detail: event.detail, clientX: event.clientX, clientY: event.clientY, currentTarget: { getBoundingClientRect: () => rect },
  };
  const needed = proofNeeded || about.kind === 'computer_use_step';
  if (signer) void refreshProofNeeded(); // for the next press
  if (!signer || !needed) return pressedByHuman(action, held);
  return tauriDesktop().call('desktop_confirm', {
    fields: { ...about, scope: 'once', ...signer }, click: { detail: held.detail, x: held.clientX, y: held.clientY, rect },
  }).then(signed => signed.proof, (problem: unknown) => {
    if (problem === desktopConfirmNotPaired) return pressedByHuman(action, held);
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
