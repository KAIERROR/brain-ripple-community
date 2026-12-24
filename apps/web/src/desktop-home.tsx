import { invoke, isTauri } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';
import type { MouseEvent } from 'react';
import { z } from 'zod';
import { desktopConfirmNotPaired } from '@brain-ripple/contracts/desktop';
import type { VaultOpened } from '@brain-ripple/contracts/desktop';

import { desktopSignInText } from './api.ts';
import { DesktopMismatch } from './desktop-ipc.tsx';
import { builtInBridgeText, DesktopBehaviorSettings, readBuiltInBridge } from './desktop-settings.tsx';
import type { BuiltInBridge } from './desktop-settings.tsx';
import { ComputerUseSettings } from './this-mac/computer-use.tsx';
import { clickOf, DesktopFailure, tauriDesktop } from './this-mac/desktop-api.ts';

export const serverConnection = z.object({
  url: z.string().nullable(),
  host: z.string().nullable(),
  phase: z.enum(['none', 'checking', 'unreachable', 'connected']),
});
export type ServerConnection = z.infer<typeof serverConnection>;

export function desktopHomeAt(location: { protocol: string; port: string }, tauri: boolean, devHomePort?: string) {
  return tauri && (location.protocol === 'tauri:' || (devHomePort !== undefined && location.port === devHomePort));
}
export const isDesktopHome = () => desktopHomeAt(window.location, isTauri(),
  import.meta.env.DEV ? String(import.meta.env['VITE_DESKTOP_HOME_PORT'] ?? '5173') : undefined);

/** What main.tsx renders: the notch panel, the app's own page (choose the server), or the product. */
export type Surface = 'notch' | 'desktop_home' | 'app';
export const pickSurface = (notch: boolean, home: boolean): Surface => notch ? 'notch' : home ? 'desktop_home' : 'app';

const readConnection = async () => serverConnection.parse(await invoke('server_connection'));

export function ServerForm({ connection, error, onSave, onRetry }: {
  connection: ServerConnection; error: string;
  onSave: (url: string) => void; onRetry: () => void;
}) {
  const [url, setUrl] = useState(connection.url ?? '');
  const [editing, setEditing] = useState(connection.phase === 'none');
  const checking = connection.phase === 'checking';
  return (
    <section aria-labelledby="desktop-server">
      <h2 id="desktop-server">伺服器</h2>
      {connection.phase === 'none' && <p>輸入公司的 Brain Ripple 網址，例如 https://brain.bell-tech.com。</p>}
      {checking && <p role="status">正在連線到 {connection.host}…</p>}
      {connection.phase === 'connected' && <p role="status">已連線到 {connection.host}。</p>}
      {connection.phase === 'unreachable' && (
        <div role="alert">
          <p><strong>連不上 {connection.host}</strong></p>
          <p className="muted">確認網路，或伺服器網址是否正確。伺服器維護時也會連不上。</p>
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      {!editing && connection.url && (
        <div className="form-actions">
          <button type="button" disabled={checking} onClick={onRetry}>
            {connection.phase === 'connected' ? `回到 ${connection.host ?? ''}` : '重試'}
          </button>
          <button type="button" onClick={() => { setEditing(true); }}>變更網址</button>
        </div>
      )}
      {editing && (
        <form onSubmit={event => { event.preventDefault(); onSave(url); }}>
          <label>伺服器網址
            <input type="url" inputMode="url" autoComplete="url" required placeholder="https://brain.bell-tech.com"
              value={url} onChange={event => { setUrl(event.currentTarget.value); }} />
          </label>
          <p className="muted">只接受 https；這台 Mac 上的測試伺服器（localhost，只給開發用）可以用 http。變更後要在新伺服器重新連接這台電腦。</p>
          <div className="form-actions">
            <button type="submit" disabled={checking}>連線</button>
            {connection.url && <button type="button" onClick={() => { setEditing(false); setUrl(connection.url ?? ''); }}>取消</button>}
          </div>
        </form>
      )}
    </section>
  );
}

export function BrowserSignIn({ connected, onStart }: { connected: boolean; onStart: () => Promise<unknown> }) {
  const [said, setSaid] = useState<{ notice?: string; error?: string }>({});
  if (!connected) return null;
  return (
    <section aria-labelledby="desktop-signin">
      <h2 id="desktop-signin">登入</h2>
      <p className="muted">Google 不允許在 App 視窗裡登入，所以會在瀏覽器登入，完成後回到這個視窗。</p>
      {said.notice && <p role="status">{said.notice}</p>}
      {said.error && <p className="error" role="alert">{said.error}</p>}
      <button type="button" onClick={() => {
        setSaid({});
        onStart().then(() => { setSaid({ notice: desktopSignInText }); },
          (reason: unknown) => { setSaid({ error: typeof reason === 'string' && reason ? reason : '無法開啟瀏覽器登入。' }); });
      }}>用瀏覽器登入</button>
    </section>
  );
}

export type TokenEnd = { action: 'disconnect' } | { action: 'server'; url: string };

export function asksBeforeTokenEnd(bridge: BuiltInBridge | undefined, end: TokenEnd, currentUrl: string | null | undefined) {
  if (bridge?.phase !== 'member_left_data_kept') return false;
  return end.action === 'disconnect' || end.url.trim() !== (currentUrl ?? '');
}

export interface KeptQuestion { end: TokenEnd; kept: string[] }

export async function startTokenEnd(bridge: BuiltInBridge | undefined, next: TokenEnd, currentUrl: string | null | undefined,
  end: (next: TokenEnd) => void, show: (question: KeptQuestion) => void) {
  if (!asksBeforeTokenEnd(bridge, next, currentUrl)) { end(next); return; }
  const kept = await invoke('bridge_kept').then(value => z.array(z.string()).safeParse(value).data ?? [], () => []);
  show({ end: next, kept });
}

export const keptQuestionText = '還有本機工作資料沒刪掉。中斷之後，App 不會再自動刪除這些資料，要請你自己刪：';

export function KeptDataQuestion({ end, kept, onConfirm, onCancel }: {
  end: TokenEnd; kept: string[]; onConfirm: () => void; onCancel: () => void;
}) {
  return (
    <section role="alertdialog" aria-labelledby="desktop-kept" aria-describedby="desktop-kept-text">
      <h2 id="desktop-kept">{end.action === 'disconnect' ? '確定要中斷配對嗎？' : '確定要變更伺服器嗎？'}</h2>
      <p id="desktop-kept-text">{keptQuestionText}</p>
      <ul>{(kept.length ? kept : ['（位置不明）']).map(path => <li key={path}><code>{path}</code></li>)}</ul>
      <div className="form-actions">
        <button type="button" onClick={onConfirm}>{end.action === 'disconnect' ? '仍要中斷配對' : '仍要變更伺服器'}</button>
        <button type="button" onClick={onCancel}>取消</button>
      </div>
    </section>
  );
}

export function BridgePairing({ bridge, error, onDisconnect }: {
  bridge: BuiltInBridge | undefined; error: string; onDisconnect: () => void;
}) {
  if (!bridge || bridge.phase === 'not_paired') return null;
  if (bridge.phase === 'keychain_unreadable') {
    return (
      <section aria-labelledby="desktop-bridge">
        <h2 id="desktop-bridge">電腦連線</h2>
        <p className="muted">{builtInBridgeText(bridge)}</p>
      </section>
    );
  }
  if (bridge.phase === 'token_damaged') {
    return (
      <section aria-labelledby="desktop-bridge">
        <h2 id="desktop-bridge">電腦連線</h2>
        <p className="muted">這台 Mac 存的配對權杖壞了，這台電腦沒辦法連線，解鎖鑰匙圈也沒有用。先在這裡清除，再到伺服器的「設定」重新連接這台電腦。</p>
        {error && <p className="error" role="alert">{error}</p>}
        <button type="button" onClick={onDisconnect}>清除權杖</button>
      </section>
    );
  }
  return (
    <section aria-labelledby="desktop-bridge">
      <h2 id="desktop-bridge">電腦連線</h2>
      <p className="muted">要把這台 Mac 連接到別的帳號，先在這裡中斷，再到伺服器的「設定」重新連接這台電腦。</p>
      {error && <p className="error" role="alert">{error}</p>}
      <button type="button" onClick={onDisconnect}>中斷配對</button>
    </section>
  );
}

export const vaultText: Record<VaultOpened | 'not_paired', string> = {
  open: '密碼庫已在另一個視窗打開。做完請關掉那個視窗，Agent 才能繼續操作這台 Mac。',
  unsigned: '這個版本的 App 不能用密碼庫，請安裝正式版的 Brain Ripple 桌面版。',
  failed: '密碼庫沒有打開，請再試一次。',
  not_paired: '這台 Mac 的配對不完整，不能用密碼庫。請先在上面中斷配對，再到伺服器的「設定」重新連接這台電腦。',
};
export interface VaultSaid { notice?: string; error?: string }

/** The app checks the press itself and opens its own window: only a fixed word comes back, nothing of the vault. */
export async function openVault(event: MouseEvent<HTMLElement>): Promise<VaultSaid> {
  const click = clickOf(event); // Read now: React clears currentTarget once onClick returns.
  try {
    const { vault } = await tauriDesktop().call('vault_open', { click });
    return vault === 'open' ? { notice: vaultText.open } : { error: vaultText[vault] };
  } catch (problem) {
    if (problem instanceof DesktopFailure && problem.code === desktopConfirmNotPaired) return { error: vaultText.not_paired };
    return { error: problem instanceof DesktopFailure || problem instanceof DesktopMismatch ? problem.message : vaultText.failed };
  }
}

const NO_VAULT = new Set<BuiltInBridge['phase']>(['not_paired', 'keychain_unreadable', 'token_damaged', 'member_left', 'member_left_data_kept']);

/** Whose vault it is comes from the pairing, so without one there is none. */
export function VaultSection({ bridge, said, busy, onOpen }: {
  bridge: BuiltInBridge | undefined; said: VaultSaid; busy: boolean; onOpen: (event: MouseEvent<HTMLElement>) => void;
}) {
  if (!bridge || NO_VAULT.has(bridge.phase)) return null;
  return (
    <section aria-labelledby="desktop-vault">
      <h2 id="desktop-vault">密碼庫</h2>
      <p className="muted">你存在這台 Mac 的登入資料，可以在密碼庫裡查看、新增、修改和刪除。密碼庫會另開一個視窗；視窗開著時，Agent 不能操作這台 Mac，也不能用你自己加的本機 MCP 伺服器（由 App 啟動，或用 localhost 這類本機網址連線）。</p>
      {said.notice && <p role="status">{said.notice}</p>}
      {said.error && <p className="error" role="alert">{said.error}</p>}
      <button type="button" disabled={busy} onClick={onOpen}>打開密碼庫</button>
    </section>
  );
}

export function DesktopHome() {
  const [connection, setConnection] = useState<ServerConnection>();
  const [error, setError] = useState('');
  const [bridge, setBridge] = useState<BuiltInBridge>();
  const [bridgeError, setBridgeError] = useState('');
  const [question, setQuestion] = useState<KeptQuestion>();
  // The app answers the Computer Use commands only on this page. Made once.
  const [desktop] = useState(tauriDesktop);
  const [vault, setVault] = useState<VaultSaid & { busy: boolean }>({ busy: false });
  useEffect(() => {
    let active = true;
    const poll = () => {
      void readConnection().then(value => { if (active) setConnection(value); }, () => undefined);
      void readBuiltInBridge().then(value => { if (active) setBridge(value); }, () => undefined);
    };
    poll();
    const timer = setInterval(poll, 1000);
    return () => { active = false; clearInterval(timer); };
  }, []);
  const update = (call: Promise<unknown>) => {
    setError('');
    void call.then(value => { setConnection(serverConnection.parse(value)); },
      (reason: unknown) => { setError(typeof reason === 'string' ? reason : '無法連線。'); });
  };
  const end = (next: TokenEnd) => {
    setQuestion(undefined);
    if (next.action === 'server') { update(invoke('set_server_url', { url: next.url })); return; }
    setBridgeError('');
    void invoke('bridge_disconnect').then(() => readBuiltInBridge()).then(setBridge,
      () => { setBridgeError(bridge?.phase === 'token_damaged' ? '無法清除權杖，請再試一次。' : '無法中斷配對，請再試一次。'); });
  };
  const ask = (next: TokenEnd) => { void startTokenEnd(bridge, next, connection?.url, end, setQuestion); };
  return (
    <main className="desktop-home">
      <h1>Brain Ripple</h1>
      {/* Above everything the poll changes: a widening button must not move between the press and the app's check. */}
      <ComputerUseSettings desktop={desktop} heading="h2" />
      {question && <KeptDataQuestion end={question.end} kept={question.kept}
        onConfirm={() => { end(question.end); }} onCancel={() => { setQuestion(undefined); }} />}
      {connection && <ServerForm key={connection.url ?? ''} connection={connection} error={error}
        onSave={url => { ask({ action: 'server', url }); }}
        onRetry={() => { update(invoke('connect_retry')); }} />}
      <BrowserSignIn connected={connection?.phase === 'connected'} onStart={() => invoke('desktop_login_start')} />
      <BridgePairing bridge={bridge} error={bridgeError} onDisconnect={() => { ask({ action: 'disconnect' }); }} />
      <VaultSection bridge={bridge} said={vault} busy={vault.busy} onOpen={event => {
        setVault({ busy: true });
        void openVault(event).then(said => { setVault({ ...said, busy: false }); });
      }} />
      <DesktopBehaviorSettings />
    </main>
  );
}
