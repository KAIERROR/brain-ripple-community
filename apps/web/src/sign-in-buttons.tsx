import type { SignInProvider } from './api.ts';

export function SignInButtons({ busy, onSignIn }: { busy: boolean; onSignIn: (provider: SignInProvider) => void }) {
  return (
    <div className="signin-providers">
      <button className="primary" disabled={busy} onClick={() => { onSignIn('google'); }}>用 Google 帳號登入</button>
      <button className="primary" disabled={busy} onClick={() => { onSignIn('github'); }}>用 GitHub 帳號登入</button>
    </div>
  );
}
