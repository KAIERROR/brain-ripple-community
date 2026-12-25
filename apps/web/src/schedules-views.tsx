// schedules page: my schedules with the next run, the last result, on/off, 立即試跑, 編輯, and webhook tokens that
// are shown exactly once (right after creation or regeneration) and never again.
// Row structure rewritten from CopilotKit/OpenBot app/src/components/routines/routine-row.tsx and
// routine-runs.tsx (commit 9f7af11c75467aad3889711806622cd57e676260, MIT License, Copyright (c) 2026 CopilotKit):
// one row per routine with its name, one line saying where it stands, the on/off switch beside the name (never
// inside it), and a last-run cell that tells 「never ran」 from 「a run is open」 and gives only a real failure the
// warning tone. Rewritten for plain React (no react-query, no router links, no UI kit) and for Brain Ripple's
// rules: runs happen on the owner's own computer, a test run passes the same checks as a real one, and other
// people's schedules (core members see company agents') can only be turned off or deleted, by the core tier.
import { useReducer, useState } from 'react';
import type { SubmitEvent } from 'react';
import type { Agent } from '@brain-ripple/contracts/agents';
import type { Tier } from '@brain-ripple/contracts/members';
import type { ActionLevel } from '@brain-ripple/contracts/policy';

import { actionPromise } from './agent-thread/thread-model.ts';
import { ApiFailure } from './api.ts';
import { when } from './cards/card-rules.ts';
import { errorMessage } from './home.tsx';
import { useLoad } from './hooks/use-resource.ts';
import { notOpenYet } from './s5a-api.ts';
import type { S5aApi, Schedule, ScheduleCreateInput, ScheduleRun, WebhookToken } from './s5a-api.ts';
import type { Route } from './route.ts';
import { HeldRun, isHourly } from './schedule-held-run.tsx';
import type { OpenTasks } from './schedule-held-run.tsx';
import { cronFor, cronWords, firstPick, pickFields, ScheduleEditForm, ScheduleTimeFields } from './schedule-time.tsx';

export { cronFor, cronWords };

// ---- Words -------------------------------------------------------------------------------------------

const eventWords = {
  'work_item.status_changed': '工作項狀態改變時', 'decision.superseded': '決策被取代時', 'task.succeeded': 'Agent 工作完成時',
} as const;
export function triggerWords(trigger: Schedule['trigger']): string {
  switch (trigger.kind) {
    case 'cron': return cronWords(trigger.cron, trigger.timezone);
    case 'event': return eventWords[trigger.event];
    case 'condition':
      return (trigger.condition === 'work_item.done' ? '指定的工作項完成時' : '空間裡的工作項都完成時') + `（每 ${String(trigger.every_minutes)} 分鐘檢查一次）`;
    case 'webhook': return '收到 Webhook 時（只在你的電腦上）';
  }
}

const runWords: Record<ScheduleRun['status'], string> = {
  queued: '排隊中', running: '執行中', succeeded: '成功', failed: '失敗',
  blocked_policy: '被權限擋下，排程已自動關閉', waiting_owner: '等你的電腦上線後補跑',
};
/** 「never ran」 and 「a run is open」 are different facts; only a failure is a warning. */
export function lastRunWords(run: ScheduleRun | null): { text: string; tone: 'quiet' | 'ok' | 'warn' } {
  if (!run) return { text: '還沒執行過', tone: 'quiet' };
  const words = (run.test ? '試跑：' : '') + runWords[run.status] + ' · ' + when(run.finished_at ?? run.started_at)
    + (run.folded > 0 ? ` · 期間又觸發 ${String(run.folded)} 次，合併成這一次` : '');
  if (run.status === 'failed' || run.status === 'blocked_policy') return { text: words, tone: 'warn' };
  return { text: words, tone: run.status === 'succeeded' ? 'ok' : 'quiet' };
}

const disabledWords: Record<NonNullable<Schedule['disabled_reason']>, string> = {
  by_person: '已關閉', completed: '已達完成條件，自動停用', owner_lost_access: '設定的人已經沒有權限，自動停用',
  emergency_stop: '按停止時暫停，要設定的人按恢復',
};
/** A schedule 「停止」 paused stays off until its owner turns it back on; the owner is told it is theirs to do. */
export function scheduleStateWords(schedule: Pick<Schedule, 'enabled' | 'disabled_reason' | 'completed_at'>, mine: boolean) {
  if (schedule.enabled) return '開啟中';
  if (schedule.completed_at) return disabledWords.completed;
  if (schedule.disabled_reason === 'emergency_stop' && mine) return '按停止時暫停，需要你按恢復';
  return disabledWords[schedule.disabled_reason ?? 'by_person'];
}

/** The server refuses (409 CONFLICT) a test run of a schedule 「停止」 paused. Its row already says so, so say to press 恢復
 *  instead of 「refresh」, which would not help; every other refusal keeps its own words. */
export function testRunFailure(problem: unknown, schedule: Pick<Schedule, 'enabled' | 'disabled_reason'>): unknown {
  return problem instanceof ApiFailure && problem.status === 409 && problem.code === 'CONFLICT'
    && !schedule.enabled && schedule.disabled_reason === 'emergency_stop'
    ? new ApiFailure(409, { 409: '這個排程在按「停止」時暫停了，請先按「恢復」再試跑。' }, problem.code, problem.body)
    : problem;
}

/** Turning a schedule 「停止」 paused back on: what happens next (asked before it is sent). An event or condition
 *  schedule only looks at what is new: what happened while paused, or a condition that already holds, does not run;
 *  the owner can press 立即試跑 to run it once. The others go on from their next time. */
export function resumeWords(trigger: Schedule['trigger']): string {
  if (trigger.kind === 'event') return '恢復後只看新的事件：暫停期間發生的不會補跑，之後發生的會跑。想現在跑一次，恢復後按「立即試跑」。';
  if (trigger.kind === 'condition') return '恢復後只看新的變化：現在已經成立的條件不會跑，之後才成立的會跑。想現在跑一次，恢復後按「立即試跑」。';
  return '恢復後，這個排程照原本的設定繼續執行。';
}
const pausedByStop = (schedule: Pick<Schedule, 'enabled' | 'disabled_reason'>) =>
  !schedule.enabled && schedule.disabled_reason === 'emergency_stop';

// ---- The webhook token, once ------------------------------------------------------------------------

export interface RevealedToken { scheduleId: string; title: string; token: string; url: string }
export type TokenAction = { type: 'issued'; scheduleId: string; title: string; result: WebhookToken } | { type: 'dismissed' };

/**
 * The token lives only here, in memory, from the moment the server returns it (creation or regeneration) until
 * the person closes the box. Nothing else ever holds it: lists only say has_webhook_token, and there is no call
 * that reads it back, so once dismissed it is gone for good (regenerating gives a new one).
 */
export function tokenOnce(current: RevealedToken | null, action: TokenAction): RevealedToken | null {
  if (action.type === 'dismissed') return null;
  return { scheduleId: action.scheduleId, title: action.title, token: action.result.token, url: action.result.url };
}

function TokenBox({ revealed, onDismiss }: { revealed: RevealedToken; onDismiss: () => void }) {
  const [copied, setCopied] = useState('');
  return (
    <section className="token-once" aria-label="Webhook 權杖（只顯示這一次）">
      <strong>「{revealed.title}」的 Webhook 權杖</strong>
      <p>這個權杖只會顯示這一次。關掉之後就再也看不到；忘記的話只能重新產生，舊的會立刻失效。</p>
      <code className="token" aria-label="權杖">{revealed.token}</code>
      <p className="muted">呼叫網址：<code>{revealed.url}</code>（只在你的電腦上收得到；呼叫時帶 <code>Authorization: Bearer 權杖</code>）。送進來的內容只當資料，不會當成指示。</p>
      <div className="form-actions">
        <button type="button" onClick={() => {
          // Some shells have no clipboard: a throw becomes the 「手動選取」 message.
          Promise.resolve().then(() => navigator.clipboard.writeText(revealed.token)).then(() => { setCopied('已複製。'); }, () => { setCopied('沒辦法自動複製，請手動選取。'); });
        }}>複製權杖</button>
        <button type="button" className="primary" onClick={onDismiss}>我已經存好了，關掉</button>
      </div>
      {copied && <p role="status" className="muted">{copied}</p>}
    </section>
  );
}

const confirmLabel = { delete: '確認刪除', rotate: '確認重新產生權杖', resume: '確認恢復排程' } as const;
const confirmWords = { delete: '刪除後這個排程不會再執行。', rotate: '重新產生後，舊的權杖立刻失效，用舊權杖的呼叫都會被拒絕。' } as const;
const confirmButton = { delete: '確定刪除', rotate: '確定重新產生', resume: '確定恢復' } as const;

// ---- Rows --------------------------------------------------------------------------------------------

function ScheduleRow({ schedule, agentName, mine, canStop, api, tasks, onChanged, onDeleted, onToken, onNavigate }: {
  /** canStop: the core tier may turn off company schedules someone else set; only the owner deletes (contract schedules.ts). */
  schedule: Schedule; agentName: string; mine: boolean; canStop: boolean; api: S5aApi; tasks: OpenTasks;
  onChanged: (schedule: Schedule) => void; onDeleted: () => void; onToken: (result: WebhookToken) => void;
  onNavigate: (route: Route) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [confirm, setConfirm] = useState<'delete' | 'rotate' | 'resume'>();
  const [editing, setEditing] = useState(false);
  const run = (action: () => Promise<void>) => {
    setBusy(true);
    setError('');
    setNote('');
    action().catch((problem: unknown) => { setError(errorMessage(problem)); }).finally(() => { setBusy(false); });
  };
  const last = lastRunWords(schedule.last_run);
  const webhook = schedule.trigger.kind === 'webhook';
  return (
    <article className={'item-card schedule' + (schedule.enabled ? '' : ' off')} aria-label={'排程：' + schedule.title}>
      <header>
        <h2>{schedule.title}</h2>
        {mine && (
          <button type="button" className="switch" aria-pressed={schedule.enabled} disabled={busy}
            aria-label={(schedule.enabled ? '關閉排程：' : '開啟排程：') + schedule.title}
            onClick={() => {
              if (pausedByStop(schedule)) setConfirm('resume');
              else run(async () => { onChanged(await api.updateSchedule(schedule.id, { enabled: !schedule.enabled })); });
            }}>
            {schedule.enabled ? '開' : '關'}
          </button>
        )}
        {/* Only the owner turns a paused schedule back on; the server refuses anyone else, so no one else gets the button. */}
        {mine && !schedule.enabled && schedule.disabled_reason === 'emergency_stop' && (
          <button type="button" disabled={busy} aria-label={'恢復排程：' + schedule.title} onClick={() => { setConfirm('resume'); }}>
            恢復
          </button>
        )}
        {!mine && canStop && schedule.enabled && (
          <button type="button" disabled={busy} aria-label={'停用排程：' + schedule.title}
            onClick={() => { run(async () => { onChanged(await api.updateSchedule(schedule.id, { enabled: false })); setNote('已停用。只有設定的人可以再打開。'); }); }}>
            停用
          </button>
        )}
      </header>
      <dl className="facts">
        <div><dt>交給</dt><dd>{agentName}</dd></div>
        <div><dt>什麼時候</dt><dd>{triggerWords(schedule.trigger)}</dd></div>
        <div><dt>狀態</dt><dd>{scheduleStateWords(schedule, mine)}</dd></div>
        <div><dt>下次執行</dt><dd>{schedule.enabled && schedule.next_run_at ? when(schedule.next_run_at) : webhook && schedule.enabled ? '收到 Webhook 時' : '—'}</dd></div>
        <div><dt>上次結果</dt><dd className={'run-' + last.tone}>{last.text}</dd></div>
        {webhook && <div><dt>權杖</dt><dd>{schedule.has_webhook_token ? '已設定（只在產生時顯示過一次，不會再顯示）' : '還沒有權杖'}</dd></div>}
      </dl>
      {/* Only the owner can see the work of a run, so no one else gets this note. */}
      {mine && schedule.enabled && isHourly(schedule.trigger) && <HeldRun schedule={schedule} api={api} tasks={tasks} onNavigate={onNavigate} />}
      {mine && (
        <div className="form-actions">
          <button type="button" disabled={busy} onClick={() => {
            run(async () => {
              const started = await api.testRun(schedule.id).catch((problem: unknown) => { throw testRunFailure(problem, schedule); });
              onChanged({ ...schedule, last_run: started });
              setNote('已送出試跑。試跑和正式執行一樣要通過權限檢查，結果會出現在「上次結果」。');
            });
          }}>立即試跑</button>
          {webhook && (
            <button type="button" disabled={busy} onClick={() => {
              if (schedule.has_webhook_token) setConfirm('rotate');
              else run(async () => { onToken(await api.rotateWebhookToken(schedule.id)); onChanged({ ...schedule, has_webhook_token: true }); });
            }}>{schedule.has_webhook_token ? '重新產生權杖' : '產生權杖'}</button>
          )}
          <button type="button" disabled={busy} aria-expanded={editing} onClick={() => { setEditing(!editing); }}>編輯</button>
          <button type="button" disabled={busy} onClick={() => { setConfirm('delete'); }}>刪除</button>
        </div>
      )}
      {editing && (
        <ScheduleEditForm schedule={schedule} when={triggerWords(schedule.trigger)} busy={busy} onCancel={() => { setEditing(false); }}
          onSave={patch => {
            run(async () => {
              if (Object.keys(patch).length > 0) onChanged(await api.updateSchedule(schedule.id, patch));
              setEditing(false);
              setNote('已儲存。');
            });
          }} />
      )}
      {confirm && (
        <div className="confirm" role="group" aria-label={confirmLabel[confirm]}>
          <p>{confirm === 'resume' ? resumeWords(schedule.trigger) : confirmWords[confirm]}</p>
          <button type="button" className="danger" disabled={busy} onClick={() => {
            const kind = confirm;
            setConfirm(undefined);
            run(async () => {
              if (kind === 'delete') { await api.deleteSchedule(schedule.id); onDeleted(); return; }
              if (kind === 'resume') { onChanged(await api.updateSchedule(schedule.id, { enabled: true })); return; }
              onToken(await api.rotateWebhookToken(schedule.id));
              onChanged({ ...schedule, has_webhook_token: true });
            });
          }}>{confirmButton[confirm]}</button>
          <button type="button" onClick={() => { setConfirm(undefined); }}>取消</button>
        </div>
      )}
      {note && <p className="muted" role="status">{note}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </article>
  );
}

// ---- Create ------------------------------------------------------------------------------------------

/** Who I may schedule: my own 幕僚 and personal agents; company agents only for the core tier (the server checks). */
export function schedulableAgents(agents: readonly Agent[], me: string, tier: Tier | undefined) {
  return agents.filter(agent => agent.kind === 'team'
    ? tier === 'core' && agent.my_use !== 'ask'
    : agent.owner_id === me);
}

const field = (form: FormData, name: string) => { const value = form.get(name); return typeof value === 'string' ? value : ''; };
const actionChoices: { value: ActionLevel; label: string }[] = [
  { value: 'A0', label: 'A0 只回答' }, { value: 'A1', label: 'A1 讀資料、寫草稿' }, { value: 'A2', label: 'A2 內部變更' },
];

/** A limit above A0 is kept and used with nobody watching, so the form says in full what was picked before it is saved. */
export function ScheduleLimitField({ level, onPick }: { level: ActionLevel; onPick: (next: ActionLevel) => void }) {
  return (
    <>
      <label>動作上限
        <select value={level} aria-describedby={level === 'A0' ? undefined : 'schedule-limit-note'}
          onChange={event => { onPick(actionChoices.find(choice => choice.value === event.currentTarget.value)?.value ?? 'A0'); }}>
          {actionChoices.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
        </select>
      </label>
      {level !== 'A0' && (
        <p id="schedule-limit-note" role="status">{actionPromise(level)}。之後每次執行都用這個上限，不會再問。</p>
      )}
    </>
  );
}

function ScheduleForm({ agents, onSubmit, onCancel }: {
  agents: readonly Agent[]; onSubmit: (input: ScheduleCreateInput) => Promise<void>; onCancel: () => void;
}) {
  const [kind, setKind] = useState<'cron' | 'webhook'>('cron');
  const [level, setLevel] = useState<ActionLevel>('A0');
  const [pick, setPick] = useState(() => firstPick());
  const time = pickFields(pick);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const runs = Number(field(form, 'runs'));
    const input: ScheduleCreateInput = {
      agent_id: field(form, 'agent'), title: field(form, 'title'), instructions: field(form, 'instructions'),
      trigger: kind === 'cron' ? { kind: 'cron', cron: cronFor(field(form, 'repeat'), field(form, 'time')), timezone: 'Asia/Taipei' } : { kind: 'webhook' },
      completion: field(form, 'completion') === 'after_runs' && runs > 0 ? { kind: 'after_runs', runs } : { kind: 'never' },
      action_level: level,
    };
    setBusy(true);
    setError('');
    onSubmit(input).catch((problem: unknown) => { setError(errorMessage(problem)); }).finally(() => { setBusy(false); });
  };
  return (
    <form className="entry-form" aria-label="新增排程" onSubmit={submit}>
      <label>名稱<input name="title" required maxLength={200} /></label>
      <label>交給哪個 Agent
        <select name="agent" required>{agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</select>
      </label>
      <label>要做的事<textarea name="instructions" required maxLength={8000} /></label>
      <fieldset className="choices">
        <legend>什麼時候執行</legend>
        <label><input type="radio" name="kind" checked={kind === 'cron'} onChange={() => { setKind('cron'); }} />固定時間</label>
        <label><input type="radio" name="kind" checked={kind === 'webhook'} onChange={() => { setKind('webhook'); }} />收到 Webhook 時（只在你的電腦上）</label>
      </fieldset>
      {kind === 'cron' && (
        <>
          <ScheduleTimeFields pick={pick} onPick={setPick} />
          <input type="hidden" name="repeat" value={time.repeat} />
          <input type="hidden" name="time" value={time.time} />
        </>
      )}
      {kind === 'webhook' && <p className="muted">建立後會產生一組權杖，只顯示一次。</p>}
      <ScheduleLimitField level={level} onPick={setLevel} />
      <div className="form-grid">
        <label>什麼時候停
          <select name="completion" defaultValue="never">
            <option value="never">一直執行，直到我關掉</option>
            <option value="after_runs">執行指定次數後自動停用</option>
          </select>
        </label>
        <label>次數（選「指定次數」時）<input type="number" name="runs" min={1} max={1000} defaultValue={10} /></label>
      </div>
      <p className="muted">對外或不能復原的動作（A3）每次都會跳核准卡給你，排程不能跳過。只會在完成、需要你決定、或同一步連續失敗兩次時通知你。</p>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="form-actions">
        <button className="primary" type="submit" disabled={busy || agents.length === 0}>建立排程</button>
        <button type="button" onClick={onCancel}>取消</button>
      </div>
    </form>
  );
}

// ---- Page --------------------------------------------------------------------------------------------

export function SchedulesPage({ api, agents, tasks, me, tier, onNavigate }: {
  api: S5aApi; agents: readonly Agent[]; tasks: OpenTasks; me: string; tier: Tier | undefined; onNavigate: (route: Route) => void;
}) {
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'closed' | 'failed'>('loading');
  const [message, setMessage] = useState('');
  const [creating, setCreating] = useState(false);
  const [revealed, reveal] = useReducer(tokenOnce, null);
  useLoad('schedules', () => api.schedules(), items => { setSchedules(items); setState('ready'); }, problem => {
    setState(notOpenYet(problem) ? 'closed' : 'failed');
    setMessage(errorMessage(problem));
  });
  const names = new Map(agents.map(agent => [agent.id, agent.name]));
  const mine = schedules.filter(item => item.owner_id === me);
  const others = schedules.filter(item => item.owner_id !== me);
  const replace = (schedule: Schedule) => { setSchedules(current => current.map(item => item.id === schedule.id ? schedule : item)); };
  const row = (schedule: Schedule, own: boolean) => (
    <ScheduleRow key={schedule.id} schedule={schedule} agentName={names.get(schedule.agent_id) ?? 'Agent'} mine={own}
      canStop={own || tier === 'core'} api={api} tasks={tasks} onNavigate={onNavigate}
      onChanged={replace} onDeleted={() => { setSchedules(current => current.filter(item => item.id !== schedule.id)); }}
      onToken={result => { reveal({ type: 'issued', scheduleId: schedule.id, title: schedule.title, result }); }} />
  );
  return (
    <main className="content schedules-page">
      <header className="section-header">
        <h1>排程</h1>
        {state === 'ready' && (
          <button className="primary" type="button" aria-expanded={creating} onClick={() => { setCreating(!creating); }}>新增排程</button>
        )}
      </header>
      <p className="muted">排程會在你自己的電腦上、用你自己的 AI 帳號執行；電腦離線時會等它上線後補跑一次。</p>
      {revealed && <TokenBox revealed={revealed} onDismiss={() => { reveal({ type: 'dismissed' }); }} />}
      {state === 'loading' && <p role="status">正在讀取排程…</p>}
      {state === 'closed' && <p className="muted">排程頁還沒開放（伺服器還沒提供這個功能）。</p>}
      {state === 'failed' && <p className="error" role="alert">{message}</p>}
      {creating && (
        <ScheduleForm agents={schedulableAgents(agents, me, tier)} onCancel={() => { setCreating(false); }}
          onSubmit={async input => {
            const created = await api.createSchedule(input);
            let schedule = created;
            if (created.trigger.kind === 'webhook') {
              reveal({ type: 'issued', scheduleId: created.id, title: created.title, result: await api.rotateWebhookToken(created.id) });
              schedule = { ...created, has_webhook_token: true };
            }
            setSchedules(current => [...current, schedule]);
            setCreating(false);
          }} />
      )}
      {state === 'ready' && mine.length === 0 && !creating && <p className="empty">還沒有排程。按「新增排程」讓 Agent 定時或收到 Webhook 時幫你做事。</p>}
      {mine.map(schedule => row(schedule, true))}
      {others.length > 0 && (
        <section aria-labelledby="schedules-others">
          <h2 id="schedules-others">{tier === 'core' ? '公司 Agent 的排程（別人設定的：你可以停用，其他只有設定的人能改）' : '公司 Agent 的排程（別人設定的，只能看）'}</h2>
          {others.map(schedule => row(schedule, false))}
        </section>
      )}
    </main>
  );
}
