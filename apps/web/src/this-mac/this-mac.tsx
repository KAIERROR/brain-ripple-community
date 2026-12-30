// 設定 ›「這台 Mac」 (design 共通): the settings that live on this Mac only. Inside the desktop app (or the FAKE
// preview) four tabs; in an ordinary browser only 「請在桌面 App 設定」. The desktop app shows the product from the
// server's site, and the app answers the Computer Use commands only on its own page, so there the Computer Use tab
// can show the pairing note and the server's 「這次對話都允許」 list, which can still be taken back from there.
import { desktopOnlyText } from '@brain-ripple/contracts/desktop';
import { isTauri } from '@tauri-apps/api/core';
import { useState } from 'react';

import { isDesktopHome } from '../desktop-home.tsx';
import { useLoad } from '../hooks/use-resource.ts';
import { ComputerUseSettings, GrantList, PairingRepairNote, usePairingRepair } from './computer-use.tsx';
import { currentDesktop } from './desktop-api.ts';
import type { DesktopApi } from './desktop-api.ts';
import { ExtensionSettings } from './extensions.tsx';
import { FolderSettings } from './folders.tsx';
import { currentGrants, revokeThenReload } from './grants-api.ts';
import type { Grant, GrantsApi } from './grants-api.ts';
import { currentMcp } from './mcp-switch.ts';
import { WorkLimitsSettings } from './work-limits.tsx';

const tabs = [
  { key: 'folders', label: '授權資料夾' },
  { key: 'computer', label: '讓 AI 操作電腦' },
  { key: 'extensions', label: '擴充工具（進階）' },
  { key: 'limits', label: '長時間工作' },
] as const;
type Tab = (typeof tabs)[number]['key'];

export const serverPageComputerUseText = '這個頁面是伺服器的網頁，不能改「讓 AI 操作電腦」的設定。';

/** Inside the desktop app, but on the server's site rather than the app's own page. */
export const serverPageInApp = () => isTauri() && !isDesktopHome();

const said = (problem: unknown) => problem instanceof Error ? problem.message : '沒有完成，請再試一次。';

/** The Computer Use tab on the server's site can read pairing status and the server's grants. */
function ServerPageComputerUse({ desktop, grants }: { desktop: DesktopApi; grants: GrantsApi }) {
  const [items, setItems] = useState<Grant[]>();
  const [error, setError] = useState('');
  const [revoking, setRevoking] = useState(false);
  const repairNeeded = usePairingRepair(desktop);
  useLoad('grants', () => grants.list(), setItems, problem => { setError(said(problem)); });

  async function revoke(id: string) {
    setError('');
    setRevoking(true);
    const result = await revokeThenReload(grants, id);
    setRevoking(false);
    setError(result.error);
    if (result.items) setItems(result.items);
  }

  return (
    <section aria-label="讓 AI 操作電腦和瀏覽器" className="this-mac-section">
      <p className="muted">{serverPageComputerUseText}</p>
      <PairingRepairNote needed={repairNeeded} />
      <GrantList items={items} error={error} busy={revoking} onRevoke={id => { void revoke(id); }} />
    </section>
  );
}

export function ThisMacSettings({ desktop: given, grants: givenGrants, serverPage: givenServerPage, firstTab = 'folders' }: {
  desktop?: DesktopApi | undefined; grants?: GrantsApi | undefined; serverPage?: boolean | undefined; firstTab?: Tab | undefined;
}) {
  const [desktop] = useState(() => given ?? currentDesktop());
  const [grants] = useState(() => givenGrants ?? currentGrants());
  const [mcp] = useState(currentMcp);
  const [serverPage] = useState(() => givenServerPage ?? serverPageInApp());
  const [tab, setTab] = useState<Tab>(firstTab);
  return (
    <section aria-label="這台 Mac" className="this-mac">
      <h2>這台 Mac</h2>
      {!desktop ? <p className="muted">{desktopOnlyText}。這些設定只存在你的電腦上，由那台電腦執行。</p> : (
        <>
          <p className="muted">只存在這台電腦、只給你自己在這個工作區用。伺服器看得到狀態，但不能替你放寬。</p>
          <nav className="dm-tabs" aria-label="這台 Mac 的設定">
            {tabs.map(item => (
              <button key={item.key} type="button" aria-current={tab === item.key ? 'page' : undefined}
                onClick={() => { setTab(item.key); }}>{item.label}</button>
            ))}
          </nav>
          {tab === 'folders' && <FolderSettings desktop={desktop} />}
          {tab === 'computer' && (serverPage ? <ServerPageComputerUse desktop={desktop} grants={grants} />
            : <ComputerUseSettings desktop={desktop} grants={grants} />)}
          {tab === 'extensions' && <ExtensionSettings desktop={desktop} server={mcp} />}
          {tab === 'limits' && <WorkLimitsSettings desktop={desktop} />}
        </>
      )}
    </section>
  );
}

