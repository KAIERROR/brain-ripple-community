import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { joinNoticeAccept, joinNoticePaths, joinNoticeVersion, joinNoticeView } from '@brain-ripple/contracts/auth';
import type { JoinNotice } from '@brain-ripple/contracts/auth';

import { ApiFailure, noticeRequired, request } from './api.ts';
import { noticeDraftLabel, noticeIntro, noticePoints, noticeTitle } from './join-notice-text.ts';

export interface NoticeApi {
  get(): Promise<JoinNotice>;
  accept(version: string): Promise<JoinNotice>;
}

const messages = { 409: '告知內容已更新，請重新閱讀後再按「我已了解」。' };
export const httpNoticeApi: NoticeApi = {
  async get() { return joinNoticeView.parse(await request(joinNoticePaths.notice, undefined, 'GET', messages)); },
  async accept(version) {
    return joinNoticeView.parse(await request(joinNoticePaths.accept, joinNoticeAccept.parse({ version }), 'POST', messages));
  },
};


export function NoticeText() {
  return (
    <>
      <p className="warn" role="note">{noticeDraftLabel}</p>
      <p>{noticeIntro}</p>
      <ol className="notice-points">
        {noticePoints.map(point => <li key={point.title}><strong>{point.title}</strong>：{point.body}</li>)}
      </ol>
    </>
  );
}

export function noticeFailure(problem: unknown, fallback: string): string | undefined {
  if (problem instanceof ApiFailure && problem.status === 401) return undefined;
  return problem instanceof ApiFailure ? problem.message : fallback;
}

export function JoinNoticeGate({ api, onSignOut, children }: { api: NoticeApi; onSignOut: () => void; children: ReactNode }) {
  const [notice, setNotice] = useState<JoinNotice>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    // A 409's message stays up while the new text loads.
    api.get().then(value => { if (active) setNotice(value); },
      (problem: unknown) => {
        if (!active) return;
        const text = noticeFailure(problem, '目前無法載入告知內容，請稍後再試。');
        if (text !== undefined) setError(text);
      });
    return () => { active = false; };
  }, [api, attempt]);
  // A write refused with NOTICE_REQUIRED (the text changed while the workspace was open): back to the notice.
  useEffect(() => {
    const required = () => { setNotice(undefined); setAttempt(value => value + 1); };
    noticeRequired.addEventListener('required', required);
    return () => { noticeRequired.removeEventListener('required', required); };
  }, []);

  if (notice?.accepted) return <>{children}</>;
  return (
    <main className="signin">
      <section className="signin-card join-notice" aria-labelledby="join-notice-heading">
        <h1 id="join-notice-heading">{noticeTitle}</h1>
        {!notice && !error && <p role="status">正在載入告知內容…</p>}
        {notice && <NoticeText />}
        {error && <p className="error" role="alert">{error}</p>}
        <div className="actions">
          {notice && <button type="button" className="primary" disabled={busy} onClick={() => {
            setBusy(true);
            setError('');
            api.accept(notice.version).then(setNotice, (problem: unknown) => {
              const text = noticeFailure(problem, '目前無法完成，請稍後再試。');
              if (text === undefined) return;
              setError(text);
              // 409: the text changed while this page was open; load the new one.
              if (problem instanceof ApiFailure && problem.status === 409) setAttempt(value => value + 1);
            }).finally(() => { setBusy(false); });
          }}>我已了解</button>}
          {!notice && error && <button type="button" onClick={() => { setError(''); setAttempt(value => value + 1); }}>再試一次</button>}
          <button type="button" className="outline" onClick={onSignOut}>登出</button>
        </div>
      </section>
    </main>
  );
}

/** Settings: the notice can be read again at any time, with when it was accepted. */
export function NoticeSettings({ api }: { api: NoticeApi }) {
  const [notice, setNotice] = useState<JoinNotice>();
  useEffect(() => {
    let active = true;
    api.get().then(value => { if (active) setNotice(value); }, () => { /* the text below still shows */ });
    return () => { active = false; };
  }, [api]);
  return (
    <section className="content settings join-notice-settings" aria-labelledby="notice-settings-heading">
      <h2 id="notice-settings-heading">加入時的告知</h2>
      {notice?.accepted_at && <p className="muted">你在 {new Date(notice.accepted_at).toLocaleString('zh-TW')} 按了「我已了解」（版本 {notice.version}）。</p>}
      <details>
        <summary>看告知內容</summary>
        <NoticeText />
      </details>
    </section>
  );
}

/** FAKE DATA (VITE_CHAT_MOCK=1): the preview treats the notice as already read; the settings page still shows it. */
export const acceptedNoticeApi: NoticeApi = {
  get: () => Promise.resolve({ version: joinNoticeVersion, accepted: true, accepted_at: null }),
  accept: () => Promise.resolve({ version: joinNoticeVersion, accepted: true, accepted_at: null }),
};
