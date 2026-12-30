import type * as React from 'react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const tauri = vi.hoisted(() => ({ desktop: true, behind: 0, invoke: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>() }));
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => tauri.desktop,
  invoke: (cmd: string, args?: unknown) => cmd === 'desktop_protocol' ? import('../desktop-ipc.tsx').then(ipc => ipc.DESKTOP_PROTOCOL - tauri.behind) : tauri.invoke(cmd, args),
}));
// AllowTool is called as a plain function: one state, kept here between two calls, and its effect runs at once.
const kept = vi.hoisted((): { value: unknown; stop: unknown } => ({ value: undefined, stop: undefined }));
vi.mock('react', async original => ({
  ...await original<typeof React>(),
  useState: () => [kept.value, (next: unknown) => { kept.value = next; }],
  useEffect: (effect: () => unknown) => { kept.stop = effect(); },
}));

const { AllowTool, allowToolNote } = await import('./allow-tool.tsx');
const { resetDesktopReady } = await import('../desktop-ipc.tsx');
const { setSigner } = await import('../human-press.ts');

const card = { id: 'apr_1', created_at: '2026-12-16T01:02:03.456Z' };
const onPress = vi.fn<(human: Promise<string | undefined>) => void>();
const render = (opener: string | undefined, disabled = false) =>
  AllowTool({ card: { ...card, allow_tool_bridge_id: opener }, disabled, onPress }) as
    ReactElement<{ children: [ReactElement<{ children: string; disabled: boolean; onClick: (event: unknown) => void }>, ReactElement<{ children: string }>] }> | null;
/** What the card shows once the app has answered. */
async function shown(opener: string | undefined) {
  render(opener);
  await new Promise(resolve => setTimeout(resolve, 20));
  return render(opener);
}

beforeEach(() => {
  tauri.desktop = true;
  tauri.behind = 0;
  kept.value = undefined;
  onPress.mockReset();
  resetDesktopReady();
  tauri.invoke.mockReset();
  tauri.invoke.mockResolvedValue({ bridge_id: 'brg_1', repair_needed: false });
});
afterEach(() => { resetDesktopReady(); });

test('開卡的那台 Mac：出現按鈕，旁邊說清楚 24 小時內都不再問', async () => {
  expect(render('brg_1'), 'before the app answered').toBeNull();
  const [button, note] = (await shown('brg_1'))?.props.children ?? [];
  expect(button?.props.children).toBe('這次對話、這個工具都允許');
  expect(note?.props.children).toBe(allowToolNote);
  expect(allowToolNote).toBe('24 小時內，這位 Agent 在這段對話裡用這個工具時，不管內容是什麼都不會再問。讀過機密資料或雲端硬碟的工作，仍然每次都問。要收回：到「設定 › 這台 Mac › 讓 AI 操作電腦」按「收回」，或回到交辦這件工作的那段對話，開新對話並送出第一則訊息。');
  expect(render('brg_1', true)?.props.children[0].props.disabled).toBe(true);
});

test('按下去：請 App 簽這張卡的 conversation_tool，證明交給卡片送出', async () => {
  const proof = 'P'.repeat(86);
  const button = (await shown('brg_1'))?.props.children[0];
  tauri.invoke.mockReset();
  tauri.invoke.mockResolvedValue({ proof, bridge_id: 'brg_1' });
  setSigner({ tenant_id: 'tnt_belltech', user_id: 'usr_alice' });
  try {
    const rect = { left: 10, top: 5, width: 80, height: 24 };
    button?.props.onClick({ detail: 1, clientX: 30, clientY: 12, currentTarget: { getBoundingClientRect: () => rect } });
    expect(onPress).toHaveBeenCalledTimes(1);
    await expect(onPress.mock.calls[0]?.[0]).resolves.toBe(proof);
    const fields = { kind: 'approval', id: 'apr_1', answer: 'approve', scope: 'conversation_tool', tenant_id: 'tnt_belltech', user_id: 'usr_alice', issued_at: card.created_at };
    expect(tauri.invoke.mock.calls).toEqual([['desktop_confirm', { input: { fields, click: { detail: 1, x: 30, y: 12, rect } } }]]);
  } finally {
    setSigner(undefined);
  }
});

test('卡上沒有 allow_tool_bridge_id：不出現，也不問 App', async () => {
  expect(await shown(undefined)).toBeNull();
  expect(tauri.invoke).not.toHaveBeenCalled();
});

test('別台 Mac 開的卡：不出現', async () => {
  expect(await shown('brg_2')).toBeNull();
});

test('這台 Mac 沒有配對：不出現', async () => {
  tauri.invoke.mockResolvedValue({ bridge_id: null, repair_needed: false });
  expect(await shown('brg_1')).toBeNull();
});

test('這台 Mac 需要重新配對：不出現', async () => {
  tauri.invoke.mockResolvedValue({ bridge_id: 'brg_1', repair_needed: true });
  expect(await shown('brg_1')).toBeNull();
});

test('讀不到這台 Mac 的 Bridge：不出現', async () => {
  tauri.invoke.mockRejectedValue('refused');
  expect(await shown('brg_1')).toBeNull();
});

test('App 的協定太舊：不出現，也不問 this_bridge', async () => {
  tauri.behind = 1;
  expect(await shown('brg_1')).toBeNull();
  expect(tauri.invoke).not.toHaveBeenCalled();
});

test('瀏覽器裡：不出現', async () => {
  tauri.desktop = false;
  expect(await shown('brg_1')).toBeNull();
  expect(tauri.invoke).not.toHaveBeenCalled();
});

test('換成另一張卡：上一張的答案不算', async () => {
  expect(await shown('brg_1')).not.toBeNull();
  expect(render('brg_2')).toBeNull();
});

test('卡片先收起來：晚到的回答不再寫進去', async () => {
  render('brg_1');
  (kept.stop as () => void)();
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(kept.value).toBeUndefined();
});
