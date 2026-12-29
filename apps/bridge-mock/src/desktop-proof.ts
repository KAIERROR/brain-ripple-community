import { createPublicKey, verify } from 'node:crypto';

import { desktopProof, desktopProofFields, desktopProofMessage } from '@brain-ripple/contracts/desktop';
import type { BridgeStdinIdentity, DesktopProofFields } from '@brain-ripple/contracts/desktop';

/** True only for an Ed25519 signature (base64url, 86 characters) by this desktop public key over `message`. */
export function desktopSigned(publicKey: string, message: string, signature: unknown) {
  if (!desktopProof.safeParse(signature).success) return false;
  try {
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' });
    return verify(null, Buffer.from(message), key, Buffer.from(String(signature), 'base64url'));
  } catch {
    return false;
  }
}

/** True only for a proof the desktop key made over exactly these fields. */
export function desktopProofValid(publicKey: string, fields: DesktopProofFields, proof: string | undefined) {
  return desktopProofFields.safeParse(fields).success && desktopSigned(publicKey, desktopProofMessage(fields), proof);
}

/** The card this Bridge is waiting for, as the service named it when it made the card (eventsResponse.results). */
export interface AwaitedCard { approval_id: string; issued_at: string }

/** An approve of the awaited Computer Use card, with a valid proof for its scope. */
export function computerUseApproved(identity: BridgeStdinIdentity, card: AwaitedCard, entry: {
  decision: string; scope?: 'once' | 'conversation_app' | undefined; desktop_proof?: string | undefined;
}) {
  if (entry.decision !== 'approve') return false;
  return desktopProofValid(identity.desktop_public_key, {
    kind: 'computer_use_step', id: card.approval_id, answer: 'approve', scope: entry.scope ?? 'once',
    bridge_id: identity.bridge_id, tenant_id: identity.tenant_id, user_id: identity.user_id, issued_at: card.issued_at,
  }, entry.desktop_proof);
}

