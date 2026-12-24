import { useCallback, useEffect, useState } from 'react';

import { driveApiPaths, driveLinkStart, driveOffMessage, driveStatus, googleAccessPage } from '@brain-ripple/contracts/drive';
import type { DriveStatus } from '@brain-ripple/contracts/drive';

import { request } from './api.ts';

export const driveLinkMessages = {
  503: '此環境尚未設定 Google 登入，無法連結 Google Drive。',
  409: '你是用 GitHub 登入的；Google Drive 只能連結到用 Google 登入的帳號。',
  404: driveOffMessage,
} as const;

/** The way out that is always there: the person ends the grant on Google's own page. */
export function GoogleAccessLink() {
  return <a href={googleAccessPage} target="_blank" rel="noreferrer">Google 帳號的存取權頁面</a>;
}

/** True when Google confirmed that the grant ended; false when it is only deleted here. */
export async function unlinkDrive() {
  return await request(driveApiPaths.link, undefined, 'DELETE') === null;
}

export function DriveUnconfirmed() {
  return <p role="alert" className="warn">這邊已刪除，Google 那邊沒有確認。請到 <GoogleAccessLink /> 移除 Brain Ripple 的存取權。</p>;
}

/** Starts Google's consent for the person's own Drive and goes there. */
export async function linkDrive(go = (url: string) => { window.location.assign(url); }) {
  const start = driveLinkStart.parse(await request(driveApiPaths.link, { return_to: '/#/settings' }, 'POST', driveLinkMessages));
  go(start.url);
}

export function DriveCard({ status, busy, onLink, onUnlink }: {
  status: DriveStatus | undefined; busy: boolean; onLink: () => void; onUnlink: () => void;
}) {
  return (
    <li>
      <div>
        <strong>Google Drive</strong>
        {!status && <p>正在檢查…</p>}
        {status?.disabled && status.linked && <p>{driveOffMessage}你之前的連結還在，Agent 不會讀你的 Drive。可以在這裡中斷連結。</p>}
        {status && !status.available && !status.disabled && <p>此環境尚未設定 Google 登入，無法連結。</p>}
        {status?.available && !status.linked && <p>尚未連結。連結後，私訊 Agent 時可以查你自己 Drive 裡的檔案（唯讀）。</p>}
        {status?.linked && !status.disabled && <p>已連結（唯讀）。只有私訊 Agent 時會使用；頻道裡的 Agent 不會讀你的 Drive。</p>}
      </div>
      {status?.available && !status.linked &&
        <button type="button" className="primary" disabled={busy} onClick={onLink}>連結 Google Drive</button>}
      {status?.linked && <button type="button" className="danger" disabled={busy} onClick={onUnlink}>中斷連結</button>}
    </li>
  );
}

export function DriveSettings() {
  const [status, setStatus] = useState<DriveStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [unconfirmed, setUnconfirmed] = useState(false);
  const refresh = useCallback(async () => {
    setStatus(driveStatus.parse(await request(driveApiPaths.status)));
  }, []);
  useEffect(() => {
    let active = true;
    request(driveApiPaths.status).then(
      (value) => { if (active) setStatus(driveStatus.parse(value)); },
      () => { if (active) setError('無法讀取 Google Drive 連結狀態。'); },
    );
    return () => { active = false; };
  }, []);
  const act = (work: () => Promise<void>) => {
    setBusy(true);
    setError('');
    setUnconfirmed(false);
    work().catch((problem: unknown) => {
      setError(problem instanceof Error ? problem.message : '操作失敗，請再試一次。');
    }).finally(() => { setBusy(false); });
  };
  // Not in use here and no link stored: there is nothing to show, except an end that Google did not confirm.
  const nothing = status?.disabled && !status.linked;
  if (nothing && !unconfirmed) return null;
  return (
    <section aria-labelledby="drive-connection">
      <h2 id="drive-connection">連結 Google Drive</h2>
      {error && <p role="alert" className="error">{error}</p>}
      {unconfirmed && <DriveUnconfirmed />}
      {!nothing && <ul className="card-list">
        <DriveCard status={status} busy={busy}
          onLink={() => { act(() => linkDrive()); }}
          onUnlink={() => { act(async () => { setUnconfirmed(!await unlinkDrive()); await refresh(); }); }} />
      </ul>}
    </section>
  );
}
