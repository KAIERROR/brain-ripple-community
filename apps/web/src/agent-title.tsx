import { agentTitle, agentTitleMax } from '@brain-ripple/contracts/agents';
import type { Agent } from '@brain-ripple/contracts/agents';
import { useState } from 'react';

/** What the create form and the Agent page send: an empty box is null (none), never left out (the server would fill in
 *  the template's name). */
export const titleValue = (text: string) => text.trim() || null;

/** Why this title cannot be saved, before asking the server; undefined when it can. */
export function titleProblem(text: string) {
  const value = titleValue(text);
  if (value === null) return undefined;
  const parsed = agentTitle.safeParse(value);
  if (parsed.success) return undefined;
  const [issue] = parsed.error.issues;
  return issue?.code === 'too_big' ? `職稱最多 ${String(agentTitleMax)} 個字。` : issue?.message;
}

export function AgentTitleField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return <label>職稱（選填）<input maxLength={agentTitleMax} value={value} placeholder="例如：產品經理"
    onChange={event => { onChange(event.currentTarget.value); }} /></label>;
}

export function AgentTitleSettings({ agent, onSave }: { agent: Pick<Agent, 'title'>; onSave: (title: string | null) => Promise<void> }) {
  const [text, setText] = useState(agent.title ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const same = titleValue(text) === (agent.title ?? null);
  return (
    <section className="agent-title-settings" aria-labelledby="agent-title-heading">
      <h2 id="agent-title-heading">職稱</h2>
      <form aria-label="職稱" onSubmit={event => {
        event.preventDefault();
        const problem = titleProblem(text);
        setError(problem ?? '');
        if (problem || same) return;
        setBusy(true);
        onSave(titleValue(text)).then(() => { setText(current => current.trim()); setSaved(true); },
          (failure: unknown) => { setError(failure instanceof Error ? failure.message : '目前無法儲存，請稍後再試。'); })
          .finally(() => { setBusy(false); });
      }}>
        <AgentTitleField value={text} onChange={value => { setText(value); setSaved(false); }} />
        <p className="muted">顯示在 Agent 清單和聊天標題的名字旁邊。只有看得到這個 Agent 的人看得到，不會寫進給 AI 的指示。</p>
        {error && <p className="error" role="alert">{error}</p>}
        {saved && <p className="muted" role="status">已儲存。</p>}
        <div className="form-actions"><button className="primary" type="submit" disabled={busy || same}>儲存</button></div>
      </form>
    </section>
  );
}

