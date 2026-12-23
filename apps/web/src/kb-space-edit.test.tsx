import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { kbSpaceRecord } from '@brain-ripple/contracts/kb';

import { ApiFailure } from './api.ts';
import { projectSetupMessages, setupMessages } from './kb-setup-api.ts';
import type { KbSetupApi, KbSpace, KbSpaceInput } from './kb-setup-api.ts';
import {
  changedMeanwhile, changeErrorText, changesOf, choicesFor, currentOf, draftOf, FolderChange, othersPersonal, refusedChange, saveChange,
  settingText,
} from './kb-space-edit.tsx';
import { folderChannels, notForThisPerson, settingOf } from './kb-setup.tsx';
import type { ChannelChoice, SetupChoices } from './kb-setup.tsx';

// FAKE people, channels and projects.
const set = (extra: Partial<KbSpace> = {}): KbSpace => kbSpaceRecord.parse({
  source_id: 'kbs_main', folder: '業務', kind: 'channel', channel_id: 'chn_sales', owner_id: null, unit_id: null,
  classification: 'confidential', awaiting_setup: false, ...extra,
});
const choices: SetupChoices = {
  people: [{ id: 'usr_core', name: '可可' }, { id: 'usr_ming', name: '小明' }],
  channels: [{ id: 'chn_sales', name: '業務群' }, { id: 'chn_ops', name: '營運群' }],
  projects: [{ id: 'ou_web', name: '官網改版', level: 'secret', taken: true }, { id: 'ou_shop', name: '門市裝修', level: 'secret', taken: true }],
};
const me = 'usr_core';
const nothing = () => undefined;
const saving = () => vi.fn((_source: string, _folder: string, input: KbSpaceInput) => Promise.resolve(set(input as Partial<KbSpace>)));
const api = (now: KbSpace[], setSpace: KbSetupApi['setSpace'] = saving()): KbSetupApi => ({
  spaces: () => Promise.resolve(now), setSpace, projects: () => Promise.resolve([]),
});

test('the form starts from what the folder is set to now', () => {
  expect(draftOf(set())).toEqual({ kind: 'channel', target: 'chn_sales', level: 'confidential' });
  expect(draftOf(set({ kind: 'tenant', channel_id: null, classification: null }))).toEqual({ kind: 'tenant', target: '', level: 'document' });
  expect(draftOf(set({ kind: 'tenant', channel_id: null, classification: 'public' }))).toEqual({ kind: 'tenant', target: '', level: 'document' });
  expect(draftOf(set({ kind: 'personal', channel_id: null, owner_id: me, classification: null })))
    .toEqual({ kind: 'personal', target: me, level: '' });
  const project = set({ kind: 'unit', channel_id: null, unit_id: 'ou_web', classification: 'internal' });
  // Its own project is offered again; another project that has a folder is not.
  const offered = choicesFor(project, choices);
  expect(settingOf(draftOf(project), offered)).toEqual(currentOf(project));
  expect(settingOf({ kind: 'unit', target: 'ou_shop', level: 'internal' }, offered)).toBeUndefined();
});

test('each change says whether more people may read the folder (放寬) or fewer (收緊)', () => {
  const channel = currentOf(set());
  if (!channel) throw new Error('no setting');
  const changes = (after: KbSpaceInput, before = channel) => changesOf(before, after, choices, me);
  expect(changes({ kind: 'channel', channel_id: 'chn_sales', classification: 'confidential' })).toEqual([]);
  // To everyone, or to another group of people: wider.
  expect(changes({ kind: 'tenant', classification: 'confidential' })).toEqual([
    { widens: true, text: '讀得到的人：從「頻道「業務群」的成員」改成「全公司的人」' }]);
  expect(changes({ kind: 'channel', channel_id: 'chn_ops', classification: 'confidential' }).map(change => change.widens)).toEqual([true]);
  expect(changes({ kind: 'personal', owner_id: 'usr_ming', classification: null }).map(change => change.widens)).toEqual([true, true]);
  // From everyone to one channel: narrower.
  expect(changes(channel, { kind: 'tenant', classification: 'confidential' }).map(change => change.widens)).toEqual([false]);
  // A lower floor is wider; a higher one narrower.
  expect(changes({ kind: 'channel', channel_id: 'chn_sales', classification: null })).toEqual([
    { widens: true, text: '資料等級：從「至少「機密」」改成「照每份文件自己標的」' }]);
  expect(changes({ kind: 'channel', channel_id: 'chn_sales', classification: 'secret' }).map(change => change.widens)).toEqual([false]);
  // Both at once: each is listed.
  expect(changes({ kind: 'tenant', classification: 'secret' }).map(change => change.widens)).toEqual([true, false]);
  // 「公開」 as a floor is the same as none.
  expect(changes({ kind: 'channel', channel_id: 'chn_sales', classification: null },
    { kind: 'channel', channel_id: 'chn_sales', classification: 'public' })).toEqual([]);
});

test('into a personal space is narrower only from everyone into my own; taking the floor off there is wider', () => {
  const widens = (before: KbSpaceInput, after: KbSpaceInput) => changesOf(before, after, choices, me).map(change => change.widens);
  const everyone: KbSpaceInput = { kind: 'tenant', classification: null };
  const mine: KbSpaceInput = { kind: 'personal', owner_id: me, classification: null };
  const theirs: KbSpaceInput = { kind: 'personal', owner_id: 'usr_ming', classification: null };
  expect(widens(everyone, mine)).toEqual([false]);
  // Someone else reads all of it, above their tier too.
  expect(widens(everyone, theirs)).toEqual([true]);
  // From a channel or a project, even into my own: I may not be one of its members.
  expect(widens({ kind: 'channel', channel_id: 'chn_sales', classification: null }, mine)).toEqual([true]);
  expect(widens({ kind: 'unit', unit_id: 'ou_web', classification: null }, mine)).toEqual([true]);
  // A personal space has no floor: the documents' own lower levels apply again, so it is listed and asks again.
  expect(changesOf({ kind: 'tenant', classification: 'confidential' }, mine, choices, me)).toEqual([
    { widens: false, text: '讀得到的人：從「全公司的人」改成「只有你」' },
    { widens: true, text: '資料等級：從「至少「機密」」改成「照每份文件自己標的」' }]);
});

test('the channel menu lists what can be picked now, and the channel the folder is set to', () => {
  const channel = (id: string, visibility: ChannelChoice['visibility'], my_role: ChannelChoice['my_role']): ChannelChoice =>
    ({ id, name: id, visibility, my_role });
  const all = [
    channel('chn_public_in', 'public', 'member'), channel('chn_public_out', 'public', null),
    channel('chn_private_in', 'private', 'owner'), channel('chn_private_set', 'private', null), channel('chn_private_other', 'private', null),
  ];
  const ids = (current?: string | null) => folderChannels(all, current).map(item => item.id);
  expect(ids()).toEqual(['chn_public_in', 'chn_public_out', 'chn_private_in']);
  expect(ids(null)).toEqual(ids());
  expect(ids('chn_private_set')).toEqual(['chn_public_in', 'chn_public_out', 'chn_private_in', 'chn_private_set']);
});

test('someone else\'s personal space has no 修改; my own does', () => {
  const theirs = set({ kind: 'personal', channel_id: null, owner_id: 'usr_ming', classification: null });
  const mine = set({ kind: 'personal', channel_id: null, owner_id: me, classification: null });
  expect(othersPersonal(theirs, me)).toBe(true);
  expect(othersPersonal(mine, me)).toBe(false);
  expect(othersPersonal(set(), me)).toBe(false);
  expect(settingText(theirs, choices, me)).toBe('小明的個人空間');
  expect(settingText(mine, choices, me)).toBe('你的個人空間');
  expect(settingText(set(), choices, me)).toBe('頻道「業務群」的成員・至少「機密」');
});

test('the form opens with nothing to save until something is changed', () => {
  const html = renderToStaticMarkup(<FolderChange api={api([])} space={set()} choices={choices} me={me} onSaved={nothing} onCancel={nothing} />);
  expect(html).toContain('修改資料夾：業務');
  expect(html).toContain('和現在的設定一樣，沒有要存的改動。');
  expect(html).toMatch(/<button type="submit"[^>]*disabled=""[^>]*>儲存修改<\/button>/);
});

test('a change is saved only while the folder is still set as the form showed it', async () => {
  const seen = set();
  const tenant: KbSpaceInput = { kind: 'tenant', classification: 'confidential' };
  const saved = saving();
  await saveChange(api([seen], saved), seen, tenant);
  expect(saved).toHaveBeenCalledWith('kbs_main', '業務', tenant);
  for (const now of [[], [set({ classification: 'internal' })], [set({ channel_id: 'chn_ops' })], [set({ awaiting_setup: true })]]) {
    const unsaved = saving();
    await expect(saveChange(api(now, unsaved), seen, tenant)).rejects.toThrow(setupMessages[409]);
    expect(unsaved).not.toHaveBeenCalled();
  }
});

test('a refusal from the server is told apart from a change someone made meanwhile', async () => {
  const seen = set();
  const tenant: KbSpaceInput = { kind: 'tenant', classification: 'confidential' };
  const refusing = { ...api([seen]), setSpace: () => Promise.reject(new ApiFailure(409, setupMessages)) };
  const refused = await saveChange(refusing, seen, tenant).then(() => undefined, (problem: unknown) => problem);
  expect(changeErrorText(refused, tenant)).toBe(refusedChange);
  // Trying again does not help when the new readers may not read some documents: the text says what to change.
  expect(refusedChange).toContain('改選別的對象或等級');
  expect(refusedChange).not.toBe(changedMeanwhile);
  const stale = await saveChange(api([set({ classification: 'internal' })]), seen, tenant).then(() => undefined, (problem: unknown) => problem);
  expect(changeErrorText(stale, tenant)).toBe(changedMeanwhile);
  const project: KbSpaceInput = { kind: 'unit', unit_id: 'ou_web', classification: 'internal' };
  expect(changeErrorText(new ApiFailure(409, projectSetupMessages), project)).toBe(projectSetupMessages[409]);
  expect(changeErrorText(new ApiFailure(403, setupMessages), tenant)).toBe(setupMessages[403]);
  // Nobody may confirm this for a folder that is already set, so there is only another person to pick.
  expect(changeErrorText(new ApiFailure(409, setupMessages, 'ABOVE_OWNER_LEVEL'), { kind: 'personal', owner_id: 'usr_ming', classification: null }))
    .toBe(notForThisPerson);
});
