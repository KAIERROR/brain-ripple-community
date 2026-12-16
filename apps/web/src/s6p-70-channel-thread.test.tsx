import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';

import { agentToken } from './agent-mentions.ts';
import type { AgentTask } from './agents-api.ts';
import { TaskCard } from './agents-views.tsx';
import { ChannelThreadNotice, personalAiLabel } from './personal-ai-notice.tsx';

const bridgeAgent = { id: 'agt_bridge', name: '橋接助理', kind: 'team', runtime: 'bridge' } as const;
const otherBridge = { id: 'agt_bridge2', name: '另一個', kind: 'team', runtime: 'bridge' } as const;
const cloudAgent = { id: 'agt_cloud', name: '雲端助理', kind: 'team', runtime: 'cloud' } as const;
const agents = [bridgeAgent, otherBridge, cloudAgent];
const notice = (text: string) => renderToStaticMarkup(<ChannelThreadNotice text={text} agents={agents} />);

test('composer: a company Agent on the Brain Bridge gets the sentence once; people and cloud Agents get none', () => {
  const shown = notice(agentToken(bridgeAgent) + ' 幫我整理');
  expect(shown).toContain('role="note"');
  expect(shown).toContain('<strong>' + personalAiLabel + '</strong>：這個主題最近的訊息（含這一則，最多 20 則）會交給你電腦上的 Brain Bridge，用你自己登入的 AI 帳號處理。');
  const twice = notice(agentToken(bridgeAgent) + ' ' + agentToken(otherBridge) + ' ' + agentToken(cloudAgent));
  expect(twice.split(personalAiLabel).length - 1).toBe(1);
  expect(notice(agentToken(cloudAgent) + ' 幫我整理')).toBe('');
  expect(notice('@[同事](usr_bob) 你看一下')).toBe('');
  expect(notice('沒有提到誰')).toBe('');
  // An id the list does not have (an Agent the person cannot use) shows nothing either.
  expect(notice('@[別人](agt_unknown) 幫我')).toBe('');
});

test('task card: the server\'s context_note is shown as a note; nothing without one', () => {
  const task = {
    id: 'tsk_70', status: 'queued', agent_id: 'agt_bridge', summary: null, error_message: null,
    executor: { runtime: 'bridge', bridge_id: null, engine: null, account: null, model_used: null },
    handoff: { task: { title: '幫我回覆' }, action_level: 'A0', data_level: 'internal', entry: { kind: 'channel' } },
  } as unknown as AgentTask;
  const note = '這次只帶了你這一則訊息，沒有帶前面的討論（這個 Agent 不能讀機密資料）。';
  expect(renderToStaticMarkup(<TaskCard task={{ ...task, context_note: note }} agentName="橋接助理" />))
    .toContain('<p class="task-context-note" role="note">' + note + '</p>');
  expect(renderToStaticMarkup(<TaskCard task={{ ...task, context_note: null }} agentName="橋接助理" />)).not.toContain('task-context-note');
  expect(renderToStaticMarkup(<TaskCard task={task} agentName="橋接助理" />)).not.toContain('task-context-note');
});
