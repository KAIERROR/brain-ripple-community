import { createPublicKey, verify } from 'node:crypto';
import { desktopKey, desktopProof, desktopProofFields, desktopProofMessage, type DesktopProofFields } from '@brain-ripple/contracts/desktop';

/** SubjectPublicKeyInfo header of an Ed25519 key (RFC 8410); the 32 raw bytes follow. */
const spkiHeader = Buffer.from('302a300506032b6570032100', 'hex');

/** False for a missing or malformed key or proof, and for a signature over any other message. Never throws. */
export function desktopProofValid(key: string | null | undefined, fields: DesktopProofFields, proof: string | undefined): boolean {
  if (!desktopKey.safeParse(key).success || !desktopProof.safeParse(proof).success) return false;
  const message = desktopProofFields.safeParse(fields);
  if (!message.success) return false;
  try {
    const publicKey = createPublicKey({ key: Buffer.concat([spkiHeader, Buffer.from(String(key), 'base64url')]), format: 'der', type: 'spki' });
    return verify(null, Buffer.from(desktopProofMessage(message.data)), publicKey, Buffer.from(String(proof), 'base64url'));
  } catch {
    return false;
  }
}
