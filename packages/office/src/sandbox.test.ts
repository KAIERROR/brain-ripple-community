import { execFileSync } from 'node:child_process';
import { crc32, deflateRawSync, deflateSync } from 'node:zlib';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { readOfficeText } from './sandbox.ts';

/** A one-entry ZIP whose entry inflates to `mb` MiB of zeros, built with native zlib so the test stays fast. */
const zipBomb = (name: string, mb: number) => {
  const plain = Buffer.alloc(mb * 1024 * 1024);
  const packed = deflateRawSync(plain, { level: 9 });
  const file = Buffer.from(name);
  const sums = { crc: crc32(plain), packed: packed.length, plain: plain.length };
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
  local.writeUInt32LE(sums.crc, 14); local.writeUInt32LE(sums.packed, 18); local.writeUInt32LE(sums.plain, 22);
  local.writeUInt16LE(file.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
  central.writeUInt32LE(sums.crc, 16); central.writeUInt32LE(sums.packed, 20); central.writeUInt32LE(sums.plain, 24);
  central.writeUInt16LE(file.length, 28);
  const centralAt = local.length + file.length + packed.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + file.length, 12); end.writeUInt32LE(centralAt, 16);
  return new Uint8Array(Buffer.concat([local, file, packed, central, file, end]));
};

/** A fake PDF whose one page content stream inflates to `mb` MiB of spaces (review 65b8470a's PDF bomb). */
const pdfBomb = (mb: number) => {
  const body = deflateSync(Buffer.alloc(mb * 1024 * 1024, 0x20), { level: 9 });
  const parts: Buffer[] = [];
  const offsets: number[] = [];
  const length = () => parts.reduce((sum, part) => sum + part.length, 0);
  const push = (part: string | Buffer) => { parts.push(typeof part === 'string' ? Buffer.from(part, 'latin1') : part); };
  push('%PDF-1.4\n');
  offsets.push(length()); push('1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n');
  offsets.push(length()); push('2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n');
  offsets.push(length()); push('3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R>>endobj\n');
  offsets.push(length()); push(`4 0 obj<</Length ${String(body.length)}/Filter/FlateDecode>>stream\n`); push(body); push('\nendstream endobj\n');
  const xref = length();
  push(`xref\n0 5\n0000000000 65535 f \n${offsets.map((at) => String(at).padStart(10, '0') + ' 00000 n \n').join('')}`
    + `trailer<</Size 5/Root 1 0 R>>\nstartxref\n${String(xref)}\n%%EOF\n`);
  return new Uint8Array(Buffer.concat(parts));
};

const book = (sheetXml: string) => zipSync({
  'xl/workbook.xml': strToU8('<workbook><sheets><sheet name="名單" sheetId="1" r:id="rId1"/></sheets></workbook>'),
  'xl/_rels/workbook.xml.rels': strToU8('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'),
  'xl/worksheets/sheet1.xml': strToU8(sheetXml),
});

const rows = (count: number, value: (index: number) => string) => '<worksheet><sheetData>'
  + Array.from({ length: count }, (_, index) => `<row r="${String(index + 1)}"><c r="A${String(index + 1)}" t="inlineStr"><is><t>${value(index)}</t></is></c></row>`).join('')
  + '</sheetData></worksheet>';

// Every case starts one or more real child processes; on a loaded runner that alone can take seconds, so the
// default 5 s per case turned into false reds (pre-pr 694592ce). The limits under test are asserted inside each case.
describe('readOfficeText (isolated parsing with time, memory and concurrency limits)', { timeout: 30_000 }, () => {
  it('reads a workbook in a child process and answers only the text', async () => {
    const answer = await readOfficeText('xlsx', book(rows(3, (index) => ['姓名', '王小明', '陳小華'][index] ?? '')), 10_000);
    expect(answer).toEqual({ text: '## 工作表：名單\n第 2 列：姓名：王小明\n第 3 列：姓名：陳小華', cut: false });
  });

  it('answers timeout and releases the slot after the child stops', async () => {
    const started = Date.now();
    const answer = await readOfficeText('xlsx', book(rows(2, () => '正常內容')), 10_000,
      { timeoutMs: 1, memoryMb: 192 });
    expect(answer).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('answers too_large when a child already exceeds a deliberately low resident-memory budget', async () => {
    const answer = await readOfficeText('xlsx', book(rows(2, () => '正常內容')), 10_000,
      { timeoutMs: 8_000, memoryMb: 4 });
    expect(answer).toBe('too_large');
    // This process still works and can parse the next file.
    expect(await readOfficeText('xlsx', book(rows(2, () => '欄')), 10_000)).toMatchObject({ cut: false });
  });

  it('shares two slots across calls and frees both on timeout', async () => {
    const workbook = book(rows(2, () => '正常內容'));
    const deadline = { timeoutMs: 1, memoryMb: 192 };
    const first = readOfficeText('xlsx', workbook, 10_000, deadline);
    const second = readOfficeText('xlsx', workbook, 10_000, deadline);
    expect(await readOfficeText('docx', workbook, 10_000, { timeoutMs: 8_000, memoryMb: 192, queueMs: 0 })).toBe('busy');
    expect(await Promise.all([first, second])).toEqual(['timeout', 'timeout']);
    expect(await readOfficeText('xlsx', workbook, 10_000)).toMatchObject({ cut: false });
  });

  it('lets a third parse wait for a slot instead of failing, and answers busy when none frees in time', async () => {
    const workbook = book(rows(2, () => '正常內容'));
    // Two parses hold both slots until their children exit (starting a child alone takes longer than 20 ms).
    const first = readOfficeText('xlsx', workbook, 10_000);
    const second = readOfficeText('xlsx', workbook, 10_000);
    const tooShort = readOfficeText('xlsx', workbook, 10_000, { timeoutMs: 8_000, memoryMb: 192, queueMs: 20 });
    const waits = readOfficeText('xlsx', workbook, 10_000, { timeoutMs: 8_000, memoryMb: 192, queueMs: 5_000 });
    expect(await tooShort).toBe('busy');
    expect(await waits).toMatchObject({ cut: false });
    expect(await Promise.all([first, second])).toMatchObject([{ cut: false }, { cut: false }]);
  });

  it('stops a PDF whose streams inflate past the memory budget, in its own process', { timeout: 30_000 }, async () => {
    const bomb = pdfBomb(320);
    expect(bomb.length).toBeLessThan(1024 * 1024); // under the knowledge-file size (kbMaxFileBytes, 1 MiB)
    const before = process.memoryUsage().rss;
    const started = Date.now();
    expect(await readOfficeText('pdf', bomb, 1024 * 1024, { timeoutMs: 20_000, memoryMb: 128 })).toBe('too_large');
    // Stopped by the memory budget, well before the time limit; this process did not take the inflated bytes.
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(process.memoryUsage().rss - before).toBeLessThan(64 * 1024 * 1024);
  });

  it('reads a normal file while this process itself holds more than the budget (Linux: a child inherits its peak)', async () => {
    const held = Buffer.alloc(300 * 1024 * 1024, 1);
    expect(await readOfficeText('xlsx', book(rows(3, () => '假資料')), 1024 * 1024)).toMatchObject({ cut: false });
    expect(held.length).toBe(300 * 1024 * 1024);
  });

  it('stops an Office zip bomb by its archive caps', async () => {
    const bomb = zipBomb('word/document.xml', 160);
    expect(bomb.length).toBeLessThan(1024 * 1024);
    expect(await readOfficeText('docx', bomb, 1024 * 1024, { timeoutMs: 20_000, memoryMb: 128 })).toBe('too_large');
  });

  it('readZip stops inside the entry: peak memory grows by about the entry cap, not by the whole entry', () => {
    // QA 65b8470a ①: fflate inflated a whole entry before the cap was checked. Run readZip in a fresh process and
    // read its peak resident memory, so nothing else in this test process blurs the number.
    const zipModule = new URL('./zip.ts', import.meta.url).href;
    const script = `import { readFileSync } from 'node:fs';
      import { readZip } from ${JSON.stringify(zipModule)};
      const data = new Uint8Array(readFileSync(0));
      const before = process.resourceUsage().maxRSS;
      const answer = readZip(data, () => true, { entries: 10, entryBytes: 1024 * 1024, totalBytes: 64 * 1024 * 1024 });
      console.log(JSON.stringify({ answer: typeof answer === 'string' ? answer : 'read', grewKiB: process.resourceUsage().maxRSS - before }));`;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { input: zipBomb('a.xml', 160), env: {}, encoding: 'utf8' });
    const { answer, grewKiB } = JSON.parse(out) as { answer: string; grewKiB: number };
    expect(answer).toBe('too_large');
    expect(grewKiB).toBeLessThan(48 * 1024);
  });

  it('answers invalid for a file that is not an Office archive, and too_large past the text cap', async () => {
    expect(await readOfficeText('xlsx', strToU8('not a zip'), 10_000)).toBe('invalid');
    expect(await readOfficeText('xlsx', book(rows(100, () => '很長的假資料內容')), 200)).toBe('too_large');
  });
});
