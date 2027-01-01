import { getSessionCookie } from 'better-auth/cookies';

/**
 * Whether the request carries a session cookie of ours, under its plain name or the __Secure- one that https uses. It says
 * nothing about the session: only resolveSession knows whether the cookie signs anybody in.
 */
export function hasSessionCookie(headers: Headers): boolean {
  return getSessionCookie(headers) !== null;
}

