import type { ReactElement } from 'react';
import { expect, test } from 'vitest';

import type { Agent, AgentDetail } from './agents-api.ts';
import { AgentSettings } from './agents-views.tsx';

const save = () => Promise.resolve();
const api = { updateModelSettings: save, updateAvatar: save, updateTitle: save } as never;
const agent = (id: string) => ({ id, name: '測試 Agent', kind: 'personal', owner_id: 'usr_alice' }) as Agent;
const detail = (id: string) => ({ id, runtime: 'bridge', model: { engine: 'claude', model: 'opus' } }) as AgentDetail;

/** The keys of the forms AgentSettings renders, for the owner of Agent `id`. */
function formKeys(id: string) {
  const tree = AgentSettings({ agent: agent(id), detail: detail(id), canEdit: true, api, onModelSave: save, onAvatarSave: save,
    onTitleSave: save });
  const children = (tree as ReactElement<{ children: unknown[] }>).props.children;
  return children.filter((child): child is ReactElement => !!child && typeof child === 'object').map(child => child.key);
}

test('the 模型設定, 形象 and 職稱 forms on an Agent page have different keys, and both change with the Agent', () => {
  const one = formKeys('agt_one');
  expect(one).toHaveLength(3);
  expect(new Set(one).size).toBe(3);
  // The keys still reset each form when the page moves to another Agent.
  const two = formKeys('agt_two');
  expect(two).toHaveLength(3);
  expect(one.filter(key => two.includes(key))).toEqual([]);
});
