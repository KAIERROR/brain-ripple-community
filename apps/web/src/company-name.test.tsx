// The company's name above the sidebar and 「更多」, and on the sign-in page. FAKE data only.
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';
import { expect, test } from 'vitest';

import { githubSignInFailedText, signInFailedText, SignInPage, withoutWorkspaceText } from './auth-shell.tsx';
import { defaultPins } from './nav/nav-model.ts';
import { MoreList } from './nav/rail.tsx';
import { Sidebar } from './sidebar.tsx';
import { StartPage } from './start-page.tsx';
import { WorkspaceNamesContext } from './takeover-note.tsx';

const nothing = () => { /* Rendering only. */ };
const named = (company: string | undefined, children: ReactNode) => renderToStaticMarkup(
  <WorkspaceNamesContext value={{ member: () => undefined, channel: () => undefined, company }}>{children}</WorkspaceNamesContext>);
const sidebar = <Sidebar route={{ view: 'home' }} section="chat" me="usr_alice" channels={[]} dms={[]} members={new Map()} unread={new Map()}
  companyAgents={[]} onNavigate={nothing} />;
const more = <MoreList pins={defaultPins} section="home" view="home" counts={{}} onOpen={nothing} onPage={nothing} onPins={nothing} onJump={nothing} />;
const org = (name: string) => `<div class="org">${name}</div>`;

test('the sidebar shows the name the server told', () => {
  expect(named('測試公司', sidebar)).toContain(org('測試公司'));
  expect(named('測試公司', sidebar)).not.toContain('Bell Tech');
});

test('the 更多 list shows the name the server told', () => {
  expect(named('測試公司', more)).toContain(org('測試公司'));
  expect(named('測試公司', more)).not.toContain('Bell Tech');
});

test('the company of today looks as before, also while its name is not known or is blank', () => {
  for (const company of ['Bell Tech', undefined, '', '  ']) {
    expect(named(company, sidebar)).toContain(org('Bell Tech'));
    expect(named(company, more)).toContain(org('Bell Tech'));
  }
});

test('the sign-in page keeps its words: nobody is signed in, so no company has been told', () => {
  const html = renderToStaticMarkup(<SignInPage error="" busy={false} onSignIn={nothing} />);
  expect(html).toContain('<h1>登入 Bell Tech 工作區</h1>');
  expect(signInFailedText).toBe('登入未完成。請確認帳號已獲准加入 Bell Tech。');
  expect(githubSignInFailedText.startsWith(signInFailedText)).toBe(true);
  expect(withoutWorkspaceText).toBe('這個帳號還沒加入 Bell Tech 工作區。收到邀請的話，請在瀏覽器打開邀請連結，按「接受邀請」，再回來登入。');
});

test('the start page names the same company above its sign-in buttons', () => {
  for (const mac of [true, false]) {
    expect(renderToStaticMarkup(<StartPage mac={mac} busy={false} onSignIn={nothing} />))
      .toContain('<h2 id="start-sign-in">登入 Bell Tech 工作區</h2>');
  }
});
