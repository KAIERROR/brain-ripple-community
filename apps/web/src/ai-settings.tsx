import { isTauri } from '@tauri-apps/api/core';
import { useCallback, useEffect, useRef, useState } from 'react';

import { DesktopMismatchNotice, desktopInvoke, useDesktopReady } from './desktop-ipc.tsx';

type Engine = 'claude' | 'codex';
type Status = 'missing' | 'signed_out' | 'personal' | 'company' | 'api_key' | 'unsigned';
const engines = {
  claude: { name: 'Claude Code', program: 'claude', command: 'claude auth login', url: 'https://code.claude.com/docs/en/setup',
    unsigned: '這個 claude 不是 Anthropic 官方簽章的版本（例如用 npm 安裝的），App 不會執行它。請用官方安裝程式重新安裝。' },
  codex: { name: 'Codex', program: 'codex', command: 'codex login', url: 'https://developers.openai.com/codex/cli',
    unsigned: 'App 內附的 Codex 簽章不對，App 不會執行它。請重新安裝 Brain Ripple。' },
} as const;

export function AiConnectionCard({ engine, status, desktop, onLogin }: {
  engine: Engine;
  status: Status | undefined;
  desktop: boolean;
  onLogin: () => void;
}) {
  const config = engines[engine];
  const [copy, setCopy] = useState('');
  return (
    <li>
      <div>
        <strong>{config.name}</strong>
        {!desktop && <p>在這台電腦的終端機執行 <code>{config.command}</code></p>}
        {/* The app looks on the same PATH its built-in Bridge uses (login shell + install folders). */}
        {desktop && status === 'missing' && <p>找不到 {config.program}：請先安裝，或確認在終端機輸入 <code>{config.program}</code> 能執行。</p>}
        {desktop && status === 'unsigned' && <p>{config.unsigned}</p>}
        {desktop && status === 'signed_out' && <p>尚未登入</p>}
        {desktop && status === 'personal' && <p>已登入（個人帳號）</p>}
        {desktop && status === 'company' && <p>已登入（公司帳號）</p>}
        {desktop && status === 'api_key' && <p>目前使用 API 金鑰。請用你的訂閱帳號登入。</p>}
      </div>
      {!desktop && <button type="button" onClick={() => {
        void navigator.clipboard.writeText(config.command).then(
          () => { setCopy('已複製'); },
          () => { setCopy('無法複製，請選取指令。'); },
        );
      }}>複製</button>}
      {copy && <small role="status">{copy}</small>}
      {desktop && (status === 'missing' || (status === 'unsigned' && engine === 'claude'))
        && <a href={config.url} rel="noreferrer" target="_blank">官方安裝說明</a>}
      {desktop && (status === 'signed_out' || status === 'api_key') &&
        <button type="button" onClick={onLogin}>在終端機登入</button>}
    </li>
  );
}

export function AiSettings() {
  const ready = useDesktopReady();
  const desktop = isTauri() && ready !== 'update_app' && ready !== 'update_server';
  const [claude, setClaude] = useState<Status>();
  const [codex, setCodex] = useState<Status>();
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(desktop);
  const request = useRef(0);

  const refresh = useCallback(async () => {
    const current = ++request.current;
    setChecking(true);
    setError('');
    const [claudeResult, codexResult] = await Promise.allSettled([
      desktopInvoke<Status>('engine_status', { engine: 'claude' }),
      desktopInvoke<Status>('engine_status', { engine: 'codex' }),
    ]);
    if (current !== request.current) return;
    setClaude(claudeResult.status === 'fulfilled' ? claudeResult.value : undefined);
    setCodex(codexResult.status === 'fulfilled' ? codexResult.value : undefined);
    if (claudeResult.status === 'rejected' || codexResult.status === 'rejected') {
      setError('無法檢查部分帳號。請重新檢查。');
    }
    setChecking(false);
  }, []);

  useEffect(() => {
    if (!desktop) return;
    const onFocus = () => { void refresh(); };
    const frame = requestAnimationFrame(onFocus);
    window.addEventListener('focus', onFocus);
    return () => {
      request.current += 1;
      cancelAnimationFrame(frame);
      window.removeEventListener('focus', onFocus);
    };
  }, [desktop, refresh]);

  function login(engine: Engine) {
    setError('');
    void desktopInvoke('engine_login', { engine }).catch(() => {
      setError(`無法開啟終端機。你可以手動執行 ${engines[engine].command}。`);
    });
  }

  return (
    <section aria-labelledby="ai-connections">
      <h2 id="ai-connections">連接我的 AI</h2>
      <DesktopMismatchNotice ready={ready} />
      {desktop && <button type="button" disabled={checking} onClick={() => { void refresh(); }}>重新檢查</button>}
      {checking && <p role="status">正在檢查 AI 登入狀態…</p>}
      {error && <p role="alert" className="error">{error}</p>}
      <ul className="card-list">
        <AiConnectionCard engine="claude" status={claude} desktop={desktop} onLogin={() => { login('claude'); }} />
        <AiConnectionCard engine="codex" status={codex} desktop={desktop} onLogin={() => { login('codex'); }} />
      </ul>
    </section>
  );
}
