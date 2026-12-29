import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext } from '@playwright/test';
import type { DesktopOutput } from '@brain-ripple/contracts/desktop';
import { DESKTOP_PROTOCOL } from '../src/desktop-ipc.tsx';
import { rail, signInHere } from './nav.ts';
import { picture } from './picture.ts';

const webUrl = () => String((test.info().config.metadata as Record<string, unknown>)['webUrl']);
const contexts: BrowserContext[] = [];
test.afterEach(async () => { await Promise.all(contexts.splice(0).map(context => context.close())); });

type Extensions = DesktopOutput<'extensions_list'>;

/** FAKE DATA: what an App that reads the files sends when they changed, one is refused and a key was left behind. */
const changedFiles: Extensions = {
  claude_md: { found: true, path: '/Users/me/.claude/CLAUDE.md', chars: 1840, enabled: false, changed: true },
  skills: [
    { id: 'lsk_fakeweekly', name: 'weekly-report', description: '整理本週完成事項（假資料）', path: '/Users/me/.claude/skills/weekly-report', enabled: false, changed: true },
    { id: 'lsk_fakehuge', name: 'huge-notes', description: '很長的筆記（假資料）', path: '/Users/me/.claude/skills/huge-notes', enabled: false, refused: '檔案太大。' },
  ],
  mcp_servers: [
    { id: 'mcp_fakecrm', name: 'crm-fake', transport: 'stdio', target: 'npx crm-fake-mcp', has_headers: true, key_names: ['CRM_TOKEN'], enabled: false, status: 'off', tools: ['find_customer'], changed: true },
    { id: 'mcp_fakenotes', name: 'notes-fake', transport: 'stdio', target: 'node /Users/me/work/notes-fake/server.js', has_headers: false, enabled: true, status: 'error', tools: ['read_note'],
      not_started: { reason: 'agent_can_change', part: 'argument', name: '1', folder: '/Users/me/work/a-folder-with-a-long-name-that-has-to-fit-on-a-narrow-screen', earlier: false } },
  ],
  keys_left: ['old-crm-fake'],
};

/** FAKE DATA: the only server has code in its command. Its name is as long as a name can be, with no place to break. */
const longName = 'customer_records_'.repeat(6).slice(0, 100);
const codeInCommand: Extensions = {
  claude_md: { found: true, path: '/Users/me/.claude/CLAUDE.md', chars: 1840, enabled: false },
  skills: [],
  mcp_servers: [],
  mcp_blocked: [longName],
};

/** FAKE DATA: an older App that does not read CLAUDE.md or skills yet. */
const olderApp: Extensions = {
  claude_md: { found: false, path: '', chars: 0, enabled: false },
  skills: [],
  mcp_servers: [],
};

async function extensions(browser: Browser, listed: Extensions, narrow = false) {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(webUrl() + '/?as=bob');
  await signInHere(page);
  await context.addInitScript(({ protocol, list }: { protocol: number; list: Extensions }) => {
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        transformCallback: () => 0,
        invoke: (command: string) => {
          if (command === 'desktop_protocol') return Promise.resolve(protocol);
          if (command === 'extensions_list') return Promise.resolve(list);
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
          return Promise.reject('not in this fake');
        },
      },
    });
  }, { protocol: DESKTOP_PROTOCOL, list: listed });
  await page.reload();
  await expect(rail(page)).toBeVisible();
  await page.getByRole('button', { name: '設定', exact: true }).click();
  const mac = page.getByRole('region', { name: '這台 Mac' });
  await mac.getByRole('navigation', { name: '這台 Mac 的設定' }).getByRole('button', { name: '擴充工具（進階）', exact: true }).click();
  if (narrow) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('navigation', { name: '工作區' }).getByRole('button', { name: '收起', exact: true }).click();
  }
  return { page, ext: mac.getByRole('region', { name: '我的擴充工具' }) };
}

async function seesChangedFiles(ext: Awaited<ReturnType<typeof extensions>>['ext']) {
  const claudeMd = ext.getByRole('switch', { name: /載入我的 CLAUDE.md/ });
  await expect(claudeMd.locator('xpath=..')).toContainText('檔案改過，要重新打開');
  await expect(claudeMd).toBeEnabled();
  const skills = ext.getByRole('list', { name: 'Skills' });
  await expect(skills.getByRole('listitem').filter({ hasText: 'weekly-report' })).toContainText('檔案改過，要重新打開');
  await expect(ext.getByRole('switch', { name: '啟用 weekly-report' })).toBeEnabled();
  await expect(skills.getByRole('listitem').filter({ hasText: 'huge-notes' })).toContainText('現在不能打開：檔案太大。');
  await expect(ext.getByRole('switch', { name: '啟用 huge-notes' })).toBeDisabled();
  await expect(ext).toContainText('金鑰沒有刪掉：old-crm-fake。Brain Ripple 下次啟動時會再刪一次。');
  const crm = ext.getByRole('list', { name: 'MCP' }).getByRole('listitem').filter({ hasText: 'crm-fake' });
  await expect(crm).toContainText('設定改過，要重新打開');
  await expect(crm).not.toContainText('未啟用');
  const notes = ext.getByRole('list', { name: 'MCP' }).getByRole('listitem').filter({ hasText: 'notes-fake' });
  await expect(notes).toContainText('沒有啟動');
  await expect(notes).toContainText('設定裡第 1 個參數指到的位置在 Agent 可以改的資料夾：/Users/me/work/a-folder-with-a-long-name');
  await expect(ext.getByRole('switch', { name: '啟用 notes-fake' })).toBeChecked();
  await expect(ext).not.toContainText('這個版本還不支援');
}

test('wide: files that changed, a refused skill, an MCP whose settings changed and a key left behind each say so', async ({ browser }) => {
  const { page, ext } = await extensions(browser, changedFiles);
  await seesChangedFiles(ext);
  // The page scrolls inside the window: a list taller than the window is not whole in its picture.
  await page.setViewportSize({ width: 1280, height: 1600 });
  await ext.screenshot({ path: test.info().outputPath('extension-states-wide.png') });
});

test('narrow: the same states fit inside their cards', async ({ browser }) => {
  const { page, ext } = await extensions(browser, changedFiles, true);
  await seesChangedFiles(ext);
  for (const card of await ext.getByRole('listitem').all()) {
    await expect.poll(() => card.evaluate(item => item.scrollWidth - item.clientWidth)).toBeLessThanOrEqual(0);
  }
  await page.setViewportSize({ width: 390, height: 1800 });
  await ext.screenshot({ path: test.info().outputPath('extension-states-narrow.png') });
});

async function seesCodeInCommand(ext: Awaited<ReturnType<typeof extensions>>['ext']) {
  const notice = ext.getByRole('paragraph').filter({ hasText: '這台 Mac 不會啟動' });
  await expect(notice).toHaveCount(1);
  await expect(notice).toContainText(`這台 Mac 不會啟動「${longName}」：指令看起來直接寫了程式碼。請把程式碼存成檔案，到 Claude 設定把指令改成執行那個檔案。`);
  await expect(notice).toContainText('如果裡面本來就沒有程式碼，請在 Claude 設定這樣改：');
  await expect(notice).toContainText('改好後回這裡打開。');
  await expect(ext).not.toContainText('你的 Claude 設定裡沒有擴充工具。');
  // The page scrolls inside the window: a picture of the window has only what is scrolled to.
  await notice.evaluate(item => { item.scrollIntoView({ block: 'center' }); });
  await expect(notice).toBeInViewport({ ratio: 1 });
  return notice;
}

test('wide: an MCP server with code in its command is named with what to do', async ({ browser }) => {
  const { page, ext } = await extensions(browser, codeInCommand);
  await seesCodeInCommand(ext);
  await page.screenshot({ path: test.info().outputPath('extension-code-in-command-wide.png') });
});

test('narrow: a long name of an MCP server with code in its command stays on the page', async ({ browser }) => {
  const { page, ext } = await extensions(browser, codeInCommand, true);
  const notice = await seesCodeInCommand(ext);
  await expect.poll(() => notice.evaluate(item => item.scrollWidth - item.clientWidth)).toBeLessThanOrEqual(0);
  await page.screenshot({ path: test.info().outputPath('extension-code-in-command-narrow.png') });
});

test('an older App: CLAUDE.md and skills say this version does not support them yet, not that they are missing', async ({ browser }) => {
  const { ext } = await extensions(browser, olderApp);
  await expect(ext.getByText('這個版本還不支援。')).toHaveCount(2);
  await expect(ext).not.toContainText('沒有找到');
  await expect(ext).toContainText('你的 Claude 設定裡沒有擴充工具。');
  await ext.screenshot({ path: test.info().outputPath('extension-states-older-app.png') });
});

const keyedMcp: Extensions = {
  claude_md: { found: false, path: '', chars: 0, enabled: false, changed: false },
  skills: [],
  mcp_servers: [
    { id: 'mcp_fakecrm', name: 'crm-fake', transport: 'stdio', target: 'npx crm-fake-mcp', has_headers: true,
      key_names: ['FAKE_TOKEN'], enabled: true, status: 'ok', tools: ['find_customer'] },
  ],
};

for (const size of ['wide', 'narrow'] as const) {
  test(`the ${size} enabled MCP row explains how to use a changed key`, async ({ browser }) => {
    const { page, ext } = await extensions(browser, keyedMcp, size === 'narrow');
    const row = ext.getByRole('list', { name: 'MCP' }).getByRole('listitem').filter({ hasText: 'crm-fake' });
    await expect(row.getByRole('switch', { name: '啟用 crm-fake' })).toBeChecked();
    await expect(row.getByText('如果換過 Claude 設定裡的金鑰，要關掉再打開，才會用新的。', { exact: true })).toBeVisible();
    await row.scrollIntoViewIfNeeded();
    await picture(page, `mcp-reload-changed-key-${size}`, [row]);
  });
}

/** FAKE DATA: three servers that stay off for what the Agent could change before, each for another reason. */
const couldChangeBefore: Extensions = {
  claude_md: { found: false, path: '', chars: 0, enabled: false, changed: false },
  skills: [],
  mcp_servers: ([
    ['notes-fake', { reason: 'agent_could_change', part: 'program', name: '', folder: '/Users/me/work/a-folder-with-a-long-name-that-has-to-fit-on-a-narrow-screen' }],
    ['crm-fake', { reason: 'used_before' }],
    ['files-fake', { reason: 'downloads_could_change', name: '~/.npmrc' }],
  ] as const).map(([name, not_started]) => ({
    id: `mcp_${name.replace('-', '')}`, name, transport: 'stdio', target: `npx ${name}-mcp`, has_headers: false, enabled: true, status: 'error', tools: ['read_note'], not_started,
  })),
};

for (const size of ['wide', 'narrow'] as const) {
  test(`${size}: an MCP that stays off for what the Agent could change before says what it was and what to do`, async ({ browser }) => {
    const { page, ext } = await extensions(browser, couldChangeBefore, size === 'narrow');
    const row = (name: string) => ext.getByRole('list', { name: 'MCP' }).getByRole('listitem').filter({ hasText: name });
    const [notes, crm, files] = [row('notes-fake'), row('crm-fake'), row('files-fake')];
    await expect(notes).toContainText('它的程式在 Agent 以前可以改的資料夾：/Users/me/work/a-folder-with-a-long-name');
    await expect(crm).toContainText('這個名稱的 MCP 用過 Agent 以前可以改的東西，內容可能已經被改過。');
    for (const one of [notes, crm]) await expect(one).toContainText('只換位置、不換新名稱，還是會被擋。');
    await expect(files).toContainText('Agent 以前可以改這台 Mac 下載程式的地方：~/.npmrc');
    await expect(files).toContainText('裡面如果有登入金鑰，也會一起刪掉，之後要重新登入。');
    // Tall enough for all three: the page scrolls inside the window, and a picture has only what is on the screen.
    await page.setViewportSize({ width: size === 'narrow' ? 390 : 1280, height: 2400 });
    for (const one of [notes, crm, files]) {
      await expect(one).toContainText('沒有啟動');
      await expect.poll(() => one.evaluate(item => item.scrollWidth - item.clientWidth)).toBeLessThanOrEqual(0);
    }
    await picture(page, `mcp-could-change-before-${size}`, [notes, crm, files]);
  });
}
