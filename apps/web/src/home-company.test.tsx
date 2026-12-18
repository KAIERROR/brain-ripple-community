import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { KbSource } from '@brain-ripple/contracts/kb';
import { invitationRecord } from '@brain-ripple/contracts/members';
import type { Invitation } from '@brain-ripple/contracts/members';

import { claimableCount } from './home-columns.ts';
import { CompanyFolderCard, CompanyInvitations, companyCards, companyReads, folderMark } from './home-company.tsx';
import type { CompanyCards } from './home-company.tsx';

// FAKE: made-up sources, folders and invitations; nothing here is a real company's.
const source = (id: string, folders: string[] | undefined) => ({ id, awaiting_setup_folders: folders }) as unknown as KbSource;
const invitation = (id: string, inviter: string, status: Invitation['status'] = 'pending') => invitationRecord.parse({
  id, tenant_id: 'tnt_belltech', email: id + '@example.test', tier: 'outer', channel_ids: [], status, inviter_id: inviter,
  expires_at: '2026-12-24T12:00:00Z', created_at: '2026-12-17T00:00:00Z',
});
const cards = (extra: Partial<CompanyCards> = {}): CompanyCards => ({
  folders: undefined, foldersFailed: false, invitations: undefined, invitationsFailed: false, later: false,
  putOff: vi.fn(), retry: vi.fn(), needsMe: 0, ...extra,
});
const folders = (...names: string[]) => names.map(name => ({ key: 'kbs_1/' + name, name }));
const text = (html: string) => html.replaceAll('<!-- -->', '');

afterEach(() => { vi.unstubAllGlobals(); });

describe('what is asked for', () => {
  const apis = () => ({
    kb: { sources: vi.fn(() => Promise.resolve([source('kbs_1', ['薪資表', '']), source('kbs_2', undefined)] as KbSource[] | null)) },
    members: { invitations: vi.fn(() => Promise.resolve([
      invitation('inv_mine', 'usr_alice'), invitation('inv_other', 'usr_bob'), invitation('inv_used', 'usr_alice', 'accepted'),
    ])) },
  });

  test('the waiting folders of every source, one key each; the top folder is named 共用', async () => {
    const { kb, members } = apis();
    expect(await companyReads({ kb, members, me: 'usr_alice', core: true, canInvite: true }).folders())
      .toEqual([{ key: 'kbs_1/薪資表', name: '薪資表' }, { key: 'kbs_1/', name: '共用' }]);
    kb.sources.mockResolvedValueOnce(null);
    expect(await companyReads({ kb, members, me: 'usr_alice', core: true, canInvite: true }).folders()).toBeNull();
  });

  test('only someone who manages knowledge asks for the folders, and only someone who may invite for invitations', async () => {
    const { kb, members } = apis();
    const reads = companyReads({ kb, members, me: 'usr_carol', core: false, canInvite: false });
    expect(await reads.folders()).toBeNull();
    expect(await reads.invitations()).toEqual([]);
    expect(kb.sources).not.toHaveBeenCalled();
    expect(members.invitations).not.toHaveBeenCalled();
  });

  test('of the invitations, only the ones I sent that still wait; an admin sees the others elsewhere, not here', async () => {
    const { kb, members } = apis();
    const mine = await companyReads({ kb, members, me: 'usr_alice', core: true, canInvite: true }).invitations();
    expect(mine.map(item => item.id)).toEqual(['inv_mine']);
  });
});

describe('the cards from what was read', () => {
  const read = <T,>(data: T, error?: unknown) => ({ data, error });
  const none = read([] as Invitation[]);

  test('waiting folders are one card: one for the home number, gone once put off for exactly these folders', () => {
    const waiting = read(folders('薪資表', '產品規格'));
    const shown = companyCards({ core: true, canInvite: true, folders: waiting, invitations: none, later: undefined });
    expect(shown.needsMe).toBe(1);
    expect(shown.later).toBe(false);
    const later = companyCards({ core: true, canInvite: true, folders: waiting, invitations: none, later: shown.mark });
    expect(later.needsMe).toBe(0);
    expect(later.later).toBe(true);
    // A new folder is not what was put off.
    const more = companyCards({ core: true, canInvite: true, folders: read(folders('薪資表', '產品規格', '新專案')), invitations: none, later: shown.mark });
    expect(more.needsMe).toBe(1);
    expect(companyCards({ core: true, canInvite: true, folders: read([]), invitations: none, later: undefined }).needsMe).toBe(0);
  });

  test('a failed read is said as failed, never as nothing waiting, and only to whoever asked', () => {
    const failed = companyCards({ core: true, canInvite: true, folders: read(folders('薪資表'), new Error('500')),
      invitations: read([invitation('inv_1', 'usr_alice')], new Error('500')), later: undefined });
    expect(failed).toMatchObject({ foldersFailed: true, invitationsFailed: true, folders: undefined, invitations: undefined, needsMe: 0 });
    const notAsked = companyCards({ core: false, canInvite: false, folders: read(null, new Error('x')), invitations: read([], new Error('x')), later: undefined });
    expect(notAsked).toMatchObject({ foldersFailed: false, invitationsFailed: false });
  });

  test('the mark keeps no folder names and does not depend on their order', () => {
    const mark = folderMark(['kbs_1/薪資表', 'kbs_1/產品規格']);
    expect(mark).toBe(folderMark(['kbs_1/產品規格', 'kbs_1/薪資表']));
    expect(mark).not.toMatch(/薪資表|產品規格|kbs_1/);
    expect(mark).not.toBe(folderMark(['kbs_1/薪資表']));
    expect(mark).not.toBe(folderMark(['kbs_1/薪資表', 'kbs_1/產品規']));
  });
});

describe('the cards', () => {
  test('one card for all new folders: the first three named, how many, why it matters, and where to set them up', () => {
    const onNavigate = vi.fn();
    const html = text(renderToStaticMarkup(<CompanyFolderCard company={cards({ folders: folders('薪資表', '產品規格', '行銷素材', '法務合約') })}
      onNavigate={onNavigate} />));
    expect(html).toContain('aria-label="公司：新資料夾"');
    expect(html).toContain('<span class="badge">公司</span> 資料');
    expect(html).toContain('<h3>4 個新資料夾，誰可以看？</h3>');
    expect(html).toContain('「薪資表」、「產品規格」、「行銷素材」 等 4 個。設定好之前，連管理員也讀不到。');
    expect(html).not.toContain('法務合約');
    expect([...html.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map(match => match[1])).toEqual(['去設定', '晚點']);
    const two = text(renderToStaticMarkup(<CompanyFolderCard company={cards({ folders: folders('薪資表', '產品規格') })} onNavigate={onNavigate} />));
    expect(two).toContain('「薪資表」、「產品規格」。');
    expect(two).not.toContain(' 等 ');
  });

  test('no card with no folders or once put off; a failed read says so with a way to try again', () => {
    const render = (company: CompanyCards) => renderToStaticMarkup(<CompanyFolderCard company={company} onNavigate={vi.fn()} />);
    expect(render(cards({ folders: [] }))).toBe('');
    expect(render(cards())).toBe('');
    expect(render(cards({ folders: folders('薪資表'), later: true }))).toBe('');
    const failed = render(cards({ foldersFailed: true }));
    expect(failed).toContain('role="alert"');
    expect(failed).toContain('讀不到等設定的資料夾。');
    expect(failed).toContain('再試一次');
  });

  test('each invitation I sent waits with its link; the company tag only for an admin', () => {
    vi.stubGlobal('window', { location: { origin: 'http://localhost' } });
    const company = cards({ invitations: [invitation('inv_1', 'usr_bob')] });
    const admin = text(renderToStaticMarkup(<CompanyInvitations company={company} core />));
    expect(admin).toContain('aria-label="還沒加入：inv_1@example.test"');
    expect(admin).toContain('<span class="badge">公司</span> 人員');
    expect(admin).toContain('<h3><bdi>inv_1@example.test</bdi> 還沒加入</h3>');
    expect(admin).toMatch(/你發的邀請・連結到 2026\/12\/24 有效/);
    expect(admin).toContain('複製連結');
    const manager = text(renderToStaticMarkup(<CompanyInvitations company={company} core={false} />));
    expect(manager).not.toContain('公司');
    expect(manager).toContain('還沒加入');
    expect(renderToStaticMarkup(<CompanyInvitations company={cards({ invitations: [] })} core />)).toBe('');
    const failed = renderToStaticMarkup(<CompanyInvitations company={cards({ invitationsFailed: true })} core />);
    expect(failed).toContain('讀不到你發出的邀請。');
  });
});

test('only core and inner members are pointed at work to claim', () => {
  const work = [{ status: 'open' as const }, { status: 'open' as const }, { status: 'in_progress' as const }];
  expect(claimableCount('core', work)).toBe(2);
  expect(claimableCount('inner', work)).toBe(2);
  expect(claimableCount('outer', work)).toBe(0);
  expect(claimableCount('guest', work)).toBe(0);
  expect(claimableCount(undefined, work)).toBe(0);
  expect(claimableCount('core', undefined)).toBe(0);
});
