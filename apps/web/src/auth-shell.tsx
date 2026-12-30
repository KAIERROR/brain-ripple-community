import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { SessionUser } from '@brain-ripple/contracts/auth';

import { AgentBrowserBar } from './agent-browser-bar.tsx';
import {
  ApiFailure, desktopSignInText, getSession, onUnauthorized as handleUnauthorized, signIn, signInProblem, signOut,
  takeSignInProvider,
} from './api.ts';
import type { SignInProvider } from './api.ts';
import { SignInButtons } from './sign-in-buttons.tsx';
import { BrainRippleLogo } from './brand/brain-ripple-logo.tsx';
import { defaultCompanyName } from './company-name.tsx';
import { desktopSignedIn, desktopSignedOut } from './desktop-ipc.tsx';
import { errorMessage } from './home.tsx';
import { setSigner } from './human-press.ts';
import { invitationIn, rememberInvitationLink, takeInvitationLink } from './invitation-link.ts';
import type { MembersApi } from './members-api.ts';
import { AcceptInvite } from './members-views.tsx';
import { draftStore } from './mentions.tsx';
import { forgetNav } from './nav/nav-model.ts';
import type { NavStore } from './nav/nav-model.ts';
import { downloadHash, SignedOut, startHash } from './start-page.tsx';

export const expiredText = '登入已失效，請重新登入。';
export const signOutFailedText = '登出沒有完成，你可能仍是登入狀態；只關閉瀏覽器視窗不會登出。請再按一次登出；如果一直失敗，請在瀏覽器清除這個網站的 Cookie，並聯絡管理員。使用共用電腦時，請開無痕視窗。';

/** What the signed-in workspace may do with the session. */
export interface AuthSession {
  /** A request answered 401: drafts are cleared and the sign-in page shows why. */
  onUnauthorized: () => void;
  /** Sign out on the server, then clear drafts and show the sign-in page. A 401 counts as expired; any other failure
   *  clears drafts and keeps the workspace with a warning (the session may still be valid). */
  signOut: () => Promise<void>;
  onSignedOut: () => void;
}

interface Drafts { clear: () => void; claim: (user: string) => void }

/** Who signs an approval once the session is known (exported for its test): nobody without a person and a workspace. */
export function signAs(session: { id: string } | undefined, tenantId: string | undefined) {
  setSigner(session && tenantId ? { user_id: session.id, tenant_id: tenantId } : undefined);
}

/** The state after a 401 (exported for its test): no user, so the sign-in page shows, with the reason. */
export function expire(drafts: Pick<Drafts, 'clear'>, store?: NavStore) {
  drafts.clear();
  setSigner(undefined);
  forgetNav(store);
  desktopSignedOut();
  return { user: undefined, error: expiredText };
}

/** The state after signing out: no user and no message. */
export function signedOut(drafts: Pick<Drafts, 'clear'>, store?: NavStore) {
  drafts.clear();
  setSigner(undefined);
  forgetNav(store);
  desktopSignedOut();
  return { user: undefined, error: '' };
}

/** The two ways a session ends on the page. Once the person has signed out, a request that was still on its way and is
 *  answered 401 changes nothing: they asked to leave, so the page must not say the session expired. */
export function sessionEnds(drafts: Pick<Drafts, 'clear'>, apply: (next: { user: undefined; error: string }) => void,
  store?: NavStore) {
  let left = false;
  return {
    expired: () => { if (!left) apply(expire(drafts, store)); },
    signedOut: () => {
      left = true;
      apply(signedOut(drafts, store));
    },
  };
}

export function signInHere(provider?: SignInProvider) {
  const { pathname, search, hash } = window.location;
  // A refused sign-in came back with ?error=…: the next one must not carry that along.
  const query = new URLSearchParams(search);
  query.delete('error');
  query.delete('error_description');
  // The start and download pages are not pages of the workspace: after signing in the app opens as at its bare address.
  const inside = hash === startHash || hash === downloadHash ? '' : hash;
  return signIn(pathname + (query.size ? '?' + query.toString() : '') + inside, provider);
}

export function forgetPage() {
  window.history.replaceState(null, '', window.location.pathname + window.location.search);
}

/** A sign-out that failed (exported for its test): 401 means the session is already gone (api.ts has called
 *  onUnauthorized), but the person did ask to leave, so the page goes from the address as after any sign-out; anything
 *  else clears drafts and stays signed in, warning that the session may still be valid. */
export function signOutFailed(problem: unknown, drafts: Pick<Drafts, 'clear'>): 'expired' | 'still-signed-in' {
  if (problem instanceof ApiFailure && problem.status === 401) {
    forgetPage();
    return 'expired';
  }
  drafts.clear();
  desktopSignedOut();
  return 'still-signed-in';
}

/** Shown over the workspace after a failed sign-out; 「再試一次」 signs out again. */
export function SignOutFailed({ busy, onRetry }: { busy: boolean; onRetry: () => void }) {
  return (
    <div className="signout-failed" role="alert">
      <p>{signOutFailedText}</p>
      <button type="button" className="primary" disabled={busy} onClick={onRetry}>再試一次</button>
    </div>
  );
}

export const signInFailedText = `登入未完成。請確認帳號已獲准加入 ${defaultCompanyName}。`;
export const githubSignInFailedText = signInFailedText
  + 'GitHub 的公開 email 要和收到邀請的 email 相同且已驗證（或把 email 設成不公開）。';

export function signInFailedFor(provider: SignInProvider | undefined) {
  return provider === 'github' ? githubSignInFailedText : signInFailedText;
}

export const withoutWorkspaceText = `這個帳號還沒加入 ${defaultCompanyName} 工作區。收到邀請的話，請在瀏覽器打開邀請連結，按「接受邀請」，再回來登入。`;

export function SignInPage({ error, busy, onSignIn, notice = '', withoutWorkspace = false, onSignOut }: {
  error: string; busy: boolean; onSignIn: (provider: SignInProvider) => void; notice?: string; withoutWorkspace?: boolean;
  onSignOut?: () => void;
}) {
  return (
    <main className="signin">
      <section className="signin-card">
        <BrainRippleLogo className="signin-logo" />
        <h1>{`登入 ${defaultCompanyName} 工作區`}</h1>
        <SignInButtons busy={busy} onSignIn={onSignIn} />
        {withoutWorkspace && !notice && <p>{withoutWorkspaceText}</p>}
        {withoutWorkspace && onSignOut && <button type="button" disabled={busy} onClick={onSignOut}>登出</button>}
        {notice && <p role="status">{notice}</p>}
        {error && <p role="alert">{error}</p>}
      </section>
    </main>
  );
}

/** Claims the drafts for this user before the workspace (and any composer) renders. */
function SignedIn({ user, drafts, children }: { user: SessionUser; drafts: Drafts; children: ReactNode }) {
  // One tenant per session today; a tenant switch goes through sign-out, which clears them as well.
  useState(() => { drafts.claim(user.id); });
  return children;
}

export function AuthShell({ inviteApi, drafts = draftStore, children }: {
  /** The members API for accepting an invitation (before anyone is signed in). */
  inviteApi: () => MembersApi;
  drafts?: Drafts;
  children: (user: SessionUser, session: AuthSession) => ReactNode;
}) {
  const [user, setUser] = useState<SessionUser>();
  const [signedIn, setSignedIn] = useState(false);
  const [invitation] = useState(() => {
    const opened = invitationIn(window.location.pathname);
    if (opened) rememberInvitationLink(window.location.pathname);
    return opened;
  });
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [again, setAgain] = useState(false);
  const [signOutWarning, setSignOutWarning] = useState(false);
  const [retrying, setRetrying] = useState(false);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const { user: session, signedIn: hasSession, tenantId } = await getSession();
        if (!active) return;
        // Signed in on the home page with an invitation still pending in this tab: go on to it once.
        const kept = !invitation && !session && hasSession ? takeInvitationLink() : undefined;
        if (kept) {
          window.location.replace('/invite/' + encodeURIComponent(kept));
          return;
        }
        setSignedIn(hasSession);
        signAs(session, tenantId);
        // Whose the Agent's browser is. A session that ended while no page was open ends it here.
        if (session && tenantId) desktopSignedIn({ user_id: session.id, tenant_id: tenantId });
        else desktopSignedOut();
        setUser(session);
        const callbackError = new URLSearchParams(window.location.search).get('error');
        if (callbackError && !session) {
          setError(signInFailedFor(takeSignInProvider()));
          window.history.replaceState(null, '', window.location.pathname + window.location.hash);
        }
      } catch (problem) {
        if (active) setError(errorMessage(problem));
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => { active = false; };
  }, [invitation]);

  const apply = useCallback((next: { user: undefined; error: string }) => {
    setUser(next.user);
    // The session is over: without this the sign-in page takes the person for one who has not joined a workspace.
    setSignedIn(false);
    setError(next.error);
    setSignOutWarning(false);
  }, []);
  // No forgetPage() here: an expired session keeps the address, so signing in again comes back to the same page.
  const [ends] = useState(() => sessionEnds(drafts, apply));
  const onUnauthorized = ends.expired;
  // Registered only while someone is signed in, so the sign-in and invitation pages never react to a 401.
  useEffect(() => user ? handleUnauthorized(onUnauthorized) : undefined, [user, onUnauthorized]);
  const ended = useCallback(() => {
    ends.signedOut();
    forgetPage();
  }, [ends]);
  const leave = useCallback(() => signOut().then(ended, (problem: unknown) => {
    if (signOutFailed(problem, drafts) === 'expired') onUnauthorized();
    else setSignOutWarning(true);
  }), [ended, drafts, onUnauthorized]);
  const retry = useCallback(() => {
    setRetrying(true);
    void leave().finally(() => { setRetrying(false); });
  }, [leave]);

  if (loading) return <main className="signin"><div className="signin-card" role="status">正在載入工作區…</div></main>;

  if (invitation) {
    return <AcceptInvite invitationId={invitation} signedIn={signedIn} api={inviteApi()}
      onJoined={() => { takeInvitationLink(); window.location.replace('/'); }} />;
  }

  if (!user) {
    const signOutHere = () => {
      setBusy(true);
      setError('');
      setNotice('');
      const gone = () => {
        setSignedIn(false);
        forgetPage();
      };
      // 401: that session had already ended, which is what was asked.
      signOut().then(gone, (problem: unknown) => {
        if (problem instanceof ApiFailure && problem.status === 401) gone();
        else setError('登出沒有完成，請再試一次。');
      }).finally(() => { setBusy(false); });
    };
    const start = (provider: SignInProvider) => {
      // The message goes away while signing in again, but the page stays the one it was read on.
      if (error || notice) setAgain(true);
      setBusy(true);
      setError('');
      setNotice('');
      signInHere(provider).then((way) => {
        if (way === 'browser') { setNotice(desktopSignInText); setBusy(false); }
      }, (problem: unknown) => { setError(signInProblem(problem)); setBusy(false); });
    };
    return <SignedOut said={Boolean(error || notice) || again || signedIn} busy={busy} onSignIn={start}>
      <SignInPage error={error} busy={busy} notice={notice} withoutWorkspace={signedIn} onSignOut={signOutHere} onSignIn={start} />
    </SignedOut>;
  }

  return <>
    <div className="page-notices">
      {signOutWarning && <SignOutFailed busy={retrying} onRetry={retry} />}
      <AgentBrowserBar />
    </div>
    <SignedIn key={user.id} user={user} drafts={drafts}>{children(user, { onUnauthorized, onSignedOut: ended, signOut: leave })}</SignedIn>
  </>;
}

