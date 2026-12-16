import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';

import { AgentModelSettings, fallbackProblem, ModelFallbackFields, modelText } from './agent-model-settings.tsx';

const nothing = () => { /* rendering only */ };
const save = () => Promise.resolve();

test('a fallback equal to the main model, two equal fallbacks, more than two or a bad name cannot be saved', () => {
  const main = { engine: 'claude' as const, model: 'opus' };
  expect(fallbackProblem(main, [])).toBe('');
  expect(fallbackProblem(main, [{ engine: 'codex', model: '' }, { engine: 'claude', model: 'sonnet' }])).toBe('');
  expect(fallbackProblem(main, [{ engine: 'claude', model: 'opus' }])).toBe('備用模型不能和主模型一樣。');
  expect(fallbackProblem(main, [{ engine: 'codex', model: '' }, { engine: 'codex', model: '' }])).toBe('兩個備用模型不能一樣。');
  expect(fallbackProblem(main, [{ engine: 'codex', model: 'a' }, { engine: 'codex', model: 'b' }, { engine: 'codex', model: 'c' }]))
    .toBe('備用模型最多 2 個。');
  expect(fallbackProblem(main, [{ engine: 'codex', model: 'bad name' }])).toContain('模型名稱');
});

test('the fields: 推理強度 with 引擎預設 first; at most two fallbacks, then no 加入 button; the problem is shown', () => {
  const one = renderToStaticMarkup(<ModelFallbackFields main={{ engine: 'claude', model: '' }} effort={null}
    fallbacks={[{ engine: 'codex', model: '' }]} onEffort={nothing} onFallbacks={nothing} />);
  expect(one).toMatch(/推理強度<select><option value="" selected="">引擎預設<\/option><option value="low">低<\/option><option value="medium">中<\/option><option value="high">高<\/option>/);
  expect(one).toContain('第 1 個備用：引擎');
  expect(one).toContain('加入備用模型');
  expect(one).not.toContain('role="alert"');
  const two = renderToStaticMarkup(<ModelFallbackFields main={{ engine: 'claude', model: '' }} effort="high"
    fallbacks={[{ engine: 'codex', model: '' }, { engine: 'claude', model: '' }]} onEffort={nothing} onFallbacks={nothing} />);
  expect(two).not.toContain('加入備用模型');
  expect(two).toContain('備用模型不能和主模型一樣。');
});

test('the Agent page shows what is set; only those who may change it get 修改; cloud Agents show nothing', () => {
  const agent = { runtime: 'bridge' as const, model: { engine: 'claude' as const, model: 'opus' }, reasoning_effort: 'medium' as const,
    fallback_models: [{ engine: 'codex' as const, model: 'gpt-5' }, { engine: 'claude' as const, model: '' }] };
  const owner = renderToStaticMarkup(<AgentModelSettings agent={agent} canEdit onSave={save} />);
  expect(owner).toContain('Claude · opus');
  expect(owner).toContain('<dd>中</dd>');
  expect(owner).toContain('Codex · gpt-5，然後 Claude（帳號預設）');
  expect(owner).toContain('修改模型設定');
  expect(renderToStaticMarkup(<AgentModelSettings agent={agent} canEdit={false} onSave={save} />)).not.toContain('修改模型設定');
  const blank = renderToStaticMarkup(<AgentModelSettings agent={{ runtime: 'bridge', model: { engine: 'codex', model: '' } }} canEdit onSave={save} />);
  expect(blank).toContain('引擎預設');
  expect(blank).toContain('<dd>沒有</dd>');
  expect(renderToStaticMarkup(<AgentModelSettings agent={{ ...agent, runtime: 'cloud' }} canEdit onSave={save} />)).toBe('');
  expect(modelText({ engine: 'gemini', model: '' })).toBe('gemini（帳號預設）');
});
