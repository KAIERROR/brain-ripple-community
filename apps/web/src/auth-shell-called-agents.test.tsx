// The real App and sign-in shell at a channel, with the preview's fake data: the rows of the Agents called follow who is
// signed in.
import type { SessionUser } from '@brain-ripple/contracts/auth';
import type { Message } from '@brain-ripple/contracts/chat';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { mockAppProps } from './mock-app.ts';
import { createMockChat } from './mock-chat.ts';
import { createMockWorkspace } from './mock-workspace.ts';
import { openPage } from './test-page.ts';

// The editor can mount before the channel list arrives and needs a real browser.
vi.mock('./composer/rich-input.tsx', async (original) => ({ ...await original<object>(), RichInput: () => null }));

const alice: SessionUser = { id: 'usr_alice', name: '小艾' };
const signInButton = '用 Google 帳號登入';
const stop = '停止工作：研究助理';
const body = '請幫忙整理';

/** The server knows only who is signed in; everything else on the page comes from the preview's fake data. */
function fakeSession() {
  let signedIn: SessionUser | undefined = alice;
  vi.stubGlobal('fetch', (path: string) => {
    const [route = ''] = path.split('?');
    const reply = (status: number, answer: unknown) => Promise.resolve(new Response(JSON.stringify(answer), { status }));
    if (route === '/api/auth/get-session') return reply(200, signedIn ? { user: signedIn, session: { activeOrganizationId: 'tnt_belltech' } } : null);
    if (route === '/api/auth/sign-out') { signedIn = undefined; return reply(200, { success: true }); }
    return reply(404, { error: { code: 'NOT_FOUND' } });
  });
}

let close: () => void = () => undefined;
// React looks for a page when it loads, so each test loads it after openPage.
beforeEach(() => { vi.resetModules(); });
// The page and the server stay until the next test puts its own in place: React may still finish work for the closed one.
afterEach(() => { close(); close = () => undefined; });

/** Opens an archived channel with a message that called Agents from the signed-in person. */
async function openChannel() {
  fakeSession();
  const chat = createMockChat(alice);
  const channel = (await chat.channels()).find(item => item.archived);
  if (!channel) throw new Error('mock has an archived channel');
  const written: Message = {
    id: 'msg_1', channel_id: channel.id, topic: '一般', body, author_id: alice.id, mentions: [], created_at: '2026-12-01T01:00:00.000Z',
    edited_at: null, kind: 'user', via_agent_id: null, deleted_at: null, deleted_by: null, files: [], refs: [],
  };
  vi.spyOn(chat, 'messages').mockResolvedValue({ items: [written], has_more: false });
  const workspace = createMockWorkspace(alice);
  workspace.called(written);

  const page = openPage('#/channel/' + channel.id);
  const { createRoot } = await import('react-dom/client');
  const { App } = await import('./app.tsx');
  const root = createRoot(page.root);
  close = () => { root.unmount(); };
  root.render(<App {...mockAppProps()} chatApi={() => chat} agentsApi={() => workspace.agents} />);
  await vi.waitFor(() => { expect(page.shown()).toContain(body); }, 10_000);
  return page;
}

test("the channel page shows the signed-in person's rows, and signing out takes them off the screen", async () => {
  const page = await openChannel();
  await vi.waitFor(() => { expect(page.shown()).toContain(stop); }, 10_000);
  page.press('帳號：' + alice.name);
  await vi.waitFor(() => { page.press('登出'); }, 10_000);
  await vi.waitFor(() => { expect(page.shown()).toContain(signInButton); }, 10_000);
  expect(page.shown()).not.toContain(stop);
});
