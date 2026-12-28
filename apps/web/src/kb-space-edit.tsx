import { useEffect, useState } from 'react';
import { dataLevelRank } from '@brain-ripple/contracts/policy';
import type { DataLevel } from '@brain-ripple/contracts/policy';

import { ApiFailure } from './api.ts';
import { levelNames, spaceName } from './kb-api.ts';
import { isAboveOwner, projectSetupMessages, setupErrorText, setupMessages } from './kb-setup-api.ts';
import type { Choice, KbSetupApi, KbSpace, KbSpaceInput, ProjectChoice } from './kb-setup-api.ts';
import { folderChannels, FolderSetupForm, notForThisPerson, settingOf } from './kb-setup.tsx';
import type { Draft, FolderSetupContext, SetupChoices } from './kb-setup.tsx';

/** The folder as it is set now, in the shape the form sends. */
export function currentOf(space: KbSpace): KbSpaceInput | undefined {
  const classification = space.classification;
  if (space.kind === 'personal') return space.owner_id ? { kind: 'personal', owner_id: space.owner_id, classification: null } : undefined;
  if (space.kind === 'channel') return space.channel_id ? { kind: 'channel', channel_id: space.channel_id, classification } : undefined;
  if (space.kind === 'unit') return space.unit_id ? { kind: 'unit', unit_id: space.unit_id, classification } : undefined;
  return { kind: 'tenant', classification };
}

/** The form starts from what is set now. A floor of 「公開」 does nothing, so it reads as each document's own level. */
export function draftOf(space: KbSpace): Draft {
  const level = space.classification === null || space.classification === 'public' ? 'document' : space.classification;
  const target = space.kind === 'personal' ? space.owner_id : space.kind === 'channel' ? space.channel_id
    : space.kind === 'unit' ? space.unit_id ?? null : null;
  return { kind: space.kind, target: target ?? '', level: space.kind === 'personal' ? '' : level };
}

/** Someone else's personal space: only they may change it (the server refuses anyone else). */
export const othersPersonal = (space: KbSpace, me: string) =>
  space.kind === 'personal' && space.owner_id !== null && space.owner_id !== me;

/** The folder's own project is offered again: it is "taken" only by this folder. */
export const choicesFor = (space: KbSpace, choices: SetupChoices): SetupChoices => ({
  ...choices,
  projects: choices.projects.map(project => project.id === space.unit_id ? { ...project, taken: false } : project),
});

const name = (list: readonly Choice[], id: string) => list.find(choice => choice.id === id)?.name ?? '（已不在名單上）';

/** Who reads the folder, in a few words. */
export function readersText(setting: KbSpaceInput, choices: SetupChoices, me: string) {
  if (setting.kind === 'personal') return setting.owner_id === me ? '只有你' : `只有${name(choices.people, setting.owner_id)}`;
  if (setting.kind === 'channel') return `頻道「${name(choices.channels, setting.channel_id)}」的成員`;
  if (setting.kind === 'unit') return `專案「${name(choices.projects, setting.unit_id)}」的成員`;
  return '全公司的人';
}

const floorRank = (level: DataLevel | null | undefined) => dataLevelRank[level ?? 'public'];

export function levelText(level: DataLevel | null | undefined) {
  if (level === 'secret') return '一律「極機密」';
  return level && level !== 'public' ? `至少「${levelNames[level]}」` : '照每份文件自己標的';
}

/** One line of what a change does. `widens`: someone may read something they could not read before. */
export interface Change { widens: boolean; text: string }

/** What the change does, before anything is saved. Anything that is not plainly narrower counts as wider. Narrower
 *  readers are only: from everyone to one channel, one project, or my own personal space. Another person's personal
 *  space is wider (they read all of it), and so is a channel or project moved to my own (I may not be one of them). */
export function changesOf(before: KbSpaceInput, after: KbSpaceInput, choices: SetupChoices, me: string): Change[] {
  const changes: Change[] = [];
  const target = (setting: KbSpaceInput) => setting.kind === 'personal' ? setting.owner_id : setting.kind === 'channel'
    ? setting.channel_id : setting.kind === 'unit' ? setting.unit_id : '';
  if (before.kind !== after.kind || target(before) !== target(after)) {
    const narrows = before.kind === 'tenant'
      && (after.kind === 'channel' || after.kind === 'unit' || (after.kind === 'personal' && after.owner_id === me));
    changes.push({ widens: !narrows,
      text: `讀得到的人：從「${readersText(before, choices, me)}」改成「${readersText(after, choices, me)}」` });
  }
  // A personal space has no floor (its owner reads all of it): moving a folder there takes its floor off, and the
  // documents' own lower levels then apply to anyone they are shared with.
  const floor = (setting: KbSpaceInput) => setting.kind === 'personal' ? null : setting.classification;
  if (before.kind !== 'personal' && floorRank(floor(before)) !== floorRank(floor(after))) {
    changes.push({ widens: floorRank(floor(after)) < floorRank(floor(before)),
      text: `資料等級：從「${levelText(floor(before))}」改成「${levelText(floor(after))}」` });
  }
  return changes;
}

export function ChangeList({ changes }: { changes: readonly Change[] }) {
  if (changes.length === 0) return <p className="muted">和現在的設定一樣，沒有要存的改動。</p>;
  return (
    <ul className="kb-space-changes" aria-label="這次的改動">
      {changes.map(change => (
        <li key={change.text}><strong>{change.widens ? '放寬' : '收緊'}</strong>：{change.text}</li>
      ))}
    </ul>
  );
}

const sameSetting = (a: KbSpace, b: KbSpace) => a.kind === b.kind && a.channel_id === b.channel_id
  && a.owner_id === b.owner_id && (a.unit_id ?? null) === (b.unit_id ?? null) && a.classification === b.classification;

/** The folder is no longer set as the form showed it: read again just before saving, or the list was read again. */
export const changedMeanwhile = setupMessages[409];
/** The server said no (409) to a change: often a level the new readers may not read, so trying again does not help. */
export const refusedChange = '設定沒有存：可能是資料夾裡有文件的等級高過這個設定允許的上限（例如改給的人身分不夠），'
  + '或剛剛有人改過這個資料夾。請重新整理看看現在的設定；設定沒變的話，請改選別的對象或等級。';

/** Saved only when the folder is still set as the form showed it (`seen`); otherwise someone changed it meanwhile. */
export async function saveChange(api: KbSetupApi, seen: KbSpace, input: KbSpaceInput) {
  const now = (await api.spaces(seen.source_id)).find(space => space.folder === seen.folder);
  if (!now || now.awaiting_setup === true || !sameSetting(now, seen)) throw new Error(changedMeanwhile);
  return api.setSpace(seen.source_id, seen.folder, input);
}

/** What to say when a change was not saved: our own check before saving, apart from the server's refusal. */
export function changeErrorText(problem: unknown, input: KbSpaceInput) {
  if (isAboveOwner(problem)) return notForThisPerson;
  if (problem instanceof ApiFailure && problem.status === 409) return input.kind === 'unit' ? projectSetupMessages[409] : refusedChange;
  return problem instanceof Error && problem.message === changedMeanwhile ? changedMeanwhile : setupErrorText(problem);
}

/** What the folder is set to, in one line. */
export function settingText(space: KbSpace, choices: SetupChoices, me: string) {
  const current = currentOf(space);
  if (!current) return '設定不完整';
  return current.kind === 'personal' ? (current.owner_id === me ? '你的個人空間' : `${name(choices.people, current.owner_id)}的個人空間`)
    : `${readersText(current, choices, me)}・${levelText(current.classification)}`;
}

export function FolderChange({ api, space, choices, me, onSaved, onCancel }: {
  api: KbSetupApi; space: KbSpace; choices: SetupChoices; me: string; onSaved: () => void; onCancel: () => void;
}) {
  // The form keeps the folder as it was when opened: the list may be read again while it is open.
  const [seen] = useState(space);
  const [draft, setDraft] = useState(() => draftOf(seen));
  const [secondLook, setSecondLook] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  const stale = space.awaiting_setup === true || !sameSetting(space, seen);
  const error = stale ? changedMeanwhile : failed;
  const offered = choicesFor(seen, choices);
  // Rules for a folder that waits (looks personal) do not apply any more once it is set.
  const shown = { ...seen, looks_personal: false };
  const before = currentOf(seen);
  const after = settingOf(draft, offered);
  const changes = before && after ? changesOf(before, after, offered, me) : [];
  const widens = changes.some(change => change.widens);
  const label = spaceName(seen.folder);
  const save = () => {
    if (busy || stale || !after || changes.length === 0) return;
    if (widens && !secondLook) { setSecondLook(true); return; }
    setBusy(true);
    setFailed('');
    saveChange(api, seen, after).then(onSaved, (problem: unknown) => { setFailed(changeErrorText(problem, after)); })
      .finally(() => { setBusy(false); });
  };
  if (secondLook && after && widens) {
    return (
      <div className="kb-setup-form" role="group" aria-label={'確定放寬：' + label}>
        <p><strong>這樣改，會有人讀到「{label}」裡原本讀不到的文件。</strong></p>
        <ChangeList changes={changes} />
        <p>改好後，原本讀不到的人可以讀到這個資料夾裡他們身分看得到的文件。</p>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="form-actions">
          <button type="button" className="primary" disabled={busy || stale} onClick={save}>{busy ? '儲存中…' : '確定放寬'}</button>
          <button type="button" className="outline" disabled={busy} onClick={() => { setSecondLook(false); setFailed(''); }}>回去改</button>
        </div>
      </div>
    );
  }
  return (
    <FolderSetupForm space={shown} choices={offered} me={me} draft={draft} secondLook={false} busy={busy} error={error}
      heading="修改資料夾" note={after && <ChangeList changes={changes} />} canSubmit={changes.length > 0 && !stale}
      submitLabel={widens ? '下一步' : '儲存修改'}
      onDraft={next => { setDraft(next); setFailed(''); }} onBack={() => undefined} onCancel={onCancel} onSubmit={save} />
  );
}

/** 「來源」 → the folders of one source that are already set, to change who reads them. Read only when opened. */
export function SetFolders({ sourceId, reloadKey, context, onChanged }: {
  sourceId: string;
  /** A new value after every reload of the sources, so an open list is read again. */
  reloadKey: unknown;
  context: FolderSetupContext;
  onChanged: () => void;
}) {
  const { api, me, people, channels } = context;
  const [shown, setShown] = useState(false);
  const [spaces, setSpaces] = useState<KbSpace[]>();
  const [projects, setProjects] = useState<readonly ProjectChoice[]>([]);
  const [open, setOpen] = useState<string>();
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!shown) return;
    let active = true;
    api.spaces(sourceId).then(items => {
      if (!active) return;
      setSpaces(items.filter(space => space.awaiting_setup !== true));
      setError('');
    }, (problem: unknown) => { if (active) setError(problem instanceof Error ? problem.message : '載入失敗。'); });
    // Without this the form still works: no project to pick.
    api.projects().then(items => { if (active) setProjects(items); }, () => undefined);
    return () => { active = false; };
  }, [api, sourceId, shown, reloadKey, attempt]);
  const choices: SetupChoices = { people, channels, projects };
  return (
    <details className="kb-setup kb-set-folders" onToggle={event => { setShown(event.currentTarget.open); }}>
      <summary>已設定的資料夾</summary>
      {shown && (
        <section aria-label="已設定的資料夾">
          {saved && <p role="status">{saved}</p>}
          {error && <p className="error" role="alert">{error} <button type="button" className="link" onClick={() => { setAttempt(current => current + 1); }}>再試一次</button></p>}
          {!spaces && !error && <p className="muted">載入中…</p>}
          {spaces?.length === 0 && <p className="muted">還沒有設定好的資料夾。</p>}
          <ul>
            {spaces?.map(space => {
              const folder = spaceName(space.folder);
              return (
                <li key={space.folder}>
                  <div className="kb-setup-row">
                    <strong>{folder}</strong>
                    <span className="muted">{settingText(space, choices, me)}</span>
                    {othersPersonal(space, me)
                      ? <span className="muted">只有本人能改</span>
                      : open !== space.folder && <button type="button" className="outline" aria-label={'修改資料夾「' + folder + '」'}
                        onClick={() => { setOpen(space.folder); setSaved(''); }}>修改</button>}
                  </div>
                  {open === space.folder && <FolderChange api={api} space={space} me={me}
                    choices={{ ...choices, channels: folderChannels(channels, space.channel_id) }}
                    onCancel={() => { setOpen(undefined); }}
                    onSaved={() => {
                      setOpen(undefined);
                      setSaved(`已修改「${folder}」。`);
                      onChanged();
                    }} />}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </details>
  );
}

