import type { DesktopOutput } from '@brain-ripple/contracts/desktop';
import { useState } from 'react';

import { useLoad } from '../hooks/use-resource.ts';
import type { DesktopApi } from './desktop-api.ts';

type Extensions = DesktopOutput<'extensions_list'>;
const said = (problem: unknown) => problem instanceof Error ? problem.message : '沒有完成，請再試一次。';
const mcpStatus: Record<Extensions['mcp_servers'][number]['status'], string> = {
  off: '未啟用', ok: '已啟用', error: '連不上', tools_changed: '工具清單有變動，確認前不會使用',
};

export function ExtensionSettings({ desktop }: { desktop: DesktopApi }) {
  const [found, setFound] = useState<Extensions>();
  const [error, setError] = useState('');
  useLoad('extensions_list', () => desktop.call('extensions_list', {}), setFound, problem => { setError(said(problem)); });

  async function apply(work: () => Promise<Extensions>) {
    setError('');
    try { setFound(await work()); } catch (problem) { setError(said(problem)); }
  }

  return (
    <section aria-label="我的 skills、CLAUDE.md、MCP" className="this-mac-section">
      <h3>我的 skills、CLAUDE.md、MCP</h3>
      <p className="muted">只用在你的幕僚和個人 Agent。每一項都要你在這裡打開才會載入。</p>
      {error && <p className="error" role="alert">{error}</p>}
      {found && (
        <>
          <h4>CLAUDE.md</h4>
          {found.claude_md.found ? (
            <label className="setting-row">
              <span><strong>載入我的 CLAUDE.md</strong><small>{found.claude_md.path} · {String(found.claude_md.chars)} 字</small></span>
              <input type="checkbox" role="switch" checked={found.claude_md.enabled}
                onChange={event => { const enabled = event.currentTarget.checked; void apply(() => desktop.call('extension_set', { kind: 'claude_md', enabled })); }} />
            </label>
          ) : <p className="empty">沒有找到 ~/.claude/CLAUDE.md。</p>}

          <h4>Skills</h4>
          {found.skills.length === 0 ? <p className="empty">~/.claude/skills 裡沒有 skill。</p> : (
            <ul className="card-list" aria-label="Skills">
              {found.skills.map(skill => (
                <li key={skill.id}>
                  <label className="setting-row">
                    <span><strong>{skill.name}</strong><small>{skill.description}</small></span>
                    <input type="checkbox" role="switch" checked={skill.enabled} aria-label={`啟用 ${skill.name}`}
                      onChange={event => { const enabled = event.currentTarget.checked; void apply(() => desktop.call('extension_set', { kind: 'skill', id: skill.id, enabled })); }} />
                  </label>
                </li>
              ))}
            </ul>
          )}

          <h4>MCP</h4>
          {found.mcp_servers.length === 0 ? <p className="empty">你的 Claude 設定裡沒有 MCP。</p> : (
            <ul className="card-list" aria-label="MCP">
              {found.mcp_servers.map(server => (
                <li key={server.id}>
                  <div>
                    <strong>{server.name}</strong>
                    <small>{server.transport} · {server.target}{server.has_headers ? ' · 連線資料在鑰匙圈' : ''}</small>
                    <small className={server.status === 'tools_changed' || server.status === 'error' ? 'warning' : 'muted'}>{mcpStatus[server.status]}</small>
                    <small className="muted">工具：{server.tools.join('、') || '（無）'}</small>
                  </div>
                  <div className="row-actions">
                    {server.status === 'tools_changed' && (
                      <button type="button" onClick={() => { void apply(() => desktop.call('mcp_accept_tools', { id: server.id })); }}>確認新的工具清單</button>
                    )}
                    <label>
                      <input type="checkbox" role="switch" checked={server.enabled} aria-label={`啟用 ${server.name}`}
                        onChange={event => { const enabled = event.currentTarget.checked; void apply(() => desktop.call('extension_set', { kind: 'mcp_server', id: server.id, enabled })); }} />
                      啟用
                    </label>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
