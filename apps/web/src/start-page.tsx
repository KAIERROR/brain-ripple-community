import { useRef, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { isTauri } from '@tauri-apps/api/core';

import type { SignInProvider } from './api.ts';
import { BrainRippleLogo } from './brand/brain-ripple-logo.tsx';
import { defaultCompanyName } from './company-name.tsx';
import { SignInButtons } from './sign-in-buttons.tsx';

export const startHash = '#/';
export const downloadHash = '#/download';

const invitedText = '要有邀請才能加入。還沒收到的話，請向公司的管理員要邀請連結。';
const googleOnlyText = 'App 目前只支援 Google 登入。';
const notOpenYetText = 'Mac App 還沒開放下載。可以先用網頁版。';

export type SignedOutView = 'sign-in' | 'start' | 'download';

/** What someone who is not signed in sees. The desktop app, a page that has something to say (a refused or expired
 *  sign-in) and an address inside the workspace all keep the plain sign-in page. */
export function signedOutView({ desktop, said, hash }: { desktop: boolean; said: boolean; hash: string }): SignedOutView {
  if (desktop || said) return 'sign-in';
  if (hash === downloadHash) return 'download';
  return hash === '' || hash === startHash ? 'start' : 'sign-in';
}

/** Whether this browser runs on a Mac. An iPhone says "like Mac OS X", and an iPad calls itself a Macintosh but has a
 *  touch screen, which no Mac has. A browser does not tell an Apple silicon Mac from an Intel one. */
export function runsOnMac({ userAgent, maxTouchPoints = 0 }: { userAgent: string; maxTouchPoints?: number }) {
  return userAgent.includes('Macintosh') && maxTouchPoints < 2;
}

function subscribe(changed: () => void) {
  window.addEventListener('hashchange', changed);
  return () => { window.removeEventListener('hashchange', changed); };
}
const hashNow = () => window.location.hash;

export function SignedOut({ said, busy, onSignIn, children }: {
  /** The sign-in page has a message to show, or the person is signed in without a workspace. */
  said: boolean; busy: boolean; onSignIn: (provider: SignInProvider) => void;
  /** The plain sign-in page. */
  children: ReactNode;
}) {
  const hash = useSyncExternalStore(subscribe, hashNow, hashNow);
  const view = signedOutView({ desktop: isTauri(), said, hash });
  if (view === 'start') return <StartPage mac={runsOnMac(navigator)} busy={busy} onSignIn={onSignIn} />;
  if (view === 'download') return <DownloadPage mac={runsOnMac(navigator)} />;
  return children;
}

export function StartPage({ mac, busy, onSignIn }: {
  mac: boolean; busy: boolean; onSignIn: (provider: SignInProvider) => void;
}) {
  const signIn = useRef<HTMLDivElement>(null);
  const app = (
    <section key="app" className="start-way" aria-labelledby="start-app">
      <h2 id="start-app">有 Apple 晶片的 Mac</h2>
      <p>下載 Mac App，AI 在你自己的 Mac 上替你做事，用你的 Claude 或 Codex 帳號，費用算在你的帳上。需要 Apple 晶片、macOS 13.3 以上。</p>
      <a className="start-link" href={downloadHash}>下載 Mac App</a>
      <p>{googleOnlyText}</p>
      <p>{notOpenYetText}</p>
    </section>
  );
  const web = (
    <section key="web" className="start-way" aria-labelledby="start-web">
      <h2 id="start-web">沒有 Apple 晶片的 Mac</h2>
      <p>Windows、手機、Intel Mac 可以用網頁版：聊天、看檔案、查知識庫、做一般核准。AI 不能替你做事。</p>
      <button type="button" onClick={() => { signIn.current?.querySelector('button')?.focus(); }}>用網頁版登入</button>
      <p>只有 GitHub 帳號的話，目前只能用網頁版，AI 不能替你做事。</p>
    </section>
  );
  return (
    <main className="start">
      <header className="start-intro">
        <h1><BrainRippleLogo className="signin-logo" /></h1>
        <p>和同事在同一個工作區聊天、放檔案、查知識庫，讓 AI Agent 幫你做事。</p>
      </header>
      <section className="signin-card" aria-labelledby="start-sign-in">
        <h2 id="start-sign-in">{`登入 ${defaultCompanyName} 工作區`}</h2>
        <div ref={signIn}><SignInButtons busy={busy} onSignIn={onSignIn} /></div>
        <p>{invitedText}</p>
      </section>
      <div className="start-ways">{mac ? [app, web] : [web, app]}</div>
    </main>
  );
}

/** There is no installer to offer yet, so this page has no download button, version or checksum. */
export function DownloadPage({ mac }: { mac: boolean }) {
  return (
    <main className="start download">
      <a className="start-home" href={startHash}><BrainRippleLogo className="signin-logo" /></a>
      <h1>下載 Brain Ripple Mac App</h1>
      <p>只支援 Apple 晶片的 Mac，macOS 13.3 以上。Intel Mac、Windows、手機不能安裝。</p>
      {mac ? (
        <>
          <p>按螢幕左上角的蘋果圖示，選「關於這台 Mac」。「晶片」寫著 Apple，macOS 版本是 13.3 以上，就可以。</p>
          <p>{googleOnlyText}</p>
          <p className="download-state">{notOpenYetText}</p>
        </>
      ) : (
        <p className="download-state">這台裝置不能安裝 Mac App。你可以用網頁版聊天、看檔案、查知識庫、做一般核准。要 AI 替你做事，需要你自己有一台 Apple 晶片的 Mac。</p>
      )}
      <a className="start-link" href={startHash}>用網頁版登入</a>
      <p>{invitedText}</p>
    </main>
  );
}

