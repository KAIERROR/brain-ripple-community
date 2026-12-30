import { defaultTierLabels } from '@brain-ripple/contracts/members';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { rememberTierNames } from '../tier-names.ts';
import { GrantList } from './computer-use.tsx';
import { type Grant, type GrantsApi, grantMessages, revokeThenReload, serverGrants } from './grants-api.ts';

afterEach(() => { vi.unstubAllGlobals(); });

/** FAKE DATA */
const grant = (id: string, app: string): Grant => ({
  id, agent_id: 'agt_fake', agent_name: '測試助理（假資料）', app: { bundle_id: `com.example.${app}`, name: app },
  conversation_start_id: 'msg_fake', created_at: '2026-12-11T00:00:00.000Z', expires_at: '2026-12-11T08:00:00.000Z',
});

const mcpGrant = (id: string, tool: string, serverKey = 'a1'.repeat(16)): Grant => ({
  id, agent_id: 'agt_fake', agent_name: '測試助理（假資料）', mcp: { server_key: serverKey, tool },
  conversation_start_id: 'msg_fake', created_at: '2026-12-11T00:00:00.000Z', expires_at: '2026-12-11T08:00:00.000Z',
});

function fakeFetch(answer: (url: string, method: string) => Response) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${url}`);
    return Promise.resolve(answer(url, method));
  }));
  return calls;
}

describe('serverGrants', () => {
  test('the list is GET /api/computer-use/grants; 收回 is DELETE on that grant', async () => {
    const calls = fakeFetch((_url, method) => method === 'GET'
      ? Response.json({ items: [grant('cug_a', 'Safari')] })
      : new Response(null, { status: 204 }));
    expect((await serverGrants.list()).map(item => item.id)).toEqual(['cug_a']);
    await serverGrants.revoke('cug_a/b');
    expect(calls).toEqual(['GET /api/computer-use/grants', 'DELETE /api/computer-use/grants/cug_a%2Fb']);
  });

  test('MCP tools allowed for the conversation are in the list too, after the Apps', async () => {
    fakeFetch(() => Response.json({ items: [grant('cug_a', 'Safari')], mcp_items: [mcpGrant('cug_m', 'search_docs')] }));
    expect(await serverGrants.list()).toEqual([grant('cug_a', 'Safari'), mcpGrant('cug_m', 'search_docs')]);
  });

  test('a 404 on the list says the server has no list yet, not that a grant is gone', async () => {
    fakeFetch(() => Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 }));
    await expect(serverGrants.list()).rejects.toThrow(grantMessages.list[404]);
    await expect(serverGrants.revoke('cug_a')).rejects.toThrow(grantMessages.revoke[404]);
    expect(grantMessages.list[404]).not.toContain('失效');
  });
});

describe('revokeThenReload', () => {
  const api = (items: Grant[], fail?: string) => {
    const calls: string[] = [];
    const grants: GrantsApi = {
      list: () => { calls.push('list'); return Promise.resolve(structuredClone(items)); },
      revoke: id => {
        calls.push(`revoke ${id}`);
        if (fail) return Promise.reject(new Error(fail));
        items.splice(items.findIndex(item => item.id === id), 1);
        return Promise.resolve();
      },
    };
    return { grants, calls };
  };

  test('takes the grant back on the server, then shows the server list again', async () => {
    const { grants, calls } = api([grant('cug_a', 'Safari'), grant('cug_b', 'Mail')]);
    const result = await revokeThenReload(grants, 'cug_a');
    expect(calls).toEqual(['revoke cug_a', 'list']);
    expect(result).toEqual({ items: [grant('cug_b', 'Mail')], error: '' });
  });

  test('a failed 收回 is shown, and the list is still read again (it may already be gone)', async () => {
    const { grants, calls } = api([], '這項授權已經失效或不是你的。');
    expect(await revokeThenReload(grants, 'cug_a')).toEqual({ items: [], error: '這項授權已經失效或不是你的。' });
    expect(calls).toEqual(['revoke cug_a', 'list']);
  });

  test('when reading the list fails too, that error is shown', async () => {
    const grants: GrantsApi = { list: () => Promise.reject(new Error('服務暫時忙碌')), revoke: () => Promise.resolve() };
    expect(await revokeThenReload(grants, 'cug_a')).toEqual({ error: '服務暫時忙碌' });
  });
});

describe('GrantList', () => {
  const render = (items: Grant[] | undefined, error = '', busy = false) =>
    renderToStaticMarkup(<GrantList items={items} error={error} busy={busy} onRevoke={vi.fn()} />);

  test('each grant shows who, which app and 收回', () => {
    const html = render([grant('cug_a', 'Safari'), grant('cug_b', 'Mail')]);
    expect(html).toContain('測試助理（假資料） · Safari');
    expect(html).toContain('測試助理（假資料） · Mail');
    expect(html.match(/>收回</g)).toHaveLength(2);
    expect(html).not.toContain('disabled');
  });

  test('an MCP grant shows who, which tool, whose MCP and its own 收回', () => {
    const html = render([grant('cug_a', 'Safari'), mcpGrant('cug_m', 'search_docs'), mcpGrant('cug_n', 'search_docs', 'b2'.repeat(16))]);
    expect(html.match(/測試助理（假資料） · 擴充工具 search_docs/g)).toHaveLength(2);
    expect(html).toContain('擴充工具代號 a1a1a1a1。');
    expect(html).toContain('擴充工具代號 b2b2b2b2。');
    expect(html.match(/>收回</g)).toHaveLength(3);
  });

  test('each grant says where it counts, how long, that stopping one task does not end it, and what does', () => {
    const says = '只在當初按允許的那段對話有效，最多 24 小時。停掉單一件工作不會收回。要收回：按「收回」，或回到那段對話，開新對話並送出第一則訊息。管理員緊急停止時，按「停我的」只收回自己的，按「停全公司」收回全公司的。</small>';
    expect(render([grant('cug_a', 'Safari'), mcpGrant('cug_m', 'search_docs')]).split(says)).toHaveLength(3);
  });

  test('each grant names the core tier the way this workspace calls it', () => {
    rememberTierNames({ tier_labels: { ...defaultTierLabels, core: '核心小組' }, hidden_tiers: [], admin_user_id: null });
    try {
      expect(render([grant('cug_a', 'Safari')])).toContain('核心小組緊急停止時，按「停我的」只收回自己的，');
    } finally {
      rememberTierNames(undefined);
    }
  });

  test('the list says that a takeover does not end what is allowed, and an empty list does not', () => {
    const says = '你接手操作再交還後，這些允許仍然有效。不想留著，請按「收回」。';
    expect(render([mcpGrant('cug_m', 'search_docs')])).toContain(says);
    expect(render([])).not.toContain(says);
  });

  test('empty, not loaded yet, and an error', () => {
    expect(render([])).toContain('目前沒有。');
    expect(render(undefined)).not.toContain('目前沒有。');
    expect(render(undefined, '服務暫時忙碌')).toContain('role="alert">服務暫時忙碌');
  });

  test('while one is being taken back, 收回 is off (a double click sends one DELETE)', () => {
    expect(render([grant('cug_a', 'Safari')], '', true)).toMatch(/<button[^>]*disabled=""[^>]*>收回</);
  });
});
