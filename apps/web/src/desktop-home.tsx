import { invoke, isTauri } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';
import { z } from 'zod';

import { desktopSignInText } from './api.ts';
import { DesktopBehaviorSettings, readBuiltInBridge } from './desktop-settings.tsx';
import type { BuiltInBridge } from './desktop-settings.tsx';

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
          <p className="muted">只接受 https；這台 Mac 上的測試伺服器（localhost，只給開發用）可以用 http。變更後要在新伺服器重新配對 Bridge。</p>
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

export function BridgePairing({ bridge, error, onDisconnect }: {
  bridge: BuiltInBridge | undefined; error: string; onDisconnect: () => void;
}) {
  if (!bridge || bridge.phase === 'not_paired') return null;
  return (
    <section aria-labelledby="desktop-bridge">
      <h2 id="desktop-bridge">Bridge 配對</h2>
      <p className="muted">要把這台 Mac 配對到別的帳號，先在這裡中斷，再到伺服器的「設定：Brain Bridge」重新配對。</p>
      {error && <p className="error" role="alert">{error}</p>}
      <button type="button" onClick={onDisconnect}>中斷配對</button>
    </section>
  );
}

export function DesktopHome() {
  const [connection, setConnection] = useState<ServerConnection>();
  const [error, setError] = useState('');
  const [bridge, setBridge] = useState<BuiltInBridge>();
  const [bridgeError, setBridgeError] = useState('');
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
  return (
    <main className="desktop-home">
      <h1>Brain Ripple</h1>
      {connection && <ServerForm key={connection.url ?? ''} connection={connection} error={error}
        onSave={url => { update(invoke('set_server_url', { url })); }}
        onRetry={() => { update(invoke('connect_retry')); }} />}
      <BrowserSignIn connected={connection?.phase === 'connected'} onStart={() => invoke('desktop_login_start')} />
      <BridgePairing bridge={bridge} error={bridgeError} onDisconnect={() => {
        setBridgeError('');
        void invoke('bridge_disconnect').then(() => readBuiltInBridge()).then(setBridge,
          () => { setBridgeError('無法中斷配對，請再試一次。'); });
      }} />
      <DesktopBehaviorSettings editable />
    </main>
  );
}
