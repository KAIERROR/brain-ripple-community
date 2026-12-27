import type * as React from 'react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import type { Approval } from '@brain-ripple/contracts/a2a';
import type { Agent } from '@brain-ripple/contracts/agents';

const tauri = vi.hoisted(() => ({ desktop: true, invoke: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>() }));
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => tauri.desktop,
  invoke: (cmd: string, args?: unknown) => cmd === 'desktop_protocol' ? import('../desktop-ipc.tsx').then(ipc => ipc.DESKTOP_PROTOCOL) : tauri.invoke(cmd, args),
}));
// AllowApp is called as a plain function: one state, kept here between two calls, and its effect runs at once.
const kept = vi.hoisted((): { value: unknown } => ({ value: undefined }));
vi.mock('react', async original => ({
  ...await original<typeof React>(),
  useState: () => [kept.value, (next: unknown) => { kept.value = next; }],
  useEffect: (effect: () => unknown) => { effect(); },
}));

const { AllowApp, allowAppLabel, allowAppNote } = await import('./allow-app.tsx');
const { allowAppMac, inCurrentConversation } = await import('./card-rules.ts');
const { resetDesktopReady } = await import('../desktop-ipc.tsx');

const now = Date.parse('2026-12-22T06:00:00.000Z');
const step: NonNullable<Approval['computer_use']> = {
  app: { bundle_id: 'com.apple.Safari', name: 'Safari' }, act: 'click', target: '「下一步」按鈕', text_preview: null,
};
/** A Computer Use step card waiting for Alice, opened by her Mac brg_1, in her DM with her own Agent. */
const card: Parameters<typeof allowAppMac>[0] = {
  kind: 'computer_use', computer_use: step, bridge_id: 'brg_1', status: 'pending', expires_at: '2026-12-22T06:10:00.000Z',
  origin_user_id: 'usr_alice', agent_id: 'agt_mine',
};
const mine: Pick<Agent, 'id' | 'kind' | 'owner_id'> = { id: 'agt_mine', kind: 'personal', owner_id: 'usr_alice' };
const onPress = vi.fn();
type Shown = ReactElement<{ children: [ReactElement<{ children: string; disabled: boolean; onClick: (event: unknown) => void }>, ReactElement<{ children: string }>] }> | null;
const render = (mac: string | null) => AllowApp({ cardId: 'apr_1', mac, disabled: false, onPress }) as Shown;
/** What the card shows once the app has answered, for this card in this DM. */
async function shown(approval = card, dmAgent = mine, me = 'usr_alice', current = true) {
  const mac = allowAppMac(approval, dmAgent, me, current, now);
  render(mac);
  await new Promise(resolve => setTimeout(resolve, 20));
  return render(mac);
}

beforeEach(() => {
  tauri.desktop = true;
  kept.value = undefined;
  onPress.mockReset();
  resetDesktopReady();
  tauri.invoke.mockReset();
  tauri.invoke.mockResolvedValue({ bridge_id: 'brg_1', repair_needed: false });
});
afterEach(() => { resetDesktopReady(); });

test('own Agent DM on the Mac that opened the step card: the allow-this-App button shows with its note', async () => {
  const [button, note] = (await shown())?.props.children ?? [];
  expect(button?.props.children).toBe(allowAppLabel);
  expect(allowAppLabel).toBe('這次對話、這個 App 都允許');
  expect(note?.props.children).toBe(allowAppNote);
  expect(allowAppNote).toBe('24 小時內，這位 Agent 在這段對話裡操作這個 App 的步驟都不會再問；密碼和驗證碼照樣每次問。要收回：到「設定 › 這台 Mac › 讓 AI 操作電腦」按「收回」，或回到交辦這件工作的那段對話，開新對話並送出第一則訊息。');
  const press = { detail: 1, clientX: 30, clientY: 12, currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 80, height: 24 }) } };
  button?.props.onClick(press);
  expect(onPress).toHaveBeenCalledWith(press);
  // Its own DM with the person's 幕僚 counts the same.
  expect(await shown({ ...card, agent_id: 'agt_staff' }, { id: 'agt_staff', kind: 'staff', owner_id: 'usr_alice' })).not.toBeNull();
});

test('a step card opened by another Mac shows no allow-this-App button', async () => {
  tauri.invoke.mockResolvedValue({ bridge_id: 'brg_2', repair_needed: false });
  expect(await shown()).toBeNull();
});

test('the step that fills a password or a code shows no allow-this-App button', async () => {
  for (const field of ['password', 'totp'] as const) {
    expect(await shown({ ...card, computer_use: { ...step, act: 'fill', fill: { item_name: '公司信箱', field, site: 'mail.example.com' } } }), field).toBeNull();
  }
  expect(tauri.invoke).not.toHaveBeenCalled();
  // Filling the user name is not asked every time, so it may be allowed.
  expect(await shown({ ...card, computer_use: { ...step, act: 'fill', fill: { item_name: '公司信箱', field: 'username', site: 'mail.example.com' } } })).not.toBeNull();
});

test('in a team Agent DM the step card shows no allow-this-App button', async () => {
  expect(await shown({ ...card, agent_id: 'agt_team' }, { id: 'agt_team', kind: 'team', owner_id: 'usr_alice' })).toBeNull();
  expect(tauri.invoke).not.toHaveBeenCalled();
});

test('in a DM with an Agent someone else owns the step card shows no allow-this-App button', async () => {
  expect(await shown({ ...card, agent_id: 'agt_bobs' }, { id: 'agt_bobs', kind: 'personal', owner_id: 'usr_bob' })).toBeNull();
  // Nor a card that belongs to another DM than the one it is shown in.
  expect(await shown({ ...card, agent_id: 'agt_other' })).toBeNull();
  expect(tauri.invoke).not.toHaveBeenCalled();
});

test('a step card above the newest new-conversation line shows no allow-this-App button', async () => {
  // msg_1 asked; msg_2 started a new conversation; msg_3 followed it.
  const asked = [{ id: 'msg_1' }, { id: 'msg_2', context_start: true }, { id: 'msg_3' }];
  expect(await shown(card, mine, 'usr_alice', inCurrentConversation(asked, 'msg_1'))).toBeNull();
  expect(tauri.invoke).not.toHaveBeenCalled();
  // The message that started it and the ones after it are in the current conversation.
  expect(await shown(card, mine, 'usr_alice', inCurrentConversation(asked, 'msg_2'))).not.toBeNull();
  expect(await shown(card, mine, 'usr_alice', inCurrentConversation(asked, 'msg_3'))).not.toBeNull();
  // A message not in this DM is in no conversation of it.
  expect(await shown(card, mine, 'usr_alice', inCurrentConversation(asked, 'msg_other'))).toBeNull();
});

test('a card the person cannot decide shows no allow-this-App button', async () => {
  expect(await shown({ ...card, origin_user_id: 'usr_bob' })).toBeNull();
  expect(await shown({ ...card, hidden: true })).toBeNull();
  expect(tauri.invoke).not.toHaveBeenCalled();
});

test('a step card already decided or past its time shows no allow-this-App button', async () => {
  expect(await shown({ ...card, status: 'approved' })).toBeNull();
  expect(await shown({ ...card, expires_at: '2026-12-22T05:59:59.000Z' })).toBeNull();
  expect(tauri.invoke).not.toHaveBeenCalled();
});

test('an ordinary approval card or an MCP card never shows the allow-this-App button', async () => {
  expect(await shown({ ...card, kind: 'action', computer_use: null, bridge_id: null })).toBeNull();
  expect(await shown({ ...card, kind: undefined, computer_use: undefined, bridge_id: undefined })).toBeNull();
  expect(tauri.invoke).not.toHaveBeenCalled();
});

test('in a browser the step card shows no allow-this-App button and the app is not asked', async () => {
  tauri.desktop = false;
  expect(await shown()).toBeNull();
  expect(tauri.invoke).not.toHaveBeenCalled();
});

test('when this Mac must pair again the step card shows no allow-this-App button', async () => {
  tauri.invoke.mockResolvedValue({ bridge_id: 'brg_1', repair_needed: true });
  expect(await shown()).toBeNull();
});

test('when the app cannot say which Mac it is the step card shows no allow-this-App button', async () => {
  tauri.invoke.mockRejectedValue('refused');
  expect(await shown()).toBeNull();
});
