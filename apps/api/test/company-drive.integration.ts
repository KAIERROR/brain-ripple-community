import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';

import { kbMaxFileBytes } from '@brain-ripple/contracts/kb';
import { strToU8, zipSync } from 'fflate';

import { companyDriveFrom, fixtureCompanyDrive } from '../src/company-drive.ts';
import type { CompanyDrive, CompanyDriveFile, FixtureCompanyFile } from '../src/company-drive.ts';
import { deploymentProblems } from '../src/deployment-guard.ts';
import { DriveAuthError, driveFolderType, DriveUnavailableError } from '../src/drive.ts';

const link = { tenantId: 'tnt_shared_folder', id: 'cdl_1', rootFolderId: 'root' };
const docx = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const excel = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const report = zipSync({
  'word/document.xml': strToU8('<w:document><w:body><w:p><w:r><w:t>假報告第一段</w:t></w:r></w:p></w:body></w:document>'),
});
const workbook = zipSync({
  'xl/workbook.xml': strToU8('<workbook><sheets><sheet name="名單" r:id="rId1"/></sheets></workbook>'),
  'xl/_rels/workbook.xml.rels': strToU8('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'),
  'xl/worksheets/sheet1.xml': strToU8('<worksheet><sheetData><row r="1"><c t="inlineStr"><is><t>姓名</t></is></c></row>'
    + '<row r="2"><c t="inlineStr"><is><t>王小明</t></is></c></row></sheetData></worksheet>'),
});
const long = 'a'.repeat(150 * 1024) + '結尾';
const tree: FixtureCompanyFile[] = [
  { id: 'root', name: '公司資料', mime: driveFolderType },
  { id: 'rules', name: '請假規定.md', mime: 'text/markdown', parent: 'root', content: '# 請假規定\n先填單。', modified: '2026-12-01T02:00:00.000Z' },
  { id: 'people', name: '人事', mime: driveFolderType, parent: 'root' },
  { id: 'report', name: '假報告.docx', mime: docx, parent: 'people', content: report },
  { id: 'year', name: '2026 年度', mime: driveFolderType, parent: 'people' },
  { id: 'notes', name: '會議紀錄', mime: 'application/vnd.google-apps.document', parent: 'year', content: '會議紀錄內文' },
  { id: 'names', name: '名單', mime: 'application/vnd.google-apps.spreadsheet', parent: 'year', content: workbook },
  { id: 'form', name: '問卷', mime: 'application/vnd.google-apps.form', parent: 'year' },
  { id: 'photo', name: '合照.png', mime: 'image/png', parent: 'year', content: new Uint8Array([137, 80, 78, 71]) },
  { id: 'long', name: '長檔.txt', parent: 'year', content: long },
  { id: 'empty', name: '空資料夾', mime: driveFolderType, parent: 'root' },
  { id: 'private', name: '看不到的檔.txt', parent: 'root', content: '看不到的內文', trouble: 'denied' },
  { id: 'privateFolder', name: '看不到的資料夾', mime: driveFolderType, parent: 'root', trouble: 'denied' },
  { id: 'deleted', name: '剛刪掉.txt', parent: 'root', content: '剛刪掉的內文', trouble: 'gone' },
  { id: 'dropped', name: '斷線.txt', parent: 'root', content: long, trouble: 'breaks' },
  { id: 'droppedFolder', name: '斷線的資料夾', mime: driveFolderType, parent: 'root', trouble: 'breaks' },
];
const drive = fixtureCompanyDrive(tree);
const unavailable = (reason: DriveUnavailableError['reason']) => (problem: unknown) =>
  problem instanceof DriveUnavailableError && problem.reason === reason;

async function listAll(from: CompanyDrive, folderId: string) {
  const files: CompanyDriveFile[] = [];
  let pages = 0;
  let page: string | null = null;
  do {
    const answer: Awaited<ReturnType<CompanyDrive['list']>> = await from.list(link, folderId, page);
    files.push(...answer.files);
    page = answer.next;
    pages += 1;
  } while (page !== null && pages < 50);
  return { files, pages };
}

void test('a folder lists its direct children with their details, subfolders included', async () => {
  const { files, next } = await drive.list(link, 'people', null);
  assert.equal(next, null);
  assert.deepEqual(files, [
    { id: 'report', name: '假報告.docx', mime: docx, size: report.byteLength, modified: null, parents: ['people'],
      md5: createHash('md5').update(report).digest('hex'), isFolder: false },
    { id: 'year', name: '2026 年度', mime: driveFolderType, size: null, modified: null, parents: ['people'], md5: null, isFolder: true },
  ]);
  assert.deepEqual((await drive.list(link, 'year', null)).files.map((file) => file.name), ['會議紀錄', '名單', '問卷', '合照.png', '長檔.txt']);
  assert.deepEqual(await drive.stat(link, 'rules'), {
    id: 'rules', name: '請假規定.md', mime: 'text/markdown', size: Buffer.byteLength('# 請假規定\n先填單。'), modified: '2026-12-01T02:00:00.000Z',
    parents: ['root'], md5: createHash('md5').update('# 請假規定\n先填單。').digest('hex'), isFolder: false,
  });
});

void test('a long folder comes in pages that together have every file once', async () => {
  const names = Array.from({ length: 7 }, (_, index) => `第 ${String(index + 1)} 份.txt`);
  const paged = fixtureCompanyDrive([{ id: 'root', name: '公司資料', mime: driveFolderType },
    ...names.map((name, index) => ({ id: 'f' + String(index), name, parent: 'root' }))], 3);
  const first = await paged.list(link, 'root', null);
  assert.equal(first.files.length, 3);
  assert.ok(first.next);
  const all = await listAll(paged, 'root');
  assert.deepEqual(all.files.map((file) => file.name), names);
  assert.equal(all.pages, 3);
  for (const page of ['not a page', '-1']) await assert.rejects(paged.list(link, 'root', page), unavailable('drive_error'));
  // Exactly full pages: no empty page at the end.
  assert.equal((await listAll(fixtureCompanyDrive([{ id: 'root', name: '公司資料', mime: driveFolderType },
    ...names.slice(0, 6).map((name, index) => ({ id: 'f' + String(index), name, parent: 'root' }))], 3), 'root')).pages, 2);
});

void test('an empty folder is an empty list; a folder that is missing or may not be read is refused', async () => {
  assert.deepEqual(await drive.list(link, 'empty', null), { files: [], next: null });
  for (const id of ['nowhere', 'privateFolder', 'rules']) await assert.rejects(drive.list(link, id, null), unavailable('not_found'), id);
});

void test('a file this connection may not read is in no list and answers like a missing one', async () => {
  const listed = (await listAll(drive, 'root')).files.map((file) => file.id);
  assert.deepEqual(listed, ['rules', 'people', 'empty', 'deleted', 'dropped', 'droppedFolder']);
  for (const id of ['private', 'nowhere']) {
    assert.equal(await drive.stat(link, id), null, id);
    assert.equal(await drive.text(link, id), null, id);
    await assert.rejects(drive.open(link, id), unavailable('not_found'), id);
  }
});

void test('a file deleted after it was listed answers like a missing one', async () => {
  assert.equal(await drive.stat(link, 'deleted'), null);
  assert.equal(await drive.text(link, 'deleted'), null);
  await assert.rejects(drive.open(link, 'deleted'), unavailable('not_found'));
});

void test('text comes from plain, Office and Google files; other types are not supported', async () => {
  assert.deepEqual(await drive.text(link, 'rules'), { text: '# 請假規定\n先填單。' });
  assert.deepEqual(await drive.text(link, 'report'), { text: '假報告第一段' });
  assert.deepEqual(await drive.text(link, 'notes'), { text: '會議紀錄內文' });
  const names = await drive.text(link, 'names');
  assert.ok(names && typeof names === 'object');
  assert.match(names.text, /姓名：王小明/);
  for (const id of ['photo', 'form', 'people']) assert.equal(await drive.text(link, id), 'unsupported', id);
});

void test('text stops at the size a knowledge file may have', async () => {
  const sized = fixtureCompanyDrive([{ id: 'fits', name: '剛好.txt', content: 'a'.repeat(kbMaxFileBytes) },
    { id: 'over', name: '超過.txt', content: 'a'.repeat(kbMaxFileBytes + 1) },
    // The byte order mark is not in the text, so only the size of the file itself is over.
    { id: 'marked', name: '有標記.txt', content: '\uFEFF' + 'a'.repeat(kbMaxFileBytes) },
    { id: 'damaged', name: '壞掉.docx', mime: docx, content: 'not a Word file' }]);
  const fits = await sized.text(link, 'fits');
  assert.ok(fits && typeof fits === 'object');
  assert.equal(fits.text.length, kbMaxFileBytes);
  assert.equal(await sized.text(link, 'over'), 'too_large');
  assert.equal(await sized.text(link, 'marked'), 'too_large');
  assert.equal(await sized.text(link, 'damaged'), 'unsupported');
});

void test('opening gives the same bytes; a Google document comes as its export', async () => {
  const opened = await drive.open(link, 'report');
  assert.deepEqual({ name: opened.name, mime: opened.mime, size: opened.size }, { name: '假報告.docx', mime: docx, size: report.byteLength });
  assert.ok((await buffer(opened.stream)).equals(report));
  const big = await drive.open(link, 'long');
  assert.equal((await buffer(big.stream)).toString('utf8'), long);
  const notes = await drive.open(link, 'notes');
  assert.deepEqual({ mime: notes.mime, size: notes.size }, { mime: 'text/plain', size: null });
  assert.equal((await buffer(notes.stream)).toString('utf8'), '會議紀錄內文');
  assert.equal((await drive.open(link, 'names')).mime, excel);
  for (const id of ['form', 'people']) await assert.rejects(drive.open(link, id), unavailable('not_found'), id);
});

void test('a connection that drops while a file is opened fails the stream', async () => {
  const { stream, size } = await drive.open(link, 'dropped');
  let came = 0;
  await assert.rejects(async () => {
    for await (const chunk of stream as AsyncIterable<Uint8Array>) came += chunk.byteLength;
  }, unavailable('drive_error'));
  assert.ok(size !== null && came < size, `${String(came)} of ${String(size)} bytes came`);
});

void test('a connection that drops while reading is an error, not a missing file or an empty folder', async () => {
  await assert.rejects(drive.text(link, 'dropped'), unavailable('drive_error'));
  await assert.rejects(drive.list(link, 'droppedFolder', null), unavailable('drive_error'));
});

void test('after the grant ends every call is refused, for that connection only', async () => {
  const own = fixtureCompanyDrive(tree);
  const signal = AbortSignal.timeout(5_000);
  assert.equal(await own.revoke(link, signal), true);
  assert.equal(await own.revoke(link, signal), true, 'ended before: still true');
  for (const call of [() => own.list(link, 'root', null), () => own.stat(link, 'rules'), () => own.text(link, 'rules'),
    () => own.open(link, 'rules')]) {
    await assert.rejects(call, DriveAuthError);
  }
  for (const other of [{ ...link, id: 'cdl_2' }, { ...link, tenantId: 'tnt_other' }]) {
    assert.equal((await own.stat(other, 'rules'))?.name, '請假規定.md');
  }
});

const server = { NODE_ENV: 'production', BETTER_AUTH_URL: 'https://brain-ripple.example.test', COMPANY_DRIVE: 'fixture' };

void test('a server set to the in-memory folder refuses to start', () => {
  const refusals = (env: NodeJS.ProcessEnv) => deploymentProblems(env).filter((problem) => problem.startsWith('COMPANY_DRIVE'));
  for (const word of ['fixture', ' Fixture ']) {
    for (const env of [server, { BETTER_AUTH_URL: server.BETTER_AUTH_URL }, { NODE_ENV: 'production', CI: 'true' }]) {
      assert.equal(refusals({ ...env, COMPANY_DRIVE: word }).length, 1, JSON.stringify([env, word]));
    }
  }
  for (const word of [undefined, '', 'none']) assert.deepEqual(refusals({ ...server, COMPANY_DRIVE: word }), []);
  // Locally and in CI it runs.
  for (const env of [{}, { CI: 'true' }]) assert.deepEqual(deploymentProblems({ ...env, COMPANY_DRIVE: 'fixture' }), []);
});

void test('the in-memory folder is built only locally and in CI, and only when it is asked for', async () => {
  assert.throws(() => companyDriveFrom(server, tree), /runs only locally or in CI/);
  for (const word of [undefined, '', 'none']) assert.equal(companyDriveFrom({ COMPANY_DRIVE: word }, tree), null);
  const local = companyDriveFrom({ COMPANY_DRIVE: 'fixture' }, tree);
  assert.equal((await local?.stat(link, 'rules'))?.name, '請假規定.md');
});

void test('a COMPANY_DRIVE that is not a known word stops the server, locally too', () => {
  for (const env of [{ COMPANY_DRIVE: 'google' }, { ...server, COMPANY_DRIVE: 'on' }]) {
    assert.throws(() => deploymentProblems(env), /COMPANY_DRIVE must be none or fixture/);
    assert.throws(() => companyDriveFrom(env, tree), /COMPANY_DRIVE must be none or fixture/);
  }
});
