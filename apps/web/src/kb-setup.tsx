import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { Channel } from '@brain-ripple/contracts/chat';
import { dataLevelRank } from '@brain-ripple/contracts/policy';
import type { DataLevel } from '@brain-ripple/contracts/policy';

import { levelNames, spaceName } from './kb-api.ts';
import { ImportPreviewCard, refreshedConfirmations } from './kb-import-card.tsx';
import { httpKbImportApi, isAboveOwner, previewRefusal, setupErrorText, setupMessages, waitsForComputerUse } from './kb-setup-api.ts';
import type { Choice, KbImportApi, KbImportPreview, KbSetupApi, KbSpace, KbSpaceInput, ProjectChoice } from './kb-setup-api.ts';
import { tierName } from './tier-names.ts';

export type SpaceKind = KbSpaceInput['kind'];
/** '' = not chosen yet; 'document' = no extra level, each document keeps its own. */
export type LevelChoice = '' | 'document' | Exclude<DataLevel, 'public'>;
export interface Draft { kind?: SpaceKind; target: string; level: LevelChoice }
export interface SetupChoices {
  people: readonly Choice[];
  channels: readonly Choice[];
  projects: readonly ProjectChoice[];
  /** The workspace's one admin, when known. */
  admin?: Choice | undefined;
}

const kindNames: Record<SpaceKind, string> = { personal: '個人空間', channel: '頻道', unit: '專案', tenant: '全公司' };
const kinds: readonly SpaceKind[] = ['personal', 'channel', 'unit', 'tenant'];
const targetNames = { personal: '哪一位', channel: '哪個頻道', unit: '哪個專案' } as const;
const levelChoices: readonly [LevelChoice, string][] = [
  ['document', '照每份文件自己標的（沒標的當機密）'], ['internal', '至少「內部」'], ['confidential', '至少「機密」'], ['secret', '一律「極機密」'],
];

/** A project has at most one knowledge folder; the server refuses a second one. */
const freeProjects = (choices: SetupChoices) => choices.projects.filter(project => !project.taken);

const targetsOf = (kind: SpaceKind, choices: SetupChoices) =>
  kind === 'personal' ? choices.people : kind === 'channel' ? choices.channels : kind === 'unit' ? freeProjects(choices) : [];

/** Nothing is chosen for the reader, except that a folder that looks personal starts as 個人空間 (with the suggested
 *  owner, when the name matched exactly one person who is still a member). */
export function startDraft(space: KbSpace, choices: SetupChoices): Draft {
  if (!space.looks_personal) return { target: '', level: '' };
  const owner = choices.people.find(person => person.id === space.suggested_owner_id);
  return { kind: 'personal', target: owner?.id ?? '', level: '' };
}

/** Only the workspace admin may say that a folder that looks personal is not. */
export const mayUseKind = (space: KbSpace, kind: SpaceKind, isAdmin: boolean) =>
  kind === 'personal' || space.looks_personal !== true || isAdmin;

/** The one member a reader who is not the admin may give such a folder to: the one its name points at. Not the reader
 *  themselves: they could take it as their own, read all of it, and then open it to everyone. */
export function allowedOwner(space: KbSpace, choices: SetupChoices, me: string) {
  return choices.people.find(person => person.id === space.suggested_owner_id && person.id !== me);
}

export const maySave = (space: KbSpace, setting: KbSpaceInput, choices: SetupChoices, me: string) =>
  space.looks_personal !== true || choices.admin?.id === me
  || (setting.kind === 'personal' && setting.owner_id === allowedOwner(space, choices, me)?.id);

export const notYoursToHandOver = '設定沒有存：這個資料夾不能由你交給這位成員，請主要管理員處理。';
export const notForThisPerson = '設定沒有存：這個資料夾不能交給這位成員，請改選別的對象。';

/** That choice takes a second confirmation. */
export const needsSecondLook = (space: KbSpace, draft: Draft) =>
  space.looks_personal === true && draft.kind !== undefined && draft.kind !== 'personal';

/** A folder that holds more than its new owner may read: only the admin may still hand it over, and only to the person
 *  its name points at. The server decides again. */
export const mayHandOverAnyway = (space: KbSpace, setting: KbSpaceInput, choices: SetupChoices, me: string) =>
  space.looks_personal === true && setting.kind === 'personal' && setting.owner_id === space.suggested_owner_id
  && choices.admin?.id === me;

/** What the server's no means for the reader: a question only the admin gets, or a sentence. Who said yes
 *  already is not asked again. */
export function afterRefusal(problem: unknown, space: KbSpace, setting: KbSpaceInput, choices: SetupChoices, me: string):
{ ask: boolean; error: string } {
  const asked = setting.kind === 'personal' && setting.confirm_above_owner === true;
  if (!isAboveOwner(problem)) {
    return { ask: asked, error: problem instanceof Error && problem.message === setupMessages[409] ? problem.message : setupErrorText(problem) };
  }
  if (mayHandOverAnyway(space, setting, choices, me) && !asked) return { ask: true, error: '' };
  return { ask: false, error: space.looks_personal === true && choices.admin?.id !== me ? notYoursToHandOver : notForThisPerson };
}

const projectOf = (draft: Draft, choices: SetupChoices) =>
  draft.kind === 'unit' ? freeProjects(choices).find(project => project.id === draft.target) : undefined;

/** The levels to pick from. The server refuses a folder above its project's level, so those are not offered. */
export function levelsFor(draft: Draft, choices: SetupChoices) {
  const project = projectOf(draft, choices);
  return levelChoices.filter(([level]) => !project || level === '' || level === 'document'
    || dataLevelRank[level] <= dataLevelRank[project.level]);
}

/** What would be saved; undefined while something is still missing or not among the choices. */
export function settingOf(draft: Draft, choices: SetupChoices): KbSpaceInput | undefined {
  const { kind, target, level } = draft;
  if (!kind) return undefined;
  if (kind !== 'tenant' && !targetsOf(kind, choices).some(choice => choice.id === target)) return undefined;
  // The owner of a personal space reads all of it whatever the level, so no level is asked for.
  if (kind === 'personal') return { kind, owner_id: target, classification: null };
  if (level === '' || !levelsFor(draft, choices).some(([value]) => value === level)) return undefined;
  const classification = level === 'document' ? null : level;
  if (kind === 'channel') return { kind, channel_id: target, classification };
  if (kind === 'unit') return { kind, unit_id: target, classification };
  return { kind, classification };
}

/** Who will be able to read the folder, in one sentence, before anything is saved. */
export function outcomeText(input: KbSpaceInput, choices: SetupChoices, me: string) {
  const name = (list: readonly Choice[], id: string) => list.find(choice => choice.id === id)?.name ?? '';
  if (input.kind === 'personal') {
    return input.owner_id === me
      ? `設好後只有你讀得到，和文件裡寫明分享的人。其他${tierName('core')}也讀不到。`
      : `設好後只有${name(choices.people, input.owner_id)}讀得到，和文件裡寫明分享的人。你和其他${tierName('core')}都讀不到，之後也只有本人能改這個設定。`;
  }
  const who = input.kind === 'channel' ? `頻道「${name(choices.channels, input.channel_id)}」的成員`
    : input.kind === 'unit' ? `專案「${name(choices.projects, input.unit_id)}」的成員` : '全公司的人';
  return `設好後${who}就讀得到${input.kind === 'tenant' ? '' : '，文件裡寫明分享的人也可以'}；每個人只看得到自己身分能看的等級。`;
}

export function FolderSetupForm({ space, choices, me, draft, secondLook, busy, error, onDraft, onSubmit, onBack, onCancel,
  heading = '設定資料夾', note, submitLabel, canSubmit = true }: {
  space: KbSpace;
  choices: SetupChoices;
  me: string;
  draft: Draft;
  /** The second confirmation is on screen. */
  secondLook: boolean;
  busy: boolean;
  error: string;
  onDraft: (draft: Draft) => void;
  onSubmit: () => void;
  onBack: () => void;
  onCancel: () => void;
  /** Changing a folder that is already set: the same form under another name, with what the change does. */
  heading?: string;
  note?: ReactNode;
  submitLabel?: string;
  canSubmit?: boolean;
}) {
  const isAdmin = choices.admin?.id === me;
  const name = spaceName(space.folder);
  const { kind } = draft;
  const setting = settingOf(draft, choices);
  const restricted = space.looks_personal === true && !isAdmin;
  const owner = allowedOwner(space, choices, me);
  const levels = levelsFor(draft, choices);
  const project = projectOf(draft, choices);
  const takenProjects = kind === 'unit' && !restricted ? choices.projects.filter(choice => choice.taken) : [];
  const adminName = choices.admin && `（目前是${choices.admin.name}）`;
  const targets = restricted ? (owner ? [owner] : []) : kind && kind !== 'tenant' ? targetsOf(kind, choices) : [];
  if (restricted && !owner) {
    return (
      <div className="kb-setup-form" role="group" aria-label={'設定資料夾：' + name}>
        <p><strong>請主要管理員設定{adminName}。</strong></p>
        <p className="muted">{space.suggested_owner_id === me
          ? '名稱像是你自己的資料夾。看起來像個人的資料夾，不能由本人設給自己。'
          : '名稱像是個人的資料夾，但看不出是哪一位成員的。'}</p>
        <div className="form-actions"><button type="button" className="outline" onClick={onCancel}>關閉</button></div>
      </div>
    );
  }
  if (secondLook && setting) {
    return (
      <div className="kb-setup-form" role="group" aria-label={'再確認一次：' + name}>
        <p><strong>「{name}」看起來像個人的資料夾。</strong>確定不是誰的私人筆記嗎？</p>
        <p>{outcomeText(setting, choices, me)}</p>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="form-actions">
          <button type="button" className="primary" disabled={busy} onClick={onSubmit}>{busy ? '儲存中…' : '確定不是個人的，照這樣設'}</button>
          <button type="button" className="outline" disabled={busy} onClick={onBack}>回去改</button>
        </div>
      </div>
    );
  }
  return (
    <form className="kb-setup-form" aria-label={heading + '：' + name} onSubmit={event => { event.preventDefault(); onSubmit(); }}>
      <fieldset disabled={busy}>
        <legend>這個資料夾是誰的？</legend>
        {kinds.map(value => (
          <label key={value}>
            <input type="radio" name="kind" value={value} checked={kind === value} disabled={!mayUseKind(space, value, isAdmin)}
              onChange={() => { onDraft({ kind: value, target: '', level: draft.level }); }} />
            {kindNames[value]}
          </label>
        ))}
      </fieldset>
      {restricted && owner && (
        <p className="muted">名稱像是{owner.name}的資料夾，所以只能設成{owner.name}的個人空間。要改成別的，只有主要管理員可以{adminName}。</p>
      )}
      {kind && kind !== 'tenant' && (
        <label>{targetNames[kind]}
          <select value={targets.some(choice => choice.id === draft.target) ? draft.target : ''} disabled={busy}
            onChange={event => { onDraft({ ...draft, target: event.currentTarget.value }); }}>
            <option value="">請選擇</option>
            {targets.map(choice => <option key={choice.id} value={choice.id}>{choice.name}</option>)}
            {takenProjects.map(choice => <option key={choice.id} value={choice.id} disabled>{choice.name}（已經有知識資料夾）</option>)}
          </select>
        </label>
      )}
      {kind && kind !== 'tenant' && targets.length === 0 && (
        <p className="muted">{takenProjects.length > 0 ? '專案都已經有知識資料夾了，一個專案只能有一個。' : `目前沒有可以選的${kindNames[kind]}。`}</p>
      )}
      {kind && kind !== 'personal' && (
        <label>資料等級
          <select value={levels.some(([value]) => value === draft.level) ? draft.level : ''} disabled={busy}
            onChange={event => {
              const level = levelChoices.find(([value]) => value === event.currentTarget.value)?.[0] ?? '';
              onDraft({ ...draft, level });
            }}>
            <option value="">請選擇</option>
            {levels.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
      )}
      {project && levels.length < levelChoices.length && (
        <p className="muted">專案「{project.name}」的等級是「{levelNames[project.level]}」，資料夾不能設得比它高。</p>
      )}
      {setting && <p role="note">{outcomeText(setting, choices, me)}</p>}
      {note}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="form-actions">
        <button type="submit" className="primary" disabled={busy || !setting || !canSubmit || !maySave(space, setting, choices, me)}>
          {busy ? '儲存中…' : submitLabel ?? (needsSecondLook(space, draft) ? '下一步' : '儲存設定')}</button>
        <button type="button" className="outline" disabled={busy} onClick={onCancel}>取消</button>
      </div>
    </form>
  );
}

/** Asked of the admin only, after the server refused: which level, which document or how many is not said. */
export function HandOverWarning({ space, setting, choices, me, busy, error, onConfirm, onBack }: {
  space: KbSpace; setting: Extract<KbSpaceInput, { kind: 'personal' }>; choices: SetupChoices; me: string;
  busy: boolean; error: string; onConfirm: () => void; onBack: () => void;
}) {
  const name = spaceName(space.folder);
  const owner = choices.people.find(person => person.id === setting.owner_id)?.name ?? '';
  return (
    <div className="kb-setup-form" role="group" aria-label={'確定交給對方：' + name}>
      <p role="alert"><strong>「{name}」裡面有超過{owner}上限的內容。</strong>交出去後，{owner}讀得到整個資料夾。</p>
      <p>{outcomeText(setting, choices, me)}這次確認會留下紀錄。</p>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="form-actions">
        <button type="button" className="primary" disabled={busy} onClick={onConfirm}>{busy ? '儲存中…' : `確定交給${owner}`}</button>
        <button type="button" className="outline" disabled={busy} onClick={onBack}>回去改</button>
      </div>
    </div>
  );
}

/** One waiting folder: its name, how many documents, and whether it looks personal. Nothing from inside it. */
export function WaitingFolder({ space, onOpen }: { space: KbSpace; onOpen?: (() => void) | undefined }) {
  return (
    <div className="kb-setup-row">
      <strong>{spaceName(space.folder)}</strong>
      {space.doc_count !== undefined && <span className="muted">{space.doc_count} 份文件</span>}
      {space.looks_personal && <span className="kb-awaiting">疑似個人</span>}
      {onOpen && <button type="button" className="outline" aria-label={'設定資料夾「' + spaceName(space.folder) + '」'} onClick={onOpen}>設定</button>}
    </div>
  );
}

/** A waiting folder is first set by applying a preview of it. One that someone else has set meanwhile, or that now looks
 *  personal when it did not, is not previewed: the form would be for another folder. */
export async function previewFolder(api: KbSetupApi, importApi: KbImportApi, seen: KbSpace, input: KbSpaceInput) {
  const now = (await api.spaces(seen.source_id)).find(space => space.folder === seen.folder);
  if (now?.awaiting_setup !== true || (now.looks_personal === true) !== (seen.looks_personal === true)) throw new Error(setupMessages[409]);
  return importApi.preview(seen.source_id, seen.folder, input);
}

/** The preview on screen: what it was made of, and what the server last said about it. */
interface Shown {
  input: KbSpaceInput;
  preview: KbImportPreview;
  outcome: string;
  closed: boolean;
  again: boolean;
  refresh?: ReturnType<typeof refreshedConfirmations>;
}

/** A refusal closes the preview on screen, except the one given while Computer Use may still be running: then it stays as it
 *  was, with what is ticked. */
export const afterPreviewRefusal = <T extends Pick<Shown, 'closed' | 'again'>>(shown: T, problem: unknown): T =>
  waitsForComputerUse(problem) ? shown : { ...shown, closed: true, again: previewRefusal(problem).again };

function FolderEditor({ api, importApi, space, choices, me, onSaved, onCancel }: {
  api: KbSetupApi; importApi: KbImportApi; space: KbSpace; choices: SetupChoices; me: string; onSaved: () => void; onCancel: () => void;
}) {
  const [draft, setDraft] = useState(() => startDraft(space, choices));
  const [secondLook, setSecondLook] = useState(false);
  const [aboveOwner, setAboveOwner] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [shown, setShown] = useState<Shown>();
  const [working, setWorking] = useState<'apply' | 'again'>();
  const setting = settingOf(draft, choices);
  /** From the form or a warning: a preview, which sets nothing yet. */
  const save = (input: KbSpaceInput) => {
    setBusy(true);
    setError('');
    previewFolder(api, importApi, space, input).then(preview => {
      setShown({ input, preview, outcome: outcomeText(input, choices, me), closed: false, again: false });
    },
      (problem: unknown) => {
        setAboveOwner(afterRefusal(problem, space, input, choices, me).ask);
        setError(previewRefusal(problem).error);
      }).finally(() => { setBusy(false); });
  };
  if (shown) {
    const { input, preview, outcome } = shown;
    const refused = (problem: unknown) => {
      const next = previewRefusal(problem);
      setShown(afterPreviewRefusal(shown, problem));
      setError(next.error);
    };
    return (
      <ImportPreviewCard key={preview.preview_id} preview={preview} outcome={outcome} working={working}
        error={error} closed={shown.closed} again={shown.again}
        onApply={confirmed => {
          if (working) return;
          setWorking('apply');
          setError('');
          importApi.apply(space.source_id, preview, confirmed).then(onSaved, (problem: unknown) => {
            if (!isAboveOwner(problem)) { refused(problem); return; }
            // Only the admin is asked; the confirmed setting is previewed again before it is applied.
            const next = afterRefusal(problem, space, input, choices, me);
            setShown(undefined);
            setAboveOwner(next.ask);
            setError(next.error);
          }).finally(() => { setWorking(undefined); });
        }}
        onAgain={confirmed => {
          if (working) return;
          setWorking('again');
          setError('');
          previewFolder(api, importApi, space, input).then(next => {
            const nextOutcome = outcomeText(input, choices, me);
            const refresh = refreshedConfirmations(preview, next, outcome, nextOutcome, confirmed);
            setShown({ input, preview: next, outcome: nextOutcome, closed: false, again: false, refresh });
          },
            refused).finally(() => { setWorking(undefined); });
        }}
        onBack={() => { setShown(undefined); setError(''); }}
        initialConfirmed={shown.refresh?.confirmed}
        refreshMessage={shown.closed ? undefined : shown.refresh?.message} />
    );
  }
  if (aboveOwner && setting?.kind === 'personal') {
    return (
      <HandOverWarning space={space} setting={setting} choices={choices} me={me} busy={busy} error={error}
        onConfirm={() => { if (!busy) save({ ...setting, confirm_above_owner: true }); }}
        onBack={() => { setAboveOwner(false); setError(''); }} />
    );
  }
  return (
    <FolderSetupForm space={space} choices={choices} me={me} draft={draft} secondLook={secondLook} busy={busy} error={error}
      submitLabel="下一步"
      onDraft={next => { setDraft(next); setError(''); }}
      onBack={() => { setSecondLook(false); setError(''); }}
      onCancel={onCancel}
      onSubmit={() => {
        if (busy || !setting || !maySave(space, setting, choices, me)) return;
        if (needsSecondLook(space, draft) && !secondLook) { setSecondLook(true); return; }
        save(setting);
      }} />
  );
}

export type ChannelChoice = Choice & Pick<Channel, 'visibility' | 'my_role'>;

/** The channels a folder can be given to: the server takes a private one only from a member of it. `current`: the one
 *  the folder is set to stays listed. */
export const folderChannels = (channels: readonly ChannelChoice[], current?: string | null) =>
  channels.filter(channel => channel.visibility === 'public' || channel.my_role !== null || channel.id === current);

export interface FolderSetupContext {
  api: KbSetupApi;
  /** The first setting of a folder: preview, then apply. */
  importApi?: KbImportApi | undefined;
  me: string;
  people: readonly Choice[];
  /** Every one in use; folderChannels picks what a form lists. */
  channels: readonly ChannelChoice[];
  /** GET /api/members: says who the workspace admin is. */
  loadAdmin: () => Promise<Choice | undefined>;
}

/** 「來源」 → the folders of one source that still wait. Rendered only where the source list is (core tier). */
export function FolderSetup({ sourceId, waiting, context, onChanged }: {
  sourceId: string;
  /** The source's standing list; a new array after every reload, so the folders are read again. */
  waiting: readonly string[];
  context: FolderSetupContext;
  onChanged: () => void;
}) {
  const { api, importApi = httpKbImportApi, me, people, channels, loadAdmin } = context;
  const [spaces, setSpaces] = useState<KbSpace[]>();
  const [projects, setProjects] = useState<readonly ProjectChoice[]>([]);
  const [admin, setAdmin] = useState<Choice>();
  const [open, setOpen] = useState<string>();
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const [attempt, setAttempt] = useState(0);
  const any = waiting.length > 0;
  useEffect(() => {
    if (!any) return;
    let active = true;
    api.spaces(sourceId).then(items => {
      if (!active) return;
      setSpaces(items.filter(space => space.awaiting_setup === true));
      setError('');
    }, (problem: unknown) => { if (active) setError(problem instanceof Error ? problem.message : '載入失敗。'); });
    return () => { active = false; };
  }, [api, sourceId, waiting, any, attempt]);
  useEffect(() => {
    if (!any) return;
    let active = true;
    // Without this the form still works: no project to pick. Read again after every save, which may have used one up.
    api.projects().then(items => { if (active) setProjects(items); }, () => undefined);
    return () => { active = false; };
  }, [api, waiting, any]);
  useEffect(() => {
    if (!any) return;
    let active = true;
    // Without this the form still works: nobody is taken for the admin.
    loadAdmin().then(found => { if (active) setAdmin(found); }, () => undefined);
    return () => { active = false; };
  }, [loadAdmin, any]);
  if (!any) return saved ? <p role="status">{saved}</p> : null;
  return (
    <section className="kb-setup" aria-label="等設定的資料夾">
      <p className="muted">設定好之前先鎖著。這裡只看得到名稱和文件數，看不到檔名和內容。</p>
      {saved && <p role="status">{saved}</p>}
      {error && <p className="error" role="alert">{error} <button type="button" className="link" onClick={() => { setAttempt(current => current + 1); }}>再試一次</button></p>}
      <ul>
        {spaces?.map(space => (
          <li key={space.folder}>
            <WaitingFolder space={space} onOpen={open === space.folder ? undefined : () => { setOpen(space.folder); setSaved(''); }} />
            {open === space.folder && <FolderEditor api={api} importApi={importApi} space={space} choices={{ people, channels: folderChannels(channels), projects, admin }} me={me}
              onCancel={() => { setOpen(undefined); }}
              onSaved={() => {
                setOpen(undefined);
                setSaved(`已設定「${spaceName(space.folder)}」。`);
                setSpaces(current => current?.filter(item => item.folder !== space.folder));
                onChanged();
              }} />}
          </li>
        ))}
      </ul>
    </section>
  );
}
