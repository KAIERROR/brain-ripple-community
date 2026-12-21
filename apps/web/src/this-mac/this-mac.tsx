// 設定 ›「這台 Mac」 (design 共通): the settings that live on this Mac only. Inside the desktop app (or the FAKE
// preview) four tabs; in an ordinary browser only 「請在桌面 App 設定」.
import { desktopOnlyText } from '@brain-ripple/contracts/desktop';
import { useState } from 'react';

import { ComputerUseSettings } from './computer-use.tsx';
import { currentDesktop } from './desktop-api.ts';
import type { DesktopApi } from './desktop-api.ts';
import { ExtensionSettings } from './extensions.tsx';
import { FolderSettings } from './folders.tsx';
import { currentGrants } from './grants-api.ts';
import type { GrantsApi } from './grants-api.ts';
import { currentMcp } from './mcp-switch.ts';
import { WorkLimitsSettings } from './work-limits.tsx';

const tabs = [
  { key: 'folders', label: '授權資料夾' },
  { key: 'computer', label: 'Computer Use' },
  { key: 'extensions', label: 'Skills 與 MCP' },
  { key: 'limits', label: '長時間工作' },
] as const;
type Tab = (typeof tabs)[number]['key'];

export function ThisMacSettings({ desktop: given, grants: givenGrants }: { desktop?: DesktopApi | undefined; grants?: GrantsApi | undefined }) {
  const [desktop] = useState(() => given ?? currentDesktop());
  const [grants] = useState(() => givenGrants ?? currentGrants());
  const [mcp] = useState(currentMcp);
  const [tab, setTab] = useState<Tab>('folders');
  return (
    <section aria-label="這台 Mac" className="this-mac">
      <h2>這台 Mac</h2>
      {!desktop ? <p className="muted">{desktopOnlyText}。這些設定只存在你的電腦上，由那台電腦的 Brain Bridge 執行。</p> : (
        <>
          <p className="muted">只存在這台電腦、只給你自己在這個工作空間用。伺服器看得到狀態，但不能替你放寬。</p>
          <nav className="dm-tabs" aria-label="這台 Mac 的設定">
            {tabs.map(item => (
              <button key={item.key} type="button" aria-current={tab === item.key ? 'page' : undefined}
                onClick={() => { setTab(item.key); }}>{item.label}</button>
            ))}
          </nav>
          {tab === 'folders' && <FolderSettings desktop={desktop} />}
          {tab === 'computer' && <ComputerUseSettings desktop={desktop} grants={grants} />}
          {tab === 'extensions' && <ExtensionSettings desktop={desktop} server={mcp} />}
          {tab === 'limits' && <WorkLimitsSettings desktop={desktop} />}
        </>
      )}
    </section>
  );
}
