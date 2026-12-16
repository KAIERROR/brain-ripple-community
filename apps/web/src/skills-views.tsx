// my skills page: list, create by pasting or importing SKILL.md, edit (each save is a new version),
// versions with restore, and which of MY agents a skill is installed on.
// Page structure rewritten from CopilotKit/OpenBot app/src/components/approvals/bot-rules.tsx
// (commit 9f7af11c75467aad3889711806622cd57e676260, MIT License, Copyright (c) 2026 CopilotKit): one card per item
// made of rows, an empty state that says what the thing does, and the card ending in the row that changes it.
// Rewritten for plain React (no react-query, no CopilotKit runtime, no UI kit) and for Brain Ripple's rules: the
// install picker offers only the person's own 幕僚 and personal agents (the server refuses anything else with
// 404); a skill is only text and never widens permissions; refusals use the contract's own sentences.
import { useId, useState } from 'react';
import type { ChangeEvent } from 'react';
import type { Agent } from '@brain-ripple/contracts/agents';
import { skillImportWarning, skillMaxChars, skillRefusalMessages } from '@brain-ripple/contracts/skills';

import { when } from './cards/card-rules.ts';
import { errorMessage } from './home.tsx';
import { useLoad } from './hooks/use-resource.ts';
import { notOpenYet, readSkillMd } from './s5a-api.ts';
import type { S5aApi, Skill, SkillVersion } from './s5a-api.ts';

/** The install picker: only agents I own that are mine to change (my 幕僚 and personal agents). */
export function installableAgents(agents: readonly Agent[], me: string) {
  return agents.filter(agent => agent.owner_id === me && (agent.kind === 'staff' || agent.kind === 'personal'));
}

/** Ticked at first: what is installed, among what I may install on. */
export function initialInstall(skill: Pick<Skill, 'installed_agent_ids'>, installable: readonly Pick<Agent, 'id'>[]) {
  return installable.filter(agent => skill.installed_agent_ids.includes(agent.id)).map(agent => agent.id);
}

export function skillMarkdown(skill: Pick<Skill, 'name' | 'description' | 'body'>) {
  return `---\nname: ${skill.name}\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${skill.body}\n`;
}


/** What the form can tell before sending; the server checks again (has_files, name_taken, …). */
export function skillPreview(text: string): { ok: true; name: string; description: string; length: number } | { ok: false; message: string } {
  if (!text.trim()) return { ok: false, message: '貼上 SKILL.md 的內容，或從檔案匯入。' };
  const parsed = readSkillMd(text);
  if (!parsed) return { ok: false, message: skillRefusalMessages.no_frontmatter };
  if (parsed.body.length > skillMaxChars) return { ok: false, message: skillRefusalMessages.too_long };
  return { ok: true, name: parsed.name, description: parsed.description, length: parsed.body.length };
}

function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = (action: () => Promise<void>) => {
    setBusy(true);
    setError('');
    action().catch((problem: unknown) => { setError(errorMessage(problem)); }).finally(() => { setBusy(false); });
  };
  return { busy, error, run, setError };
}

function SkillForm({ title, initial = '', submitLabel, onSubmit, onCancel }: {
  title: string; initial?: string; submitLabel: string; onSubmit: (text: string) => Promise<void>; onCancel: () => void;
}) {
  const [text, setText] = useState(initial);
  const { busy, error, run, setError } = useAction();
  const fileId = useId();
  const preview = skillPreview(text);
  const importFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    // Four bytes per character at most: anything bigger cannot fit the limit.
    if (file.size > (skillMaxChars + 2000) * 4) { setError(skillRefusalMessages.too_long); return; }
    file.text().then(content => { setText(content); setError(''); }, () => { setError('讀不到這個檔案，請改用貼上。'); });
  };
  return (
    <form className="entry-form" aria-label={title} onSubmit={event => {
      event.preventDefault();
      if (preview.ok) run(() => onSubmit(text));
    }}>
      <p className="notice" role="note">{skillImportWarning}</p>
      <label>SKILL.md 內容
        <textarea value={text} rows={10} maxLength={skillMaxChars + 2000} onChange={event => { setText(event.currentTarget.value); }}
          placeholder={'---\nname: 週報\ndescription: 每週五整理本週完成事項\n---\n\n說明正文…'} />
      </label>
      <div className="row">
        <label htmlFor={fileId}>從檔案匯入（.md）</label>
        <input id={fileId} type="file" accept=".md,text/markdown,text/plain" onChange={importFile} />
      </div>
      <p className={preview.ok ? 'muted' : 'muted warn'} role="status">
        {preview.ok ? `名稱「${preview.name}」· ${preview.description} · 正文 ${String(preview.length)} 字` : preview.message}
      </p>
      <p className="muted">只收純文字說明的技能；附帶程式或其他檔案的會被拒收。技能不會改變 Agent 能做的事：核准卡、動作等級和資料權限照舊。</p>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="form-actions">
        <button className="primary" type="submit" disabled={busy || !preview.ok}>{submitLabel}</button>
        <button type="button" onClick={onCancel}>取消</button>
      </div>
    </form>
  );
}

function InstallPicker({ skill, installable, api, onSaved }: {
  skill: Skill; installable: readonly Agent[]; api: S5aApi; onSaved: (skill: Skill) => void;
}) {
  const [picked, setPicked] = useState(() => initialInstall(skill, installable));
  const { busy, error, run } = useAction();
  const before = initialInstall(skill, installable);
  const changed = picked.length !== before.length || picked.some(id => !before.includes(id));
  if (installable.length === 0) return <p className="muted">你還沒有自己的 Agent，建立個人 Agent 後就能裝上技能。</p>;
  return (
    <fieldset className="choices install-picker" disabled={busy}>
      <legend>裝到哪些 Agent（只列你自己的幕僚和個人 Agent）</legend>
      {installable.map(agent => (
        <label key={agent.id}>
          <input type="checkbox" checked={picked.includes(agent.id)} onChange={event => {
            const on = event.currentTarget.checked;
            setPicked(current => on ? [...current, agent.id] : current.filter(id => id !== agent.id));
          }} />
          {agent.name}<small className="muted">{agent.kind === 'staff' ? '幕僚' : '個人 Agent'}</small>
        </label>
      ))}
      {error && <p className="error" role="alert">{error}</p>}
      <button type="button" disabled={busy || !changed} onClick={() => {
        run(async () => { onSaved(await api.installSkill(skill.id, picked)); });
      }}>儲存安裝</button>
    </fieldset>
  );
}

function Versions({ skill, api, onRestored }: { skill: Skill; api: S5aApi; onRestored: (skill: Skill) => void }) {
  const [versions, setVersions] = useState<SkillVersion[]>();
  const { busy, error, run, setError } = useAction();
  // Read again when the skill gets a new version.
  useLoad(skill.id + ':' + String(skill.version), () => api.skillVersions(skill.id), setVersions,
    problem => { setVersions([]); setError(errorMessage(problem)); });
  return (
    <div className="versions">
      {versions === undefined && <p className="muted" role="status">正在讀取版本…</p>}
      {versions && versions.length > 0 && (
        <ul className="row-list" aria-label={`「${skill.name}」的版本`}>
          {versions.map(version => (
            <li key={version.version}>
              <span>第 {version.version} 版{version.version === skill.version && '（目前）'}</span>
              <small className="muted">{version.length} 字 · {when(version.created_at)}</small>
              {version.version !== skill.version && (
                <button type="button" disabled={busy} onClick={() => {
                  run(async () => { onRestored(await api.restoreSkill(skill.id, version.version)); });
                }}>還原成第 {version.version} 版</button>
              )}
            </li>
          ))}
        </ul>
      )}
      <p className="muted">還原會把舊版內容存成新的一版，原本的版本都留著。</p>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

function SkillCard({ skill, installable, api, onChanged, onDeleted }: {
  skill: Skill; installable: readonly Agent[]; api: S5aApi; onChanged: (skill: Skill) => void; onDeleted: () => void;
}) {
  const [mode, setMode] = useState<'view' | 'edit' | 'versions' | 'delete'>('view');
  const { busy, error, run } = useAction();
  const names = installable.filter(agent => skill.installed_agent_ids.includes(agent.id)).map(agent => agent.name);
  return (
    <article className="item-card" aria-label={'技能：' + skill.name}>
      <header>
        <h2>{skill.name}</h2>
        <small className="muted">第 {skill.version} 版 · 更新於 {when(skill.updated_at)}</small>
      </header>
      <p>{skill.description}</p>
      <p className="muted">{names.length > 0 ? '裝在：' + names.join('、') : '還沒裝到任何 Agent。'}</p>
      <details>
        <summary>看說明正文（{skill.body.length} 字）</summary>
        <pre className="prompt">{skill.body}</pre>
      </details>
      <div className="form-actions">
        <button type="button" aria-expanded={mode === 'edit'} onClick={() => { setMode(mode === 'edit' ? 'view' : 'edit'); }}>編輯</button>
        <button type="button" aria-expanded={mode === 'versions'} onClick={() => { setMode(mode === 'versions' ? 'view' : 'versions'); }}>版本紀錄</button>
        <button type="button" onClick={() => { setMode('delete'); }}>刪除</button>
      </div>
      {mode === 'delete' && (
        <div className="confirm" role="group" aria-label="確認刪除">
          <p>刪除後，裝了這個技能的 Agent 下一筆工作起就不再帶上它。</p>
          <button type="button" className="danger" disabled={busy} onClick={() => {
            run(async () => { await api.deleteSkill(skill.id); onDeleted(); });
          }}>確定刪除</button>
          <button type="button" onClick={() => { setMode('view'); }}>取消</button>
        </div>
      )}
      {mode === 'edit' && (
        <SkillForm title={'編輯技能：' + skill.name} initial={skillMarkdown(skill)} submitLabel="儲存成新版本"
          onCancel={() => { setMode('view'); }}
          onSubmit={async text => { onChanged(await api.updateSkill(skill.id, text)); setMode('view'); }} />
      )}
      {mode === 'versions' && <Versions skill={skill} api={api} onRestored={onChanged} />}
      {error && <p className="error" role="alert">{error}</p>}
      <InstallPicker key={skill.installed_agent_ids.join(',')} skill={skill} installable={installable} api={api} onSaved={onChanged} />
    </article>
  );
}

export function SkillsPage({ api, agents, me }: { api: S5aApi; agents: readonly Agent[]; me: string }) {
  const [skills, setSkills] = useState<Skill[]>();
  const [state, setState] = useState<'loading' | 'ready' | 'closed' | 'failed'>('loading');
  const [message, setMessage] = useState('');
  const [creating, setCreating] = useState(false);
  useLoad('skills', () => api.skills(), items => { setSkills(items); setState('ready'); }, problem => {
    setState(notOpenYet(problem) ? 'closed' : 'failed');
    setMessage(errorMessage(problem));
  });
  const installable = installableAgents(agents, me);
  // Only mine, whatever arrives.
  const mine = (skills ?? []).filter(skill => skill.owner_id === me);
  const replace = (skill: Skill) => { setSkills(current => (current ?? []).map(item => item.id === skill.id ? skill : item)); };
  return (
    <main className="content skills-page">
      <header className="section-header">
        <h1>我的技能</h1>
        {state === 'ready' && (
          <button className="primary" type="button" aria-expanded={creating} onClick={() => { setCreating(!creating); }}>新增技能</button>
        )}
      </header>
      <p className="muted">技能是一段寫給 Agent 的說明（SKILL.md）。只有你看得到自己的技能，也只能裝到你自己的 Agent。</p>
      {state === 'loading' && <p role="status">正在讀取技能…</p>}
      {state === 'closed' && <p className="muted">技能頁還沒開放（伺服器還沒提供這個功能）。</p>}
      {state === 'failed' && <p className="error" role="alert">{message}</p>}
      {creating && (
        <SkillForm title="新增技能" submitLabel="建立技能" onCancel={() => { setCreating(false); }}
          onSubmit={async text => {
            const skill = await api.createSkill(text);
            setSkills(current => [...current ?? [], skill]);
            setCreating(false);
          }} />
      )}
      {state === 'ready' && mine.length === 0 && !creating && (
        <p className="empty">還沒有技能。按「新增技能」貼上或匯入 SKILL.md，Agent 做事時就會照著它的說明。</p>
      )}
      {mine.map(skill => (
        <SkillCard key={skill.id} skill={skill} installable={installable} api={api} onChanged={replace}
          onDeleted={() => { setSkills(current => (current ?? []).filter(item => item.id !== skill.id)); }} />
      ))}
    </main>
  );
}
