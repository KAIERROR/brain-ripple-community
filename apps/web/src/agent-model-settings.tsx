import { useState } from 'react';
import { reasoningEffortLabels } from '@brain-ripple/contracts/agents';
import type { Agent, FallbackModel, ReasoningEffort } from '@brain-ripple/contracts/agents';

import type { AgentDetail } from './agents-api.ts';

type ModelPreference = Agent['model'];

export const maxFallbackModels = 2;
const engineNames: Record<FallbackModel['engine'], string> = { claude: 'Claude', codex: 'Codex' };
const modelPattern = /^$|^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** How a model reads on screen: 「Codex · gpt-5」, or 「Claude（帳號預設）」 when the model is blank. */
export function modelText(model: { engine: string; model: string }) {
  const engine = model.engine in engineNames ? engineNames[model.engine as FallbackModel['engine']] : model.engine;
  return model.model ? engine + ' · ' + model.model : engine + '（帳號預設）';
}

/** Why the list cannot be saved, or '' (the server checks the same and answers 400). */
export function fallbackProblem(main: Pick<ModelPreference, 'engine' | 'model'>, list: readonly FallbackModel[]) {
  if (list.length > maxFallbackModels) return '備用模型最多 2 個。';
  if (list.some(item => !modelPattern.test(item.model))) return '模型名稱只能用英文、數字和 . _ : -，最長 64 字。';
  const keys = list.map(item => item.engine + '/' + item.model);
  if (keys.includes(main.engine + '/' + main.model)) return '備用模型不能和主模型一樣。';
  if (new Set(keys).size !== keys.length) return '兩個備用模型不能一樣。';
  return '';
}

/** The two fields. `main` is the Agent's model, to refuse a fallback equal to it. */
export function ModelFallbackFields({ main, effort, fallbacks, onEffort, onFallbacks }: {
  main: Pick<ModelPreference, 'engine' | 'model'>; effort: ReasoningEffort | null; fallbacks: readonly FallbackModel[];
  onEffort: (effort: ReasoningEffort | null) => void; onFallbacks: (list: FallbackModel[]) => void;
}) {
  const problem = fallbackProblem(main, fallbacks);
  const change = (index: number, patch: Partial<FallbackModel>) => {
    onFallbacks(fallbacks.map((item, at) => at === index ? { ...item, ...patch } : item));
  };
  return (
    <>
      <label>推理強度
        <select value={effort ?? ''} onChange={event => {
          const value = event.currentTarget.value;
          onEffort(value === '' ? null : value as ReasoningEffort);
        }}>
          <option value="">引擎預設</option>
          {(Object.keys(reasoningEffortLabels) as ReasoningEffort[]).map(option =>
            <option key={option} value={option}>{reasoningEffortLabels[option]}</option>)}
        </select>
      </label>
      <fieldset className="fallback-models">
        <legend>備用模型（最多 2 個，依序使用）</legend>
        <p className="muted">主模型額度用完、被限流、過載或服務出錯時，同一步改用備用模型重跑；登入失敗或被政策擋下不會換。只用提問人自己電腦上的 AI 帳號。</p>
        {fallbacks.length === 0 && <p className="muted">沒有備用模型。</p>}
        <ol>
          {fallbacks.map((item, index) => (
            <li key={index} className="row">
              <label>{'第 ' + String(index + 1) + ' 個備用：引擎'}
                <select value={item.engine} onChange={event => { change(index, { engine: event.currentTarget.value as FallbackModel['engine'] }); }}>
                  {(Object.keys(engineNames) as FallbackModel['engine'][]).map(option =>
                    <option key={option} value={option}>{engineNames[option]}</option>)}
                </select>
              </label>
              <label>{'第 ' + String(index + 1) + ' 個備用：模型'}
                <input value={item.model} maxLength={64} placeholder="空白＝帳號預設"
                  onChange={event => { change(index, { model: event.currentTarget.value.trim() }); }} />
              </label>
              <button type="button" className="link" onClick={() => { onFallbacks(fallbacks.filter((_, at) => at !== index)); }}>
                {'移除第 ' + String(index + 1) + ' 個備用'}</button>
            </li>
          ))}
        </ol>
        {fallbacks.length < maxFallbackModels && (
          <button type="button" onClick={() => {
            onFallbacks([...fallbacks, { engine: main.engine === 'codex' ? 'claude' : 'codex', model: '' }]);
          }}>加入備用模型</button>
        )}
        {problem && <p className="error" role="alert">{problem}</p>}
      </fieldset>
    </>
  );
}

/**
 * The Agent page's 「模型設定」: what is set now and, for whoever may change the Agent, the same two fields with
 * 儲存. Only for Agents on the Brain Bridge (a cloud Agent uses the company's engine).
 */
export function AgentModelSettings({ agent, canEdit, onSave }: {
  agent: Pick<AgentDetail, 'runtime' | 'model' | 'reasoning_effort' | 'fallback_models'>; canEdit: boolean;
  onSave: (patch: { reasoning_effort: ReasoningEffort | null; fallback_models: FallbackModel[] }) => Promise<void>;
}) {
  const savedEffort = agent.reasoning_effort ?? null;
  const savedFallbacks = agent.fallback_models ?? [];
  const [editing, setEditing] = useState(false);
  const [effort, setEffort] = useState<ReasoningEffort | null>(savedEffort);
  const [fallbacks, setFallbacks] = useState<FallbackModel[]>(savedFallbacks);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (agent.runtime !== 'bridge') return null;
  const main = { engine: agent.model.engine, model: agent.model.model };
  return (
    <section className="agent-model-settings" aria-labelledby="agent-model-heading">
      <h2 id="agent-model-heading">模型設定</h2>
      {!editing ? (
        <>
          <dl className="facts">
            <div><dt>主模型</dt><dd>{modelText(main)}</dd></div>
            <div><dt>推理強度</dt><dd>{savedEffort ? reasoningEffortLabels[savedEffort] : '引擎預設'}</dd></div>
            <div><dt>備用模型</dt><dd>{savedFallbacks.length === 0 ? '沒有' : savedFallbacks.map(modelText).join('，然後 ')}</dd></div>
          </dl>
          {canEdit && <button type="button" onClick={() => {
            setEffort(savedEffort);
            setFallbacks(savedFallbacks);
            setError('');
            setEditing(true);
          }}>修改模型設定</button>}
        </>
      ) : (
        <form aria-label="模型設定" onSubmit={event => {
          event.preventDefault();
          if (fallbackProblem(main, fallbacks)) return;
          setBusy(true);
          setError('');
          onSave({ reasoning_effort: effort, fallback_models: fallbacks }).then(() => { setEditing(false); },
            (problem: unknown) => { setError(problem instanceof Error ? problem.message : '目前無法儲存，請稍後再試。'); })
            .finally(() => { setBusy(false); });
        }}>
          <ModelFallbackFields main={main} effort={effort} fallbacks={fallbacks} onEffort={setEffort} onFallbacks={setFallbacks} />
          {error && <p className="error" role="alert">{error}</p>}
          <div className="form-actions">
            <button className="primary" type="submit" disabled={busy || fallbackProblem(main, fallbacks) !== ''}>儲存</button>
            <button type="button" onClick={() => { setEditing(false); }}>取消</button>
          </div>
        </form>
      )}
    </section>
  );
}
