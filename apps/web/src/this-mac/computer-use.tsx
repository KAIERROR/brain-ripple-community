import { computerUseUnsupportedText } from '@brain-ripple/contracts/desktop';
import type { DesktopInput, DesktopOutput } from '@brain-ripple/contracts/desktop';
import { useState } from 'react';

import { useLoad, usePolling } from '../hooks/use-resource.ts';
import { tierName } from '../tier-names.ts';
import type { DesktopApi } from './desktop-api.ts';
import { clickOf } from './desktop-api.ts';
import { type Grant, type GrantsApi, revokeThenReload } from './grants-api.ts';

type Settings = DesktopOutput<'computer_use_get'>;
type Change = Omit<DesktopInput<'computer_use_set'>, 'click'>;
interface Widen { where: 'switch' | 'apps' | 'browser'; change: Change; question: string; yes: string }
type Permission = Settings['status']['screen_recording'];
type Decision = Settings['apps'][number]['decision'];
const said = (problem: unknown) => problem instanceof Error ? problem.message : '沒有完成，請再試一次。';
const permissionWords: Record<Permission, string> = { granted: '已開啟', not_granted: '未開啟', needs_restart: '要重新開啟 Brain Ripple 才生效', unknown: '查不到狀態（當作未開啟）' };
const decisionWords: Record<Decision, string> = { ask: '第一次用時問我', allow: '允許', deny: '不允許' };
const fixedWords = { brain_ripple: 'Brain Ripple 自己的視窗，固定不開放', passwords: '密碼與鑰匙圈，固定不開放', admin_blocked: '管理員禁止' } as const;
const panes = [
  { key: 'screen_recording', label: '螢幕與系統錄音', path: '系統設定 › 隱私權與安全性 › 螢幕與系統錄音' },
  { key: 'accessibility', label: '輔助使用', path: '系統設定 › 隱私權與安全性 › 輔助使用' },
] as const;

/** `sub`: the heading level under the section's own heading. */
export function MacPermissions({ settings, onOpen, sub: Sub = 'h4' }: {
  settings: Settings; onOpen: (pane: typeof panes[number]['key']) => void; sub?: 'h3' | 'h4' | undefined;
}) {
  if (!settings.status.supported) return <p className="muted" role="note">讓 AI 操作電腦：{computerUseUnsupportedText}。</p>;
  return (
    <>
      <Sub>macOS 權限</Sub>
      <ul className="card-list" aria-label="macOS 權限">
        {panes.map(pane => (
          <li key={pane.key}>
            <div>
              <strong>{pane.label}</strong>
              <small className={settings.status[pane.key] === 'granted' ? 'muted' : 'warning'}>{permissionWords[settings.status[pane.key]]}</small>
              {settings.status[pane.key] !== 'granted' && <small className="muted">在「{pane.path}」打開 Brain Ripple。</small>}
            </div>
            {settings.status[pane.key] !== 'granted' && (
              <button type="button" onClick={() => { onOpen(pane.key); }}>打開系統設定</button>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}

/** The desktop app's own page cannot reach the server's API, so there the list is left to the server's page. */
export const grantsOnServerText = '「這次對話都允許」的清單在這個 App 裡的伺服器網頁，「設定 › 這台 Mac › 讓 AI 操作電腦」，要收回請到那裡。';

export function usePairingRepair(desktop: DesktopApi) {
  const { data } = usePolling('this_bridge', () => desktop.call('this_bridge', {}), 3000);
  return data?.repair_needed ?? false;
}

export function PairingRepairNote({ needed }: { needed: boolean }) {
  if (!needed) return null;
  return <p className="warning" role="note">這台 Mac 需要重新配對。配對好之前，「允許 AI 操作電腦」會一直關著。請從選單「Brain Ripple → 伺服器與桌面設定…」按「中斷配對」，再重新配對。</p>;
}

/**
 * Without `grants` (the desktop app's own page) the server's list is not read; a sentence says where it is.
 * `heading`: h2 where the section sits right under the page's h1 (the app's own page), h3 under a tab.
 */
export function ComputerUseSettings({ desktop, grants, heading: Title = 'h3' }: {
  desktop: DesktopApi; grants?: GrantsApi | undefined; heading?: 'h2' | 'h3' | undefined;
}) {
  const Sub = Title === 'h2' ? 'h3' : 'h4';
  const [settings, setSettings] = useState<Settings>();
  const [error, setError] = useState('');
  const [grantList, setGrantList] = useState<Grant[]>();
  const [grantError, setGrantError] = useState('');
  const [widen, setWiden] = useState<Widen>();
  const [revoking, setRevoking] = useState(false);
  const repairNeeded = usePairingRepair(desktop);
  useLoad(`computer_use_get:${String(repairNeeded)}`, () => desktop.call('computer_use_get', {}),
    read => { setError(''); setSettings(read); }, problem => { setError(said(problem)); });
  useLoad(grants ? 'grants' : null, () => grants ? grants.list() : Promise.resolve([]), setGrantList,
    problem => { setGrantError(said(problem)); });

  async function revoke(id: string) {
    if (!grants) return;
    setGrantError('');
    setRevoking(true);
    const result = await revokeThenReload(grants, id);
    setRevoking(false);
    setGrantError(result.error);
    if (result.items) setGrantList(result.items);
  }

  async function apply(work: () => Promise<Settings>) {
    setError('');
    try { setSettings(await work()); } catch (problem) { setError(said(problem)); }
  }
  const set = (input: DesktopInput<'computer_use_set'>) => apply(() => desktop.call('computer_use_set', input));
  // Forgotten, not only hidden: once this Mac is paired again the person presses the switch again.
  if (repairNeeded && widen?.where === 'switch') setWiden(undefined);
  const ask = (next: Widen) => { setError(''); setWiden(next); };
  // Shown under the control that asked; the click on 「確定…」 goes with the change.
  const confirm = (where: Widen['where']) => widen?.where === where && (
    <div role="alertdialog" aria-label="確認放寬" className="confirm">
      <p>{widen.question}</p>
      <button type="button" className="danger" onClick={event => {
        const click = clickOf(event);
        setWiden(undefined);
        void set({ ...widen.change, click });
      }}>{widen.yes}</button>
      <button type="button" onClick={() => { setWiden(undefined); }}>取消</button>
    </div>
  );

  const ready = settings?.status.screen_recording === 'granted' && settings.status.accessibility === 'granted';
  return (
    <section aria-label="讓 AI 操作電腦和瀏覽器" className="this-mac-section">
      <Title>讓 AI 操作電腦和瀏覽器</Title>
      <p className="muted">讓你的幕僚和個人 Agent 看畫面、點選、輸入。這些動作都會先問你；列出開著的 App 和視窗標題不會問。設成「允許」的 App，看畫面、捲動、在文字欄打字或填帳號名稱不再問你；在核准卡上選「這次對話、這個 App：看、捲動、打字都允許」後，24 小時內，那位 Agent 在那段對話裡對這個 App 也是這樣。點按、按鍵、開網址、開 App、有換行的文字，以及從密碼庫填密碼和驗證碼，每次都會問你。</p>
      <PairingRepairNote needed={repairNeeded} />
      {error && <p className="error" role="alert">{error}</p>}
      {settings && (
        <>
          <MacPermissions settings={settings} sub={Sub} onOpen={pane => { void apply(async () => {
            await desktop.call('open_system_settings', { pane });
            return desktop.call('computer_use_get', {});
          }); }} />
          {settings.status.supported && <label className="setting-row">
            <span><strong>允許 AI 操作電腦</strong><small>{ready ? '總開關' : '兩項權限都開啟後才能打開'}</small></span>
            <input type="checkbox" role="switch" checked={settings.status.enabled} disabled={repairNeeded || (!ready && !settings.status.enabled)}
              onChange={event => {
                if (!event.currentTarget.checked) { setWiden(undefined); void set({ enabled: false }); return; }
                ask({ where: 'switch', change: { enabled: true }, question: '允許 AI 操作電腦？Agent 會能看畫面、點選、輸入；你先前允許過的 App，可能不再問。', yes: '確定打開' });
              }} />
          </label>}
          {confirm('switch')}

          <Sub>依 App 允許</Sub>
          <p className="muted">沒列出的 App 在第一次用到時會問你。</p>
          <ul className="card-list" aria-label="App 清單">
            {settings.apps.map(app => (
              <li key={app.bundle_id}>
                <div><strong>{app.name}</strong>{app.fixed && <small className="muted">{fixedWords[app.fixed]}</small>}</div>
                {app.fixed ? <span className="muted">不開放</span> : (
                  <select aria-label={`${app.name} 的設定`} value={app.decision}
                    onChange={event => {
                      const change = { app: { bundle_id: app.bundle_id, decision: event.currentTarget.value as Decision } };
                      if (change.app.decision !== 'allow') { setWiden(undefined); void set(change); return; }
                      ask({ where: 'apps', change, question: `允許 Agent 操作「${app.name}」？`, yes: '確定允許' });
                    }}>
                    {(['ask', 'allow', 'deny'] as const).map(value => <option key={value} value={value}>{decisionWords[value]}</option>)}
                  </select>
                )}
              </li>
            ))}
          </ul>
          {confirm('apps')}

          <Sub>瀏覽器</Sub>
          <fieldset aria-label="瀏覽器">
            <label><input type="radio" name="browser" checked={settings.status.browser === 'agent_profile'}
              onChange={() => { setWiden(undefined); void set({ browser: 'agent_profile' }); }} />Agent 專用的瀏覽器（建議）</label>
            <label><input type="radio" name="browser" checked={settings.status.browser === 'my_browser'}
              onChange={() => {
                ask({ where: 'browser', change: { browser: 'my_browser' }, question: '改用你平常用的瀏覽器？Agent 會用到你在裡面已登入的帳號（郵件、雲端硬碟、公司系統）。', yes: '確定改用' });
              }} />我平常用的瀏覽器</label>
          </fieldset>
          {confirm('browser')}
          {settings.status.browser === 'my_browser' && (
            <p className="warning" role="note">Agent 會用到你在這個瀏覽器裡已登入的帳號（郵件、雲端硬碟、公司系統）。</p>
          )}

        </>
      )}

      {grants ? <GrantList items={grantList} error={grantError} busy={revoking} sub={Sub} onRevoke={id => { void revoke(id); }} />
        : <p className="muted">{grantsOnServerText}</p>}
    </section>
  );
}

/** 「這次對話都允許」: the server's list, Apps and MCP tools; 收回 is off while one is being taken back, so a double click
 *  sends one. Two MCP can have a tool of the same name: the code tells them apart, as the server knows no other name. */
export function GrantList({ items, error, busy, onRevoke, sub: Sub = 'h4' }: {
  items: Grant[] | undefined; error: string; busy: boolean; onRevoke: (id: string) => void; sub?: 'h3' | 'h4' | undefined;
}) {
  return (
    <>
      <Sub>「這次對話都允許」</Sub>
      {items && items.length > 0 && <p className="muted">你接手操作再交還後，這些允許仍然有效。不想留著，請按「收回」。</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {items && (items.length === 0 ? <p className="empty">目前沒有。</p> : (
        <ul className="card-list grant-list" aria-label="這次對話都允許">
          {items.map(grant => (
            <li key={grant.id}>
              <div><strong>{grant.agent_name} · {'app' in grant ? grant.app.name : `擴充工具 ${grant.mcp.tool}`}</strong>
                <small className="muted">{'mcp' in grant && `擴充工具代號 ${grant.mcp.server_key.slice(0, 8)}。`}只在當初按允許的那段對話有效，最多 24 小時。停掉單一件工作不會收回。要收回：按「收回」，或回到那段對話，開新對話並送出第一則訊息。{tierName('core')}緊急停止時，按「停我的」只收回自己的，按「停全公司」收回全公司的。</small></div>
              <button type="button" disabled={busy} onClick={() => { onRevoke(grant.id); }}>收回</button>
            </li>
          ))}
        </ul>
      ))}
    </>
  );
}

