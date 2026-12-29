// The chat's message for a card that waits for a decision says what the card says, so it is drawn as the card is: the
// Agent it opens with by name, then plain words. Three places show it. FAKE data only.
import type { DmThreadMessage } from '@brain-ripple/contracts/dm';
import { dmCutNotice } from '@brain-ripple/contracts/dm';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';

import { Turn } from '../agent-thread/agent-dm.tsx';
import type { DmApi } from '../agent-thread/dm-api.ts';
import { PastThread } from '../agent-thread/past-agent-dm.tsx';
import type { Agent, AgentsApi, AgentTask, StaffMessage } from '../agents-api.ts';
import { StaffChat } from '../agents-views.tsx';
import { createMockAgents } from '../mock-agents.ts';
import type { AgentsState } from '../use-agents.ts';

const opening = '@[假助理](agt_fake_writer)';
const rest = ' 要執行需要你核准的動作（A3）：claude.Bash\n看 [[kb:doc_fake|安全說明]] 和 @[假同事](agt_fake_other)，https://docs.test/a，方向';
const body = opening + rest + '\u202E字';
const plain = (html: string) => `<bdi dir="ltr" class="plain-words">${html}</bdi>`;
const drawn = (html: string) => '<p class="body"><span class="mention agent" data-agent="agt_fake_writer">@' + plain('假助理') + '</span>'
  + plain(html) + '</p>';
const expected = drawn(rest + '<mark class="unseen">U+202E</mark>字');

const message = { id: 'stm_card', owner_id: 'usr_fake_a', agent_id: 'agt_fake_writer', role: 'staff', body, task_id: null,
  approval_id: 'apr_fake', created_at: '2026-12-28T03:00:00.000Z' } as StaffMessage;
const writer = { id: 'agt_fake_writer', name: '假助理', kind: 'personal', owner_id: 'usr_fake_a' } as Agent;
const turn = (item: StaffMessage, tasks: AgentTask[] = []) => renderToStaticMarkup(
  <Turn item={item} agent={writer} me="usr_fake_a" dm={{} as DmApi} stoppedHere={false} shown={[item]} live={new Map()} extra={undefined}
    agents={{ tasks: new Map(tasks.map(task => [task.id, task])), approvals: [] } as unknown as AgentsState}
    decided={new Map()} onDecided={vi.fn()} onRetry={vi.fn()} onCopy={vi.fn()} onGrow={vi.fn()} />);

test('the staff chat draws the message of a card as plain words after the name it opens with', () => {
  const staff = { id: 'agt_fake_staff', name: '我的幕僚', kind: 'staff', owner_id: 'usr_fake_a', my_use: 'assign', runtime: 'cloud' } as unknown as Agent;
  const state = {
    agents: [staff], agentMap: new Map([[staff.id, staff]]), tasks: new Map(), openTasks: [], approvals: [], loaded: true,
    staff: [{ ...message, agent_id: null }],
    remember: vi.fn(), report: vi.fn(), addStaff: vi.fn(), settle: vi.fn(), reloadAgents: vi.fn(),
    api: createMockAgents({ id: 'usr_fake_a', name: '假使用者' }),
  } as unknown as AgentsState;
  expect(renderToStaticMarkup(<StaffChat agents={state} channels={[]} context={{}} subscribe={() => () => undefined} />)).toContain(expected);
});

test('a direct message with an Agent draws the message of a card as plain words after the name it opens with', () => {
  expect(turn(message)).toContain(expected);
});

test('the record of an Agent no longer usable draws the message of a card as plain words after the name it opens with', () => {
  expect(renderToStaticMarkup(<PastThread more={false} agents={{ api: {} as AgentsApi, tier: 'inner' }}
    items={[message as DmThreadMessage]} />)).toContain(expected);
});

test('the message of a card that ends like a reply cut short stays plain words', () => {
  const task = { id: 'tsk_fake', status: 'done', result: '完整結果（假資料）' } as unknown as AgentTask;
  const ending = { ...message, body: opening + rest + dmCutNotice, task_id: task.id };
  // The same words without a card are such a reply, so only the card keeps them plain.
  expect(turn({ ...ending, approval_id: null }, [task])).toContain('dm-cut-notice');
  const html = turn(ending, [task]);
  expect(html).toContain(drawn(rest + dmCutNotice));
  expect(html).not.toContain('dm-cut-notice');
});
