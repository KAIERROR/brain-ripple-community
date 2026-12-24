// The 401 path (auth-shell.tsx): every draft is cleared and the sign-in page comes back, saying why.
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';

import { takeoverPath } from '@brain-ripple/contracts/a2a';
import { kbApiPaths } from '@brain-ripple/contracts/kb';

import { httpAgentsApi } from './agents-api.ts';
import { ApiFailure, onUnauthorized } from './api.ts';
import {
  AuthShell, expire, expiredText, sessionEnds, signAs, SignInPage, signedOut, SignOutFailed, signOutFailed,
  signOutFailedText, withoutWorkspaceText,
} from './auth-shell.tsx';
import { readFolded } from './agent-list.tsx';
import { httpChatApi } from './chat-api.ts';
import { signedInAs } from './human-press.ts';
import { httpKbSetupApi } from './kb-setup-api.ts';
import { draftStore } from './mentions.tsx';
import { foldedKey } from './nav/nav-model.ts';

/** A browser's localStorage holding the last person's sidebar (nav-model.ts) and something else that is not ours. */
function navStore() {
  const data = new Map([['br-nav-pins', '["files"]'], ['br-nav-clicks', '{"agents":3}'], ['other', 'kept']]);
  return { data, getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); } };
}

test('a 401 clears the drafts and sends the user back to sign in with the reason', () => {
  draftStore.claim('usr_alice');
  draftStore.set('dm:agt_x', '還沒送出的草稿');
  const state = expire(draftStore);
  expect(draftStore.get('dm:agt_x')).toBe('');
  expect(state).toEqual({ user: undefined, error: expiredText });
  const page = renderToStaticMarkup(<SignInPage error={state.error} busy={false} onSignIn={vi.fn()} />);
  expect(page).toContain('用 Google 帳號登入');
  expect(page).toContain('登入已失效，請重新登入。');
});

test('a session that expired while reading the notices (「看全部」) leaves the workspace like any other 401', async () => {
  draftStore.claim('usr_alice');
  draftStore.set('dm:agt_x', '還沒送出的草稿');
  const fetched = vi.fn<typeof fetch>(() => Promise.resolve(new Response('{}', { status: 401 })));
  vi.stubGlobal('fetch', fetched);
  let state: ReturnType<typeof expire> | undefined;
  const off = onUnauthorized(() => { state = expire(draftStore); });
  try {
    const problem = await (httpAgentsApi.notifications?.() ?? Promise.resolve()).then(() => undefined, (error: unknown) => error);
    expect(fetched).toHaveBeenCalledOnce();
    expect(fetched.mock.calls[0]?.[0]).toBe('/api/notifications');
    expect(fetched.mock.calls[0]?.[1]?.method).toBe('GET');
    expect((problem as ApiFailure).message).toBe(expiredText);
    expect(state).toEqual({ user: undefined, error: expiredText });
    expect(draftStore.get('dm:agt_x')).toBe('');
  } finally {
    off();
    vi.unstubAllGlobals();
  }
});

test('a session that expired while taking over a colleague\'s work leaves the workspace, not the take-over refusal', async () => {
  draftStore.claim('usr_alice');
  draftStore.set('dm:agt_x', '還沒送出的草稿');
  const fetched = vi.fn<typeof fetch>(() => Promise.resolve(new Response('{}', { status: 401 })));
  vi.stubGlobal('fetch', fetched);
  let state: ReturnType<typeof expire> | undefined;
  const off = onUnauthorized(() => { state = expire(draftStore); });
  try {
    const problem = await (httpChatApi.takeOver?.('chn_x', 'msg_x') ?? Promise.resolve()).then(() => undefined, (error: unknown) => error);
    expect(fetched).toHaveBeenCalledOnce();
    expect(fetched.mock.calls[0]?.[0]).toBe(takeoverPath('chn_x', 'msg_x'));
    expect(fetched.mock.calls[0]?.[1]?.method).toBe('POST');
    expect((problem as ApiFailure).message).toBe(expiredText);
    expect(state).toEqual({ user: undefined, error: expiredText });
    expect(draftStore.get('dm:agt_x')).toBe('');
  } finally {
    off();
    vi.unstubAllGlobals();
  }
});

test('a session that expired while setting a knowledge folder leaves the workspace, not the folder\'s own message', async () => {
  draftStore.claim('usr_alice');
  draftStore.set('dm:agt_x', '還沒送出的草稿');
  const fetched = vi.fn<typeof fetch>(() => Promise.resolve(new Response('{}', { status: 401 })));
  vi.stubGlobal('fetch', fetched);
  let state: ReturnType<typeof expire> | undefined;
  const off = onUnauthorized(() => { state = expire(draftStore); });
  try {
    const problem = await httpKbSetupApi.setSpace('kbs_x', '公開', {
      kind: 'tenant', classification: null, expect_awaiting: true }).then(() => undefined, (error: unknown) => error);
    expect(fetched).toHaveBeenCalledOnce();
    expect(fetched.mock.calls[0]?.[0]).toBe(kbApiPaths.sourceSpaces('kbs_x'));
    expect(fetched.mock.calls[0]?.[1]?.method).toBe('PUT');
    expect((problem as ApiFailure).message).toBe(expiredText);
    expect(state).toEqual({ user: undefined, error: expiredText });
    expect(draftStore.get('dm:agt_x')).toBe('');
  } finally {
    off();
    vi.unstubAllGlobals();
  }
});

test('signing out clears the drafts and shows the sign-in page without a message', () => {
  const drafts = { clear: vi.fn() };
  expect(signedOut(drafts)).toEqual({ user: undefined, error: '' });
  expect(drafts.clear).toHaveBeenCalledOnce();
  expect(renderToStaticMarkup(<SignInPage error="" busy={false} onSignIn={vi.fn()} />)).not.toContain('role="alert"');
});

test('a request answered 401 after the person signed out does not say the session expired', () => {
  const apply = vi.fn();
  const ends = sessionEnds({ clear: vi.fn() }, apply, navStore());
  ends.signedOut();
  ends.expired();
  expect(apply.mock.calls).toEqual([[{ user: undefined, error: '' }]]);
  // Without a sign-out the reason is still given.
  const other = vi.fn();
  sessionEnds({ clear: vi.fn() }, other, navStore()).expired();
  expect(other.mock.calls).toEqual([[{ user: undefined, error: expiredText }]]);
});

test('approvals are signed as the signed-in person in their workspace, and as nobody after a 401 or a sign-out', () => {
  const alice = { user_id: 'usr_alice', tenant_id: 'tnt_belltech' };
  for (const leave of [expire, signedOut]) {
    signAs({ id: 'usr_alice' }, 'tnt_belltech');
    expect(signedInAs()).toEqual(alice);
    leave({ clear: vi.fn() });
    expect(signedInAs()).toBeUndefined();
  }
  signAs({ id: 'usr_alice' }, 'tnt_belltech');
  signAs({ id: 'usr_bob' }, undefined);
  expect(signedInAs()).toBeUndefined();
  signAs(undefined, 'tnt_belltech');
  expect(signedInAs()).toBeUndefined();
});

test('a 401 and a sign-out also forget the sidebar pins and click counts, so the next person does not see them', () => {
  const expired = navStore();
  expire({ clear: vi.fn() }, expired);
  expect([...expired.data.keys()]).toEqual(['other']);
  const left = navStore();
  signedOut({ clear: vi.fn() }, left);
  expect([...left.data.keys()]).toEqual(['other']);
  // Nothing counts clicks now, but a browser may still hold counts from an older build.
  for (const leave of [expire, signedOut]) {
    const older = navStore();
    older.removeItem('br-nav-pins');
    leave({ clear: vi.fn() }, older);
    expect(older.getItem('br-nav-clicks')).toBeNull();
  }
});

test('a 401 and a sign-out also forget the folded Agent groups, so the next person\'s Agents are not folded away', () => {
  for (const leave of [expire, signedOut]) {
    const store = navStore();
    store.setItem(foldedKey, '["ungrouped","afd_of_the_last_person"]');
    expect(readFolded(store)).toEqual(['ungrouped', 'afd_of_the_last_person']);
    leave({ clear: vi.fn() }, store);
    expect(readFolded(store)).toEqual([]);
    expect([...store.data.keys()]).toEqual(['other']);
  }
});

test('AuthShell shows only the loading state until the session is known, never the workspace', () => {
  vi.stubGlobal('window', { location: { pathname: '/', search: '', hash: '' } });
  const workspace = vi.fn(() => <p>工作區</p>);
  const html = renderToStaticMarkup(<AuthShell inviteApi={vi.fn()}>{workspace}</AuthShell>);
  expect(html).toContain('正在載入工作區…');
  expect(html).not.toContain('工作區</p>');
  expect(workspace).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

test('a sign-out that failed (500 or network) clears the drafts but stays signed in, with a warning and retry', () => {
  draftStore.claim('usr_alice');
  draftStore.set('dm:agt_x', '還沒送出的草稿');
  expect(signOutFailed(new ApiFailure(500), draftStore)).toBe('still-signed-in');
  expect(draftStore.get('dm:agt_x')).toBe('');
  draftStore.set('dm:agt_x', '另一份草稿');
  expect(signOutFailed(new TypeError('Failed to fetch'), draftStore)).toBe('still-signed-in');
  expect(draftStore.get('dm:agt_x')).toBe('');
  const warning = renderToStaticMarkup(<SignOutFailed busy={false} onRetry={vi.fn()} />);
  expect(warning).toContain(signOutFailedText);
  expect(warning).toContain('再試一次');
  expect(warning).not.toContain(expiredText);
});

test('a sign-out answered 401 counts as expired (onUnauthorized clears the drafts), and drops the page from the address', () => {
  const replaceState = vi.fn();
  vi.stubGlobal('window', { location: { pathname: '/', search: '?as=alice', hash: '#/search/q%3Dsecret' }, history: { replaceState } });
  const drafts = { clear: vi.fn() };
  expect(signOutFailed(new ApiFailure(500), drafts)).toBe('still-signed-in');
  expect(replaceState).not.toHaveBeenCalled();
  expect(signOutFailed(new ApiFailure(401), drafts)).toBe('expired');
  expect(replaceState).toHaveBeenCalledWith(null, '', '/?as=alice');
  vi.unstubAllGlobals();
});

test('signed in without a workspace, the sign-in page says to accept the invitation in the browser first and offers 登出', () => {
  const html = renderToStaticMarkup(<SignInPage error="" busy={false} onSignIn={vi.fn()} withoutWorkspace onSignOut={vi.fn()} />);
  expect(html).toContain(withoutWorkspaceText);
  expect(html).toContain('>登出</button>');
  const plain = renderToStaticMarkup(<SignInPage error="" busy={false} onSignIn={vi.fn()} onSignOut={vi.fn()} />);
  expect(plain).not.toContain(withoutWorkspaceText);
  expect(plain).not.toContain('登出');
});
