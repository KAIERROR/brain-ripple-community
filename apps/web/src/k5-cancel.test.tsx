import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, test, vi } from 'vitest';

import type { AgentTask, Approval } from './agents-api.ts';

const tauri = vi.hoisted(() => ({ invoke: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>() }));
// The app answers the version check (desktop-ipc.tsx) with the same version; other calls go to the mock.
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => true,
  invoke: (cmd: string, args?: unknown) => cmd === 'desktop_protocol' ? import('./desktop-ipc.tsx').then(ipc => ipc.DESKTOP_PROTOCOL) : tauri.invoke(cmd, args),
}));

const { ApprovalCard, TaskCard } = await import('./agents-views.tsx');
const { HumanPressRefused } = await import('./human-press.ts');
const { cancelAll, cancelOne } = await import('./request-groups.ts');

const press = { detail: 1, clientX: 30, clientY: 12, currentTarget: { getBoundingClientRect: () => ({ left: 10, top: 5, width: 80, height: 24 }) } };
interface Props { children?: ReactNode; onClick?: (event: typeof press) => void }

/** The <button> whose text is `name`, found in the tree the card returned. */
function button(tree: ReactNode, name: string): Props | undefined {
  if (Array.isArray(tree)) return tree.map(item => button(item as ReactNode, name)).find(Boolean);
  if (!tree || typeof tree !== 'object' || !('props' in tree)) return undefined;
  const element = tree as ReactElement<Props>;
  if (element.type === 'button' && element.props.children === name) return element.props;
  return button(element.props.children, name);
}

beforeEach(() => {
  tauri.invoke.mockReset();
  // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
  tauri.invoke.mockImplementation(cmd => cmd === 'confirm_human_click' ? Promise.reject({ code: 'not_human', message: '這個點擊不是真人操作，已拒絕。' }) : Promise.resolve(false));
});

const approval: Approval = {
  id: 'apr_1', tenant_id: 'tnt_x', task_id: 'tsk_1', agent_id: 'agt_pm', origin_user_id: 'usr_alice',
  action: '對外寄出郵件', detail: '寄給客戶', status: 'pending', decided_by: null, decided_at: null,
  created_at: '2026-12-04T01:00:00.000Z', expires_at: '2099-01-01T00:00:00.000Z', hidden: true,
};
const task = {
  id: 'tsk_1', status: 'running', agent_id: 'agt_pm', summary: null, error_message: null,
  executor: { runtime: 'bridge', bridge_id: null, engine: 'claude', account: 'personal', model_used: null },
  handoff: { task: { title: '整理訪談' }, action_level: 'A1', data_level: 'internal' },
} as unknown as AgentTask;

/** Runs a component with a hook as React does and hands back what it rendered. */
function rendered(component: () => ReactNode): ReactNode {
  let tree: ReactNode;
  function Shown() {
    tree = component();
    return null;
  }
  renderToStaticMarkup(<Shown />);
  return tree;
}

async function pressCancel(tree: ReactNode, onCancel: ReturnType<typeof vi.fn<(human: Promise<void>) => void>>, name: string) {
  const cancel = button(tree, name);
  expect(cancel?.onClick).toBeTypeOf('function');
  cancel?.onClick?.(press);
  expect(onCancel).toHaveBeenCalledOnce();
  const human = onCancel.mock.calls[0]?.[0];
  await expect(human).rejects.toBeInstanceOf(HumanPressRefused);
  await expect(human).rejects.toThrow('這個點擊不是真人操作，已拒絕。');
  expect(tauri.invoke).toHaveBeenCalledWith('confirm_human_click', expect.objectContaining({ action: 'stop' }));
}

test('幕僚 approval card: 取消工作 hands on the app\'s refusal, never a press that is let through', async () => {
  const onCancel = vi.fn<(human: Promise<void>) => void>();
  await pressCancel(rendered(() => ApprovalCard({ approval, agentName: '一位你看不到的 Agent', me: 'usr_alice', busy: false, onDecide: vi.fn(), onCancel })), onCancel, '取消工作');
});

test('task card: 停止 hands on the app\'s refusal, never a press that is let through', async () => {
  const onCancel = vi.fn<(human: Promise<void>) => void>();
  await pressCancel(TaskCard({ task, agentName: '助理', onCancel }), onCancel, '停止');
});

test('the task card shows its start and last step instead of its update time', () => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse('2026-12-28T18:00:00.000Z'));
  try {
    const dated = { ...task, started_at: '2026-12-28T17:48:00.000Z', last_step_at: '2026-12-28T17:57:00.000Z',
      updated_at: '2026-12-28T17:59:00.000Z' };
    const html = renderToStaticMarkup(<TaskCard task={dated} agentName="助理" />);
    expect(html.replace(/<[^>]*>/gu, '')).toContain('開始了 12 分鐘・上次回報步驟 3 分鐘前');
  } finally {
    vi.useRealTimers();
  }
});

const refused = () => {
  const human = Promise.reject(new HumanPressRefused('這個點擊不是真人操作，已拒絕。'));
  human.catch(() => { /* awaited below */ });
  return human;
};
const fakeApi = () => ({
  cancelTask: vi.fn((id: string) => Promise.resolve({ ...task, id, status: 'cancelled' } as AgentTask)),
  task: vi.fn((id: string) => Promise.resolve({ ...task, id })),
});

test('停止 on a task card and 取消工作 on the 幕僚 approval card: a refused press cancels nothing; a confirmed one cancels', async () => {
  const api = fakeApi();
  const remember = vi.fn();
  await expect(cancelOne(api, 'tsk_1', remember, refused())).rejects.toBeInstanceOf(HumanPressRefused);
  expect(api.cancelTask).not.toHaveBeenCalled();
  expect(remember).not.toHaveBeenCalled();
  await cancelOne(api, 'tsk_1', remember, Promise.resolve());
  expect(api.cancelTask).toHaveBeenCalledWith('tsk_1');
  expect(remember).toHaveBeenCalledOnce();
});

test('全部取消: a refused press cancels none of the request\'s tasks; a confirmed one cancels them all', async () => {
  const api = fakeApi();
  const remember = vi.fn();
  const tasks: AgentTask[] = [
    { ...task, created_at: '2026-12-04T01:00:00.000Z', handoff: { ...task.handoff, hop: 2 } },
    { ...task, id: 'tsk_2', created_at: '2026-12-04T01:01:00.000Z', handoff: { ...task.handoff, hop: 2 } },
  ];
  await expect(cancelAll(api, tasks, remember, refused())).rejects.toBeInstanceOf(HumanPressRefused);
  expect(api.cancelTask).not.toHaveBeenCalled();
  await cancelAll(api, tasks, remember, Promise.resolve());
  expect(api.cancelTask.mock.calls.map(call => call[0])).toEqual(['tsk_1', 'tsk_2']);
});
