import { useEffect, useRef, useState } from 'react';
import { TaskId } from '@brain-ripple/contracts';
import { AttachmentId } from '@brain-ripple/contracts/attachments';
import { messageRemovedLabel } from '@brain-ripple/contracts/chat';
import type { MessageRemovalReason } from '@brain-ripple/contracts/chat';
import type { TaskRemoval } from '@brain-ripple/contracts/dm';
import type { Tier } from '@brain-ripple/contracts/members';

import type { AgentTask } from './agents-api.ts';
import { failureStatus, failureText, RemovalReasons } from './message-removal.tsx';
import { RateLimitNotice, useRateLimit } from './rate-limit.tsx';
import { routeHash } from './route.ts';
import { isOpen } from './use-agents.ts';
import type { AgentsState } from './use-agents.ts';
import type { RemoveWork, WorkTarget } from './work-removal-api.ts';
import { tierName } from './tier-names.ts';

const removalHash = (target: WorkTarget, id: string) => routeHash({ view: 'work-removal', target, id });
/** What 「複製移除連結」 copies. */
export const removalLink = (target: WorkTarget, id: string) => new URL('/' + removalHash(target, id), window.location.origin).href;
export const isWorkId = (target: WorkTarget, id: string) => (target === 'output' ? TaskId : AttachmentId).safeParse(id).success;

/** Whether the output of this work can be removed: it ended, I may read it, and nobody removed it yet. */
export const canOfferRemoval = (task: AgentTask) =>
  !isOpen(task) && task.status !== 'blocked_policy' && !task.hidden && !task.output_removed;

/** Next to an output or a sent file: 「複製移除連結」 for everyone who sees it; core members also get 「移除」. */
export function RemovalEntry({ target, id, what, agents }: {
  target: WorkTarget; id: string;
  /** What it is, for screen readers: the work's title or the file's name (both already on screen). */
  what: string;
  agents: Pick<AgentsState, 'api' | 'tier'>;
}) {
  const [said, setSaid] = useState('');
  if (!agents.api.removeWork) return null;
  return (
    <span className="work-removal">
      <button type="button" className="link" aria-label={'複製移除連結：' + what} onClick={() => {
        const link = removalLink(target, id);
        // Some shells have no clipboard: a throw shows the link to copy by hand.
        Promise.resolve().then(() => navigator.clipboard.writeText(link)).then(
          () => { setSaid(`已複製。把連結交給${tierName('core')}，他們看不到內容，只看得到編號。`); },
          () => { setSaid('沒辦法自動複製，請手動選取：' + link); });
      }}>複製移除連結</button>
      {agents.tier === 'core' && <a className="link" href={removalHash(target, id)} aria-label={'移除：' + what}>移除</a>}
      {said && <small role="status">{said}</small>}
    </span>
  );
}

const names: Record<WorkTarget, string> = { output: '工作成果', attachment: '附檔' };

export function WorkRemovalPage({ target, id, tier, loaded, remove, onForbidden, onHome }: {
  target: WorkTarget; id: string;
  /** Mine; undefined while it is being read (`loaded` false) or when it could not be read. */
  tier: Tier | undefined; loaded: boolean;
  remove: RemoveWork | undefined;
  /** The server says I am not a core member: read my tier again. */
  onForbidden: () => void; onHome: () => void;
}) {
  const [done, setDone] = useState<TaskRemoval>();
  let body;
  if (!isWorkId(target, id)) body = <p className="error" role="alert">這個連結不完整，請對方重新複製一次。</p>;
  else if (done) body = <RemovalDone record={done} onHome={onHome} />;
  else if (!loaded) body = <p className="muted" role="status">載入中…</p>;
  else if (tier === undefined) body = <p className="error" role="alert">讀不到你的身分，請重新整理再試一次。</p>;
  else if (tier !== 'core' || !remove) {
    body = <p className="notice" role="note">只有{tierName('core')}能移除{names[target]}。請把這個連結交給一位{tierName('core')}。</p>;
  } else body = <WorkRemovalForm target={target} id={id} remove={remove} onForbidden={onForbidden} onDone={setDone} onCancel={onHome} />;
  return (
    <section className="content work-removal-page">
      <header className="section-header"><h1>移除{names[target]}</h1></header>
      {body}
    </section>
  );
}

function WorkRemovalForm({ target, id, remove, onForbidden, onDone, onCancel }: {
  target: WorkTarget; id: string; remove: RemoveWork; onForbidden: () => void;
  onDone: (record: TaskRemoval) => void; onCancel: () => void;
}) {
  const [reason, setReason] = useState<MessageRemovalReason>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const limit = useRateLimit();
  const submit = () => {
    if (!reason || busy) return;
    setBusy(true);
    setError('');
    limit.clear();
    remove(target, id, reason).then(onDone, (problem: unknown) => {
      setBusy(false);
      if (limit.take(problem)) return;
      setError(failureText(problem));
      if (failureStatus(problem) === 403) onForbidden();
    });
  };
  return (
    <form className="confirm removal-form" aria-label={'移除' + names[target]} onSubmit={event => { event.preventDefault(); submit(); }}>
      <p>{target === 'output' ? '工作編號' : '附檔編號'}：<code>{id}</code></p>
      <p>這裡看不到內容，請先跟給你連結的人核對編號。</p>
      <p>{removalScope[target]}</p>
      <p>你一個人確認就會移除。移除後所有人都只會看到「{messageRemovedLabel}」，提問的人會收到通知。原文不保留，也不能復原。</p>
      {target === 'output' && <OutputRemovalNotice />}
      <RemovalReasons reason={reason} onPick={setReason} />
      {error && <p className="error" role="alert">{error}</p>}
      <RateLimitNotice limited={limit.limited} busy={busy || !reason} onRetry={submit} />
      <div className="form-actions">
        <button type="submit" className="danger" disabled={!reason || busy}>確認移除</button>
        <button type="button" onClick={onCancel}>取消</button>
      </div>
    </form>
  );
}

/** What goes and what stays (migration 132), said before the removal. */
export const removalScope: Record<TaskRemoval['target'], string> = {
  output: '會移除這項工作裡 Agent 寫下的成果（文字、摘要、錯誤說明）。提問的人問的話和工作本身不會被刪。',
  attachment: '會移除這個附檔，檔名和內容都看不到。',
};

/** For the core member who removed it: the asker gets the contract's notice, this one can stop the work. The work is
 *  usually somebody else's, and 「停我的」 stops only one's own, so this names the way to everyone's: 「停止」, then 「停全公司」. */
export const alreadySentText: Record<TaskRemoval['target'], string> = {
  output: '它交給其他 Agent 的工作還在執行，交出去的內容收不回來。要擋下的話，請馬上按「停止」，再選「停全公司」，所有執行中的 Agent 工作都會停。',
  attachment: '這個附檔已經送到執行這項工作的電腦，收不回來。要擋下的話，請馬上按「停止」，再選「停全公司」，所有執行中的 Agent 工作都會停。',
};

export function OutputRemovalNotice() {
  return (
    <p className="notice" role="note">
      這項工作的核准紀錄也會一併清掉，只留工具名稱、誰按的、時間和結果，看不到對象和內容。付款紀錄照舊保留。
    </p>
  );
}

export function RemovalDone({ record, onHome }: { record: TaskRemoval; onHome: () => void }) {
  // The form with the pressed button is gone: keep the keyboard and the screen reader on this page.
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  return (
    <section className="removal-result" aria-label="移除結果">
      <h2 ref={heading} tabIndex={-1}>{names[record.target]}已移除</h2>
      <p>所有人都只會看到「{messageRemovedLabel}」，提問的人會收到通知。</p>
      {record.sent_to_open_task && (
        <p className="warn" role="note">{alreadySentText[record.target]}</p>
      )}
      <div className="form-actions"><button type="button" onClick={onHome}>回首頁</button></div>
    </section>
  );
}

