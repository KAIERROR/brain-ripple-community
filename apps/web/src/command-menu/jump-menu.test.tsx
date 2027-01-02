// The jump menu in the app: its shortcut, and what it is told about lists that are on their way or did not come. The menu
// itself is a stand-in here (command-menu.test.tsx has it). FAKE data only.
import { act, useState } from 'react';
import type { ReactNode } from 'react';
import { afterEach, expect, test, vi } from 'vitest';

import { installFakeDom } from '../agent-thread/fake-dom.ts';
import type { CommandMenu } from './command-menu.tsx';

type MenuProps = Parameters<typeof CommandMenu>[0];
const menu = vi.hoisted((): { props?: unknown } => ({}));
vi.mock('./command-menu.tsx', () => ({
  CommandMenu: (props: MenuProps) => {
    menu.props = props;
    return props.open ? <div role="dialog" aria-label="menu" /> : null;
  },
}));
const page = installFakeDom();
const { createRoot } = await import('react-dom/client');
const { JumpMenu } = await import('./jump-menu.tsx');

type Props = Parameters<typeof JumpMenu>[0];
const shown = () => menu.props as MenuProps;
const can: Props['can'] = {
  claimWork: false, manageMembers: false, invite: false, createChannel: false, browsePublic: false, createTeamAgent: false,
  createProject: false, createDepartment: false,
};
/** Lists that never came, both reads failed. */
const chatFailed: Props['chat'] = {
  channels: [], dms: [], memberMap: new Map(), unread: new Map(), listed: false, error: '服務暫時忙碌，請稍後再試。', refresh: () => Promise.resolve(),
};
const agentsFailed: Props['agents'] = { agents: [], openTasksRead: 'failed', refresh: () => Promise.resolve() };
const agent = (id: string, kind: 'staff' | 'personal', owner: string) =>
  ({ id, name: id, kind, owner_id: owner }) as Props['agents']['agents'][number];

let close = () => { /* set by show */ };
afterEach(() => { act(() => { close(); }); vi.unstubAllGlobals(); });

function show({ beside, ...over }: Partial<Props> & { beside?: ReactNode } = {}) {
  const box = page.createElement('div');
  page.body.appendChild(box);
  const root = createRoot(box as unknown as Element);
  close = () => { root.unmount(); page.body.removeChild(box); };
  function Page(props: Partial<Props>) {
    const [open, setOpen] = useState(false);
    return <><input />{beside}<JumpMenu open={open} onOpen={setOpen} onPick={vi.fn()} me="usr_alice" chat={chatFailed} agents={agentsFailed}
      units={{ status: 'ready', items: [] }} can={can} {...props} /></>;
  }
  const render = (props: Partial<Props>) => { act(() => { root.render(<Page {...props} />); }); };
  render(over);
  box.all(node => node.tagName === 'INPUT')[0]?.focus();
  return { box, render };
}
/** Ctrl K where the focus is, on a Zhuyin keyboard. */
const ctrlK = (more: { isComposing?: boolean } = {}) => {
  act(() => {
    page.activeElement.send('keydown',
      { key: 'ㄜ', code: 'KeyK', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, isComposing: false, keyCode: 75, ...more });
  });
};

test('its shortcut opens it from a box that is being typed in, and closes it; not while a character is being chosen', () => {
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' });
  show();
  ctrlK({ isComposing: true });
  expect(shown().open).toBe(false);
  ctrlK();
  expect(shown().open).toBe(true);
  ctrlK();
  expect(shown().open).toBe(false);
});

test('it does not open over a question', () => {
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' });
  show({ beside: <div role="alertdialog" /> });
  ctrlK();
  expect(shown().open).toBe(false);
});

test('a list that did not come is on its way again from 「重試」 until the answer', async () => {
  let answer = () => { /* set by the read */ };
  const refresh = vi.fn(() => new Promise<void>(resolve => { answer = resolve; }));
  show({ chat: { ...chatFailed, refresh } });
  const reading = () => [shown().source.chatReading, shown().source.agentsReading];
  expect(reading()).toEqual(['error', 'error']);
  act(() => { shown().onRetry('chat'); });
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(reading()).toEqual(['loading', 'error']);
  await act(async () => { answer(); await Promise.resolve(); });
  expect(reading()).toEqual(['error', 'error']);
});

test('a list still on its way is not missing, and one that came before a failure is still there', () => {
  const { render } = show({ chat: { ...chatFailed, error: '' }, agents: { ...agentsFailed, openTasksRead: 'loading' } });
  expect([shown().source.chatReading, shown().source.agentsReading]).toEqual(['loading', 'loading']);
  render({ chat: { ...chatFailed, listed: true }, agents: { ...agentsFailed, agents: [agent('agt_mine', 'personal', 'usr_alice')] } });
  expect([shown().source.chatReading, shown().source.agentsReading]).toEqual(['ready', 'ready']);
});

test('only my own 幕僚 is in the menu', () => {
  const agents = [agent('agt_a', 'staff', 'usr_alice'), agent('agt_b', 'staff', 'usr_bob'), agent('agt_c', 'personal', 'usr_alice')];
  show({ agents: { ...agentsFailed, agents } });
  expect(shown().source.agents.map(({ id }) => id)).toEqual(['agt_a', 'agt_c']);
});
