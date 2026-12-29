import { mcpCodeText, type DesktopOutput } from '@brain-ripple/contracts/desktop';
import { useState } from 'react';

import { useLoad } from '../hooks/use-resource.ts';
import { LinedText } from '../lined-text.tsx';
import { DesktopFailure, type DesktopApi } from './desktop-api.ts';
import { WhyNotStarted } from './mcp-not-started.tsx';
import { McpNotOn, type McpServerApi, sendOffs, turnOnMcp } from './mcp-switch.ts';

type Extensions = DesktopOutput<'extensions_list'>;
const failureText: Record<string, string> = {
  refused: '沒有更改，設定維持原樣。',
  no_permission: '讀不到你的 Claude 設定檔（~/.claude.json），所以沒有更改。請先確認那個檔案的內容正確。',
};
export const extensionProblem = (problem: unknown) =>
  (problem instanceof DesktopFailure ? failureText[problem.code] : undefined)
    ?? (problem instanceof Error ? problem.message : '沒有完成，請再試一次。');
const mcpStatus: Record<Extensions['mcp_servers'][number]['status'], string> = {
  off: '未啟用', ok: '已啟用', error: '連不上', tools_changed: '工具清單有變動，確認前不會使用',
};

const readsTexts = ({ claude_md }: Extensions) => claude_md.path !== '' || claude_md.changed !== undefined;
const waits = ({ offs_waiting }: Extensions) => offs_waiting !== undefined && offs_waiting.length > 0;
const notYet = '這個版本還不支援。';

const TextState = ({ item: { enabled, changed, refused } }: { item: Pick<Extensions['claude_md'], 'enabled' | 'changed' | 'refused'> }) => enabled ? null : (
  <>
    {changed && <small className="warning">檔案改過，要重新打開</small>}
    {refused && <small className="warning">現在不能打開：{refused}</small>}
  </>
);

/** What the MCP list asks for. busy: a server is being turned on, which is one question at a time. */
export interface McpActions { busy: boolean; turnOn: (id: string) => void; turnOff: (id: string) => void; sendAgain: () => void }

export function ExtensionSettings({ desktop, server }: { desktop: DesktopApi; server: McpServerApi }) {
  const [found, setFound] = useState<Extensions>();
  const [error, setError] = useState('');
  /** The server the person accepted that is not on yet. Sent again, the App does not ask twice within 5 minutes. */
  const [notOn, setNotOn] = useState('');
  const [busy, setBusy] = useState(false);
  /** Not sent is no error here: the list keeps saying which server still has to be told, with a way to send it again. */
  const sendQuietly = () => sendOffs(desktop, server).then(setFound, () => undefined);
  useLoad('extensions_list', () => desktop.call('extensions_list', {}), listed => {
    setFound(listed);
    if (waits(listed)) void sendQuietly();
  }, problem => { setError(extensionProblem(problem)); });

  /** Gives back what went wrong, if anything did. */
  async function apply(work: () => Promise<Extensions>): Promise<unknown> {
    setError('');
    setNotOn('');
    try {
      setFound(await work());
      return undefined;
    } catch (problem) {
      setError(extensionProblem(problem));
      // The server may have changed while the question was open: show it as it is now.
      await desktop.call('extensions_list', {}).then(setFound, () => undefined);
      return problem;
    }
  }
  const mcp: McpActions = {
    busy,
    turnOn: id => {
      setBusy(true);
      void apply(() => turnOnMcp(desktop, server, id)).then(problem => {
        if (problem instanceof McpNotOn) setNotOn(id);
        setBusy(false);
      });
    },
    // Off on this Mac first, whatever the server says.
    turnOff: id => { void apply(() => desktop.call('extension_set', { kind: 'mcp_server', id, enabled: false })).then(sendQuietly); },
    sendAgain: () => { void apply(() => sendOffs(desktop, server)); },
  };

  return (
    <section aria-label="我的擴充工具" className="this-mac-section">
      <h3>我的擴充工具</h3>
      <p className="muted">只用在你的幕僚和個人 Agent。每一項都要你在這裡打開才會載入。</p>
      {error && <p className="error" role="alert">{error}{notOn && <> <button type="button" disabled={busy} onClick={() => { mcp.turnOn(notOn); }}>再試一次</button></>}</p>}
      {found && <ExtensionLists found={found} desktop={desktop} apply={apply} mcp={mcp} />}
    </section>
  );
}

function McpState({ server: { status, changed, reopen, not_started } }: { server: Extensions['mcp_servers'][number] }) {
  const again = status !== 'off' ? '' : reopen ? 'App 更新了，請看過它的工具再打開' : changed ? '設定改過，要重新打開' : '';
  return (
    <>
      <small className={again || (status !== 'ok' && status !== 'off') ? 'warning' : 'muted'}>{again || (not_started ? '沒有啟動' : mcpStatus[status])}</small>
      {not_started && <WhyNotStarted why={not_started} />}
    </>
  );
}

export function ExtensionLists({ found, desktop, apply, mcp }: {
  found: Extensions; desktop: DesktopApi; apply: (work: () => Promise<Extensions>) => Promise<unknown>; mcp: McpActions;
}) {
  return (
    <>
      <h4>CLAUDE.md</h4>
      {found.claude_md.found ? (
        <label className="setting-row">
          <span><strong>載入我的 CLAUDE.md</strong><small>{found.claude_md.path} · {String(found.claude_md.chars)} 字</small><TextState item={found.claude_md} /></span>
          <input type="checkbox" role="switch" checked={found.claude_md.enabled} disabled={!found.claude_md.enabled && Boolean(found.claude_md.refused)}
            onChange={event => { const enabled = event.currentTarget.checked; void apply(() => desktop.call('extension_set', { kind: 'claude_md', enabled })); }} />
        </label>
      ) : <p className="empty">{readsTexts(found) ? '沒有找到 ~/.claude/CLAUDE.md。' : notYet}</p>}

      <h4>Skills</h4>
      {found.skills.length === 0 ? <p className="empty">{readsTexts(found) ? '~/.claude/skills 裡沒有擴充工具。' : notYet}</p> : (
        <ul className="card-list" aria-label="Skills">
          {found.skills.map(skill => (
            <li key={skill.id}>
              <label className="setting-row">
                <span><strong>{skill.name}</strong><small>{skill.description}</small><TextState item={skill} /></span>
                <input type="checkbox" role="switch" checked={skill.enabled} disabled={!skill.enabled && Boolean(skill.refused)} aria-label={`啟用 ${skill.name}`}
                  onChange={event => { const enabled = event.currentTarget.checked; void apply(() => desktop.call('extension_set', { kind: 'skill', id: skill.id, enabled })); }} />
              </label>
            </li>
          ))}
        </ul>
      )}

      <h4>MCP</h4>
      <p className="muted">打開前，App 會列出它的工具，要你接受才會打開。關掉一個 MCP，你的每一台 Mac 都會停。</p>
      {waits(found) && (
        <p className="warning">這台 Mac 已關掉，伺服器還沒停用：{found.offs_waiting?.map(off => off.name).join('、')}。 <button type="button" onClick={mcp.sendAgain}>再試一次</button></p>
      )}
      {found.keys_left && found.keys_left.length > 0 && (
        <p className="warning">金鑰沒有刪掉：{found.keys_left.join('、')}。Brain Ripple 下次啟動時會再刪一次。</p>
      )}
      {found.mcp_blocked?.map((name, index) => (
        <p key={index} className="warning"><LinedText text={mcpCodeText.settings(name).join('\n')} /></p>
      ))}
      {found.mcp_servers.length === 0 ? !found.mcp_blocked?.length && <p className="empty">你的 Claude 設定裡沒有擴充工具。</p> : (
        <ul className="card-list" aria-label="MCP">
          {found.mcp_servers.map(server => (
            <li key={server.id}>
              <div className="mcp-about">
                <strong>{server.name}</strong>
                <small>{server.transport} · {server.target}{server.has_headers ? ' · 連線資料在鑰匙圈' : ''}</small>
                <McpState server={server} />
                {server.enabled && server.has_headers &&
                  <small className="muted">如果換過 Claude 設定裡的金鑰，要關掉再打開，才會用新的。</small>}
                <small className="muted">工具：{server.tools.join('、') || '（無）'}</small>
              </div>
              <div className="row-actions">
                {server.status === 'tools_changed' && (
                  <button type="button" disabled={mcp.busy} onClick={() => { mcp.turnOn(server.id); }}>確認新的工具清單</button>
                )}
                <label>
                  <input type="checkbox" role="switch" checked={server.enabled} disabled={mcp.busy && !server.enabled} aria-label={`啟用 ${server.name}`}
                    onChange={event => { (event.currentTarget.checked ? mcp.turnOn : mcp.turnOff)(server.id); }} />
                  啟用
                </label>
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

