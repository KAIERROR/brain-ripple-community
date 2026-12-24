import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Locator, Page } from '@playwright/test';
import { DESKTOP_PROTOCOL } from '../src/desktop-ipc.tsx';
import { rail, sidebar, signInHere } from './nav.ts';

const webUrl = () => String((test.info().config.metadata as Record<string, unknown>)['webUrl']);
const contexts: BrowserContext[] = [];
test.afterEach(async () => { await Promise.all(contexts.splice(0).map(context => context.close())); });

const key = 'a1'.repeat(16);

/** 設定 › 這台 Mac › 擴充工具（進階） in a FAKE App with one own MCP server, and a FAKE server behind /api/mcp that can be out of reach. */
async function mcpPage(browser: Browser) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(webUrl() + '/?as=bob');
  await signInHere(page);

  const server = { reachable: true, asked: [] as string[] };
  await page.route('**/api/mcp/**', async route => {
    const path = new URL(route.request().url()).pathname;
    server.asked.push(path);
    if (!server.reachable) { await route.abort('connectionfailed'); return; }
    if (path.endsWith('/off')) { await route.fulfill({ json: { server_key: key, enabled: false } }); return; }
    const record = { id: 'mcc_fake1', op: 'accept', server_key: key };
    await route.fulfill(path.endsWith('/confirm') ? { json: record } : { status: 201,
      json: { ...record, summary: '（假資料）', issued_at: '2026-12-18T00:00:00.000Z', expires_at: '2026-12-18T00:05:00.000Z' } });
  });
  await context.addInitScript(({ protocol, server_key }: { protocol: number; server_key: string }) => {
    const crm = { id: 'mcp_fakecrm', name: 'crm-fake', transport: 'stdio', target: 'npx crm-fake-mcp', has_headers: false,
      enabled: false, status: 'off', tools: ['find_customer'] };
    let offs: object[] = [];
    let signed = false;
    const list = () => ({ claude_md: { found: false, path: '', chars: 0, enabled: false, changed: false }, skills: [],
      mcp_servers: [{ ...crm }], ...(offs.length > 0 && { offs_waiting: offs }) });
    const signedIn: { tenant_id?: string; user_id?: string } = {};
    const answers: Record<string, (input: Record<string, string>) => unknown> = {
      desktop_protocol: () => protocol,
      extensions_list: list,
      mcp_change_ask: input => {
        Object.assign(signedIn, { tenant_id: input['tenant_id'], user_id: input['user_id'] });
        return { op: 'accept', server: { name: crm.name, transport: crm.transport, target: crm.target },
          tools: [{ tool: 'find_customer', schema_hash: '0'.repeat(64) }] };
      },
      mcp_change_sign: () => { signed = true; return { proof: 'A'.repeat(86), bridge_id: 'brg_fake' }; },
      mcp_change_done: () => {
        if (signed) Object.assign(crm, { enabled: true, status: 'ok' });
        return list();
      },
      extension_set: () => {
        Object.assign(crm, { enabled: false, status: 'off' });
        offs = [{ server_key, name: crm.name, ...signedIn }];
        return list();
      },
      mcp_off_sent: () => { offs = []; return list(); },
    };
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        transformCallback: () => 0,
        invoke: (command: string, args?: { input?: Record<string, string> }) => {
          const answer = answers[command];
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
          return answer ? Promise.resolve(answer(args?.input ?? {})) : Promise.reject('not in this fake');
        },
      },
    });
  }, { protocol: DESKTOP_PROTOCOL, server_key: key });
  await page.reload();
  await expect(rail(page)).toBeVisible();
  await page.getByRole('button', { name: '設定', exact: true }).click();
  const mac = page.getByRole('region', { name: '這台 Mac' });
  await mac.getByRole('navigation', { name: '這台 Mac 的設定' }).getByRole('button', { name: '擴充工具（進階）', exact: true }).click();
  const ext = mac.getByRole('region', { name: '我的擴充工具' });
  return { page, ext, server, crm: ext.getByRole('switch', { name: '啟用 crm-fake' }), again: ext.getByRole('button', { name: '再試一次' }) };
}

/** The same state at phone width: `text` still shows, nothing is cut at the side, and a picture of it; then wide again. */
async function narrowPicture(page: Page, ext: Locator, text: string, picture: string) {
  const wide = page.viewportSize();
  if (!wide) throw new Error('no viewport to go back to');
  await page.setViewportSize({ width: 390, height: 844 });
  await sidebar(page).getByRole('button', { name: '收起', exact: true }).click();
  await expect(ext).toContainText(text);
  await expect(ext.getByRole('button', { name: '再試一次' })).toBeVisible();
  await expect.poll(() => ext.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
  await ext.screenshot({ path: test.info().outputPath(picture) });
  await page.setViewportSize(wide);
}

test('an MCP is on only once the server said yes; not reached, it says so and can be sent again', async ({ browser }) => {
  const { again, crm, ext, page, server } = await mcpPage(browser);
  server.reachable = false;
  await crm.click();
  await expect(ext.getByRole('alert')).toContainText('伺服器還沒有收到，現在不能用。');
  await expect(crm).not.toBeChecked();
  await expect(crm).toBeEnabled();
  await ext.screenshot({ path: test.info().outputPath('mcp-not-received.png') });
  await narrowPicture(page, ext, '伺服器還沒有收到，現在不能用。', 'mcp-not-received-narrow.png');

  server.reachable = true;
  server.asked.length = 0;
  await again.click();
  await expect(crm).toBeChecked();
  await expect(ext.getByRole('alert')).toHaveCount(0);
  expect(server.asked).toEqual(['/api/mcp/changes', '/api/mcp/changes/mcc_fake1/confirm']);
});

test('an MCP turned off while the server is out of reach is off here, says the server does not know, and is not opened until it does', async ({ browser }) => {
  const { again, crm, ext, page, server } = await mcpPage(browser);
  await crm.click();
  await expect(crm).toBeChecked();

  server.reachable = false;
  await crm.click();
  await expect(crm).not.toBeChecked();
  await expect(ext).toContainText('這台 Mac 已關掉，伺服器還沒停用：crm-fake。');
  await ext.screenshot({ path: test.info().outputPath('mcp-off-not-sent.png') });
  await narrowPicture(page, ext, '這台 Mac 已關掉，伺服器還沒停用：crm-fake。', 'mcp-off-not-sent-narrow.png');
  // Opening it again has to send that off first, so nothing new is asked of the server.
  server.asked.length = 0;
  await crm.click();
  await expect(ext.getByRole('alert')).toContainText('伺服器還沒有收到上次的關掉，現在不能打開。');
  await expect(crm).not.toBeChecked();
  expect(new Set(server.asked)).toEqual(new Set([`/api/mcp/servers/${key}/off`]));

  server.reachable = true;
  await again.click();
  await expect(ext).not.toContainText('伺服器還沒停用');
  await crm.click();
  await expect(crm).toBeChecked();
});
