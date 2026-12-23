import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import { computerUseRunningText } from '@brain-ripple/contracts/desktop';
import { kbImportPreview, kbSpaceRecord } from '@brain-ripple/contracts/kb';
import { defaultTierLabels } from '@brain-ripple/contracts/members';

import { ApiFailure } from './api.ts';
import { httpKbImportApi, httpKbSetupApi, importRefusalTexts, isAboveOwner, previewRefusal, previewTooOften, projectSetupMessages, setupErrorText, setupMessages } from './kb-setup-api.ts';
import type { KbImportApi, KbImportPreview, KbSetupApi, KbSpace, KbSpaceInput } from './kb-setup-api.ts';
import { afterPreviewRefusal, afterRefusal, allowedOwner, FolderSetupForm, HandOverWarning, levelsFor, maySave, mayUseKind, needsSecondLook, notForThisPerson, notYoursToHandOver, outcomeText, previewFolder, settingOf, startDraft, WaitingFolder } from './kb-setup.tsx';
import type { Draft, SetupChoices } from './kb-setup.tsx';

const space = (extra: Partial<KbSpace> = {}): KbSpace => kbSpaceRecord.parse({
  source_id: 'kbs_main', folder: '業務', kind: 'tenant', channel_id: null, owner_id: null, unit_id: null,
  classification: 'secret', awaiting_setup: true, doc_count: 12, ...extra,
});
const personal = space({ folder: '小明日記', looks_personal: true, suggested_owner_id: 'usr_ming' });
const choices: SetupChoices = {
  people: [{ id: 'usr_admin', name: '安安' }, { id: 'usr_core', name: '可可' }, { id: 'usr_ming', name: '小明' }],
  channels: [{ id: 'chn_sales', name: '業務群' }],
  projects: [{ id: 'ou_web', name: '官網改版', level: 'internal', taken: false }, { id: 'ou_audit', name: '年度稽核', level: 'secret', taken: false },
    { id: 'ou_press', name: '公開活動', level: 'public', taken: false }, { id: 'ou_shop', name: '門市裝修', level: 'secret', taken: true }],
  admin: { id: 'usr_admin', name: '安安' },
};
const nothing = () => undefined;
const form = (shown: KbSpace, me: string, draft: Draft, secondLook = false, error = '', offered = choices) => renderToStaticMarkup(
  <FolderSetupForm space={shown} choices={offered} me={me} draft={draft} secondLook={secondLook} busy={false} error={error}
    onDraft={nothing} onSubmit={nothing} onBack={nothing} onCancel={nothing} />);
const radio = (html: string, kind: string) => new RegExp(`<input[^>]*value="${kind}"[^>]*>`).exec(html)?.[0] ?? '';

afterEach(() => { vi.unstubAllGlobals(); });

test('a waiting folder shows its name, how many documents and 疑似個人, and no starting level', () => {
  const html = renderToStaticMarkup(<WaitingFolder space={personal} onOpen={nothing} />);
  expect(html).toContain('小明日記');
  expect(html).toContain('12 份文件');
  expect(html).toContain('疑似個人');
  expect(html).not.toContain('極機密');
  const plain = renderToStaticMarkup(<WaitingFolder space={space({ doc_count: undefined })} />);
  expect(plain).not.toContain('份文件');
  expect(plain).not.toContain('疑似個人');
});

test('nothing is chosen for an ordinary folder, and it cannot be saved until kind, target and level are', () => {
  const draft = startDraft(space(), choices);
  expect(draft).toEqual({ target: '', level: '' });
  expect(settingOf(draft, choices)).toBeUndefined();
  expect(settingOf({ kind: 'tenant', target: '', level: '' }, choices)).toBeUndefined();
  expect(settingOf({ kind: 'channel', target: '', level: 'internal' }, choices)).toBeUndefined();
  // Not among the choices (a channel that was archived meanwhile).
  expect(settingOf({ kind: 'channel', target: 'chn_gone', level: 'internal' }, choices)).toBeUndefined();
  expect(form(space(), 'usr_core', draft)).toMatch(/<button type="submit"[^>]*disabled=""/);
});

test('each kind is sent in the shape the server takes', () => {
  expect(settingOf({ kind: 'tenant', target: '', level: 'document' }, choices)).toEqual({ kind: 'tenant', classification: null });
  expect(settingOf({ kind: 'channel', target: 'chn_sales', level: 'confidential' }, choices))
    .toEqual({ kind: 'channel', channel_id: 'chn_sales', classification: 'confidential' });
  expect(settingOf({ kind: 'unit', target: 'ou_audit', level: 'secret' }, choices))
    .toEqual({ kind: 'unit', unit_id: 'ou_audit', classification: 'secret' });
  expect(settingOf({ kind: 'personal', target: 'usr_ming', level: '' }, choices))
    .toEqual({ kind: 'personal', owner_id: 'usr_ming', classification: null });
});

test('a folder given to a project cannot be set above the level of the project', () => {
  const levels = (kind: Draft['kind'], target: string) => levelsFor({ ...(kind && { kind }), target, level: '' }, choices).map(([level]) => level);
  expect(levels('unit', 'ou_press')).toEqual(['document']);
  expect(levels('unit', 'ou_web')).toEqual(['document', 'internal']);
  for (const [kind, target] of [['unit', 'ou_audit'], ['unit', ''], ['channel', 'chn_sales'], ['tenant', '']] as const) {
    expect(levels(kind, target)).toEqual(['document', 'internal', 'confidential', 'secret']);
  }
  // The level was picked before the project: it is asked for again, and nothing can be saved until then.
  const high: Draft = { kind: 'unit', target: 'ou_web', level: 'confidential' };
  expect(settingOf(high, choices)).toBeUndefined();
  const html = form(space(), 'usr_core', high);
  expect(html).toContain('專案「官網改版」的等級是「內部」，資料夾不能設得比它高。');
  for (const level of ['confidential', 'secret']) expect(html).not.toContain(`<option value="${level}"`);
  expect(html).toMatch(/<button type="submit"[^>]*disabled=""/);
  expect(form(space(), 'usr_core', { ...high, level: 'internal' })).not.toMatch(/<button type="submit"[^>]*disabled=""/);
  expect(form(space(), 'usr_core', { ...high, target: 'ou_audit' })).not.toContain('資料夾不能設得比它高');
});

test('a project that already has a knowledge folder cannot be picked for another', () => {
  const taken: Draft = { kind: 'unit', target: 'ou_shop', level: 'internal' };
  expect(settingOf(taken, choices)).toBeUndefined();
  const html = form(space(), 'usr_core', taken);
  expect(html).toContain('<option value="ou_shop" disabled="">門市裝修（已經有知識資料夾）</option>');
  expect(html).toContain('<option value="ou_web">官網改版</option>');
  expect(html).toMatch(/<button type="submit"[^>]*disabled=""/);
  // Only such projects left: say so, not that there are none.
  const full = { ...choices, projects: choices.projects.filter(project => project.taken) };
  expect(form(space(), 'usr_core', { kind: 'unit', target: '', level: '' }, false, '', full)).toContain('專案都已經有知識資料夾了，一個專案只能有一個。');
  expect(form(space(), 'usr_core', { kind: 'unit', target: '', level: '' }, false, '', { ...choices, projects: [] })).toContain('目前沒有可以選的專案。');
});

test('a folder that looks personal starts as 個人空間 with the suggested owner, if still a member', () => {
  expect(startDraft(personal, choices)).toEqual({ kind: 'personal', target: 'usr_ming', level: '' });
  expect(startDraft({ ...personal, suggested_owner_id: 'usr_left' }, choices)).toEqual({ kind: 'personal', target: '', level: '' });
  expect(startDraft({ ...personal, suggested_owner_id: null }, choices).target).toBe('');
});

test('only the admin may choose another kind for a folder that looks personal', () => {
  expect(mayUseKind(personal, 'tenant', false)).toBe(false);
  expect(mayUseKind(personal, 'personal', false)).toBe(true);
  expect(mayUseKind(personal, 'tenant', true)).toBe(true);
  expect(mayUseKind(space(), 'tenant', false)).toBe(true);
  const core = form(personal, 'usr_core', startDraft(personal, choices));
  for (const kind of ['channel', 'unit', 'tenant']) expect(radio(core, kind)).toContain('disabled=""');
  expect(radio(core, 'personal')).not.toContain('disabled=""');
  expect(core).toContain('只有主要管理員可以（目前是安安）');
  const admin = form(personal, 'usr_admin', startDraft(personal, choices));
  for (const kind of ['channel', 'unit', 'tenant', 'personal']) expect(radio(admin, kind)).not.toContain('disabled=""');
  expect(admin).not.toContain('只有主要管理員可以');
});

const toPerson = (owner_id: string): KbSpaceInput => ({ kind: 'personal', owner_id, classification: null });

test('a folder that looks personal goes only to the member its name points at, unless the admin sets it', () => {
  expect(allowedOwner(personal, choices, 'usr_core')?.id).toBe('usr_ming');
  expect(maySave(personal, toPerson('usr_ming'), choices, 'usr_core')).toBe(true);
  // Not themselves (they could read all of it and then open it), nor anyone else.
  expect(maySave(personal, toPerson('usr_core'), choices, 'usr_core')).toBe(false);
  expect(maySave(personal, toPerson('usr_admin'), choices, 'usr_core')).toBe(false);
  expect(maySave(personal, { kind: 'tenant', classification: 'secret' }, choices, 'usr_core')).toBe(false);
  expect(maySave(personal, toPerson('usr_admin'), choices, 'usr_admin')).toBe(true);
  expect(maySave(space(), toPerson('usr_core'), choices, 'usr_core')).toBe(true);
  // Who the admin is has not loaded: nobody is taken for the admin.
  expect(maySave(personal, toPerson('usr_admin'), { ...choices, admin: undefined }, 'usr_admin')).toBe(false);
  const html = form(personal, 'usr_core', startDraft(personal, choices));
  expect(html).toContain('只能設成小明的個人空間');
  expect(html).toContain('value="usr_ming"');
  for (const other of ['usr_core', 'usr_admin']) expect(html).not.toContain(`value="${other}"`);
  expect(html).not.toMatch(/<button type="submit"[^>]*disabled=""/);
});

test('without a suggested member, or when that is the reader, the form only says 請主要管理員設定', () => {
  const unknown = { ...personal, suggested_owner_id: null };
  const left = { ...personal, suggested_owner_id: 'usr_left' };
  const own = { ...personal, suggested_owner_id: 'usr_core' };
  for (const shown of [unknown, left, own]) {
    expect(allowedOwner(shown, choices, 'usr_core')).toBeUndefined();
    expect(maySave(shown, toPerson('usr_core'), choices, 'usr_core')).toBe(false);
    const html = form(shown, 'usr_core', startDraft(shown, choices));
    expect(html).toContain('請主要管理員設定（目前是安安）');
    expect(html).not.toContain('type="submit"');
    expect(html).not.toContain('type="radio"');
    expect(html).not.toContain('<select');
    expect(form(shown, 'usr_admin', startDraft(shown, choices))).toContain('type="submit"');
  }
  expect(form(own, 'usr_core', startDraft(own, choices))).toContain('名稱像是你自己的資料夾');
  expect(form(left, 'usr_core', startDraft(left, choices))).toContain('看不出是哪一位成員的');
});

test('the admin confirms a second time before such a folder is opened to others', () => {
  const open: Draft = { kind: 'tenant', target: '', level: 'internal' };
  expect(needsSecondLook(personal, open)).toBe(true);
  expect(needsSecondLook(personal, startDraft(personal, choices))).toBe(false);
  expect(needsSecondLook(space(), open)).toBe(false);
  expect(form(personal, 'usr_admin', open)).toContain('>下一步</button>');
  const second = form(personal, 'usr_admin', open, true);
  expect(second).toContain('看起來像個人的資料夾');
  expect(second).toContain('確定不是個人的，照這樣設');
  expect(second).toContain('全公司的人');
});

test('the form says who will read the folder before it is saved', () => {
  expect(outcomeText({ kind: 'personal', owner_id: 'usr_ming', classification: null }, choices, 'usr_core'))
    .toContain(`你和其他${defaultTierLabels.core}都讀不到`);
  expect(outcomeText({ kind: 'personal', owner_id: 'usr_core', classification: null }, choices, 'usr_core')).toContain('只有你讀得到');
  expect(outcomeText({ kind: 'channel', channel_id: 'chn_sales', classification: null }, choices, 'usr_core')).toContain('頻道「業務群」的成員');
  expect(outcomeText({ kind: 'unit', unit_id: 'ou_web', classification: null }, choices, 'usr_core')).toContain('專案「官網改版」的成員');
});

const apiWith = (now: KbSpace[]) => {
  const setSpace = vi.fn((_source: string, folder: string, input: KbSpaceInput) => Promise.resolve(space({ folder, kind: input.kind })));
  const api: KbSetupApi = { spaces: () => Promise.resolve(now), setSpace, projects: () => Promise.resolve([]) };
  const preview = vi.fn(() => Promise.resolve({} as KbImportPreview));
  const importApi: KbImportApi = { preview, apply: () => Promise.resolve([]) };
  return { api, setSpace, importApi, preview };
};
const toTenant: KbSpaceInput = { kind: 'tenant', classification: 'internal' };

test('a folder someone else has just set, or that now looks personal, is not overwritten', async () => {
  for (const now of [[], [space({ awaiting_setup: false })], [space({ looks_personal: true })]]) {
    const { api, setSpace, importApi, preview } = apiWith(now);
    await expect(previewFolder(api, importApi, space(), toTenant)).rejects.toThrow(setupMessages[409]);
    expect(setSpace).not.toHaveBeenCalled();
    expect(preview).not.toHaveBeenCalled();
  }
  const { api, setSpace, importApi, preview } = apiWith([space()]);
  await previewFolder(api, importApi, space(), toTenant);
  expect(preview).toHaveBeenCalledWith('kbs_main', '業務', toTenant);
  // A waiting folder is never written straight away: only an applied preview sets it.
  expect(setSpace).not.toHaveBeenCalled();
});

test('a refusal says what was not saved and why, and the choice stays on screen', () => {
  expect(setupErrorText(new ApiFailure(403, setupMessages))).toContain('其他設定只有主要管理員可以');
  expect(form(personal, 'usr_core', startDraft(personal, choices), false, setupMessages[403])).toContain('role="alert">設定沒有存：你不能這樣改這個資料夾');
  expect(setupErrorText(new ApiFailure(404, setupMessages))).toContain('找不到這個資料夾');
  expect(setupErrorText(new Error('network'))).toBe('設定沒有存，請稍後再試。');
  const html = form(space(), 'usr_core', { kind: 'channel', target: 'chn_sales', level: 'internal' }, false, setupMessages[404]);
  expect(html).toContain('role="alert">設定沒有存：找不到這個資料夾');
  expect(html).toMatch(/<option value="chn_sales" selected="">/);
});

test('when the server refuses a project for its level, the text says to pick a lower one', async () => {
  vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ error: { code: 'CONFLICT', message: 'x' } }, { status: 409 })));
  const refused = (input: KbSpaceInput) => httpKbSetupApi.setSpace('kbs_main', '業務', input).then(() => '', setupErrorText);
  const project = await refused({ kind: 'unit', unit_id: 'ou_web', classification: 'internal' });
  expect(project).toBe(projectSetupMessages[409]);
  for (const why of ['這個專案已經有知識資料夾', '選的等級高於專案的等級', '剛剛有人改過這個資料夾']) expect(project).toContain(why);
  // Only a project has a level of its own; elsewhere it is somebody else's change.
  expect(await refused(toTenant)).toBe(setupMessages[409]);
  expect(setupMessages[409]).not.toContain('專案');
});

const toMing = { kind: 'personal' as const, owner_id: 'usr_ming', classification: null };
const aboveMing = new ApiFailure(409, setupMessages, 'ABOVE_OWNER_LEVEL');

test('only the admin is asked whether to hand over a folder above its owner\'s limit, once; a core member only reads that they cannot', () => {
  expect(afterRefusal(aboveMing, personal, toMing, choices, 'usr_admin')).toEqual({ ask: true, error: '' });
  // Said yes and still refused (no longer the admin, or the folder was renamed): not asked in a circle.
  expect(afterRefusal(aboveMing, personal, { ...toMing, confirm_above_owner: true }, choices, 'usr_admin')).toEqual({ ask: false, error: notForThisPerson });
  expect(afterRefusal(aboveMing, personal, toMing, choices, 'usr_core')).toEqual({ ask: false, error: notYoursToHandOver });
  // Who the admin is could not be read: nobody is asked.
  expect(afterRefusal(aboveMing, personal, toMing, { ...choices, admin: undefined }, 'usr_admin').ask).toBe(false);
  // Not the person its name points at, or no sign of being anyone's: saying yes would not help.
  expect(afterRefusal(aboveMing, personal, { ...toMing, owner_id: 'usr_core' }, choices, 'usr_admin')).toEqual({ ask: false, error: notForThisPerson });
  expect(afterRefusal(aboveMing, space({ suggested_owner_id: 'usr_ming' }), toMing, choices, 'usr_admin'))
    .toEqual({ ask: false, error: notForThisPerson });
  expect(afterRefusal(aboveMing, space(), toMing, choices, 'usr_core')).toEqual({ ask: false, error: notForThisPerson });
});

test('any other refusal is no question, and a failed confirmation stays where it was', () => {
  const changed = new ApiFailure(409, setupMessages, 'CONFLICT');
  expect(afterRefusal(changed, personal, toMing, choices, 'usr_admin')).toEqual({ ask: false, error: setupMessages[409] });
  expect(afterRefusal(new Error(setupMessages[409]), personal, toMing, choices, 'usr_admin')).toEqual({ ask: false, error: setupMessages[409] });
  expect(afterRefusal(new Error('network'), personal, { ...toMing, confirm_above_owner: true }, choices, 'usr_admin')).toEqual({ ask: true, error: '設定沒有存，請稍後再試。' });
});

test('the warning says who will read the whole folder and that it is recorded, not which level, file or how many', () => {
  const html = renderToStaticMarkup(<HandOverWarning space={personal} setting={toMing} choices={choices} me="usr_admin" busy={false} error=""
    onConfirm={nothing} onBack={nothing} />);
  for (const said of ['「小明日記」裡面有超過小明上限的內容', '小明讀得到整個資料夾', '會留下紀錄', '確定交給小明', '回去改']) expect(html).toContain(said);
  for (const text of [html, notYoursToHandOver, notForThisPerson]) expect(text).not.toMatch(/公開|內部|機密|\d|\.md|職等/);
  // Why it cannot be handed over is for the admin only.
  expect(notYoursToHandOver).not.toContain('上限');
});

test('the client passes on that the folder is above its owner\'s limit, and sends the confirmation only when given', async () => {
  const sent: unknown[] = [];
  vi.stubGlobal('fetch', (_path: string, init: RequestInit) => {
    sent.push(typeof init.body === 'string' ? JSON.parse(init.body) : undefined);
    return Promise.resolve(Response.json({ error: { code: 'ABOVE_OWNER_LEVEL', message: 'x', retryable: false } }, { status: 409 }));
  });
  const refused = (input: KbSpaceInput) => httpKbSetupApi.setSpace('kbs_main', '小明日記', input).then(() => undefined, (problem: unknown) => problem);
  expect(isAboveOwner(await refused(toMing))).toBe(true);
  expect(isAboveOwner(await refused({ ...toMing, confirm_above_owner: true }))).toBe(true);
  expect(sent).toEqual([{ ...toMing, folder: '小明日記' }, { ...toMing, folder: '小明日記', confirm_above_owner: true }]);
  expect(isAboveOwner(new ApiFailure(409, setupMessages, 'CONFLICT'))).toBe(false);
});

test('the client names the folder in the body, never in the path, and lists open projects only, saying which have a folder', async () => {
  const calls: [string, string | undefined, unknown][] = [];
  const unit = (id: string, extra: object) => ({ id, tenant_id: 'tnt_a', kind: 'project', name: id, description: '', archived: false, due_on: null,
    data_level: 'internal', created_by: 'usr_core', channel_id: null, space_id: null, member_count: 1, has_lead: true, my_role: null,
    created_at: '2026-12-13T00:00:00Z', updated_at: '2026-12-13T00:00:00Z', ...extra });
  vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
    calls.push([path, init.method, typeof init.body === 'string' ? JSON.parse(init.body) : undefined]);
    return Promise.resolve(Response.json(init.method === 'PUT' ? space({ folder: '' })
      : { items: [unit('ou_open', {}), unit('ou_bound', { space_id: 'kbsp_1' }), unit('ou_old', { archived: true }), unit('ou_dep', { kind: 'department' })] }));
  });
  await httpKbSetupApi.setSpace('kbs_main', '', toTenant);
  await httpKbSetupApi.setSpace('kbs_main', '產品 規劃', toTenant);
  expect(calls.slice(0, 2)).toEqual([
    ['/api/kb/sources/kbs_main/spaces', 'PUT', { ...toTenant, folder: '' }],
    ['/api/kb/sources/kbs_main/spaces', 'PUT', { ...toTenant, folder: '產品 規劃' }],
  ]);
  expect(await httpKbSetupApi.projects()).toEqual([
    { id: 'ou_open', name: 'ou_open', level: 'internal', taken: false }, { id: 'ou_bound', name: 'ou_bound', level: 'internal', taken: true },
  ]);
});

const failure = (status: number, code?: string, extra: object = {}) =>
  new ApiFailure(status, setupMessages, code, code === undefined ? undefined : { error: { code, message: 'x', retryable: false }, ...extra });

test('each refusal of a preview says what happened, and a new preview is offered only where one may go through', () => {
  expect(previewRefusal(failure(409, 'PREVIEW_STALE', { reason: 'stale' }))).toEqual({ error: importRefusalTexts.stale, again: true });
  // Another tier: a new preview would show something else, so the page is read again first.
  expect(previewRefusal(failure(409, 'PREVIEW_STALE', { reason: 'tier_changed' }))).toEqual({ error: importRefusalTexts.tierChanged, again: false });
  expect(previewRefusal(failure(409, 'PREVIEW_EXPIRED'))).toEqual({ error: importRefusalTexts.expired, again: true });
  expect(previewRefusal(failure(422, 'UNCONFIRMED', { missing: [] }))).toEqual({ error: importRefusalTexts.unconfirmed, again: true });
  expect(previewRefusal(failure(409, 'NOT_AWAITING'))).toEqual({ error: importRefusalTexts.notAwaiting, again: false });
  expect(previewRefusal(failure(429, 'RATE_LIMITED'))).toEqual({ error: previewTooOften, again: true });
  expect(previewRefusal(failure(503, 'UNAVAILABLE'))).toEqual({ error: importRefusalTexts.unavailable, again: true });
  for (const text of Object.values(importRefusalTexts)) expect(text).toMatch(/設定(沒有|還沒有)套用/);
  expect(previewTooOften).not.toContain('發文');
  expect(importRefusalTexts.expired).toContain('重新預覽');
  // Anything else reads as before.
  expect(previewRefusal(new Error(setupMessages[409]))).toEqual({ error: setupMessages[409], again: false });
  expect(previewRefusal(failure(403, 'FORBIDDEN'))).toEqual({ error: setupMessages[403], again: false });
  expect(previewRefusal(new Error('network'))).toEqual({ error: '設定沒有存，請稍後再試。', again: false });
});

test('a refusal that only asks to wait for Computer Use leaves the preview as it was; any other closes it', () => {
  const open = { closed: false, again: false };
  const waits = new ApiFailure(400, { 400: computerUseRunningText }, 'BAD_REQUEST');
  expect(afterPreviewRefusal(open, waits)).toEqual(open);
  expect(previewRefusal(waits).error).toBe(computerUseRunningText);
  // One already refused for good stays closed, and still offers a new preview.
  expect(afterPreviewRefusal({ closed: true, again: true }, waits)).toEqual({ closed: true, again: true });
  expect(afterPreviewRefusal(open, failure(409, 'PREVIEW_EXPIRED'))).toEqual({ closed: true, again: true });
  expect(afterPreviewRefusal(open, failure(400, 'BAD_REQUEST'))).toEqual({ closed: true, again: false });
  expect(afterPreviewRefusal(open, new Error('network'))).toEqual({ closed: true, again: false });
});

test('the client sends the folder and its setting to preview, and back only the version and the confirmed ids', async () => {
  const shown = kbImportPreview.parse({ preview_id: 'kip_' + '2'.repeat(32), preview_version: 'f'.repeat(64), expires_at: '2026-12-21T00:00:00Z',
    folders: [], needs_confirmation: 0 });
  const calls: [string, string | undefined, unknown][] = [];
  vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
    calls.push([path, init.method, typeof init.body === 'string' ? JSON.parse(init.body) : undefined]);
    return Promise.resolve(Response.json(path.endsWith('/apply') ? { items: [space({ awaiting_setup: false })] } : shown, { status: 201 }));
  });
  expect(await httpKbImportApi.preview('kbs_main', '產品 規劃', toTenant)).toEqual(shown);
  const confirmed = ['ksp_' + 'b'.repeat(24) + ':source_unreadable'];
  expect(await httpKbImportApi.apply('kbs_main', shown, confirmed)).toEqual([space({ awaiting_setup: false })]);
  expect(calls).toEqual([
    ['/api/kb/sources/kbs_main/import-previews', 'POST', { folders: [{ folder: '產品 規劃', setting: toTenant }] }],
    [`/api/kb/sources/kbs_main/import-previews/${shown.preview_id}/apply`, 'POST', { preview_version: shown.preview_version, confirmed }],
  ]);
});

test('too many previews get a sentence of their own, and a project keeps its own reasons', async () => {
  let answer = Response.json({ error: { code: 'RATE_LIMITED', message: 'x', retryable: true } }, { status: 429 });
  vi.stubGlobal('fetch', () => Promise.resolve(answer));
  const refused = (input: KbSpaceInput) => httpKbImportApi.preview('kbs_main', '業務', input).then(() => '', (problem: unknown) => previewRefusal(problem).error);
  expect(await refused(toTenant)).toBe(previewTooOften);
  answer = Response.json({ error: { code: 'CONFLICT', message: 'x', retryable: false } }, { status: 409 });
  expect(await refused({ kind: 'unit', unit_id: 'ou_web', classification: 'internal' })).toBe(projectSetupMessages[409]);
  answer = Response.json({ error: { code: 'FORBIDDEN', message: 'x', retryable: false } }, { status: 403 });
  expect(await refused(toTenant)).toBe(setupMessages[403]);
});
