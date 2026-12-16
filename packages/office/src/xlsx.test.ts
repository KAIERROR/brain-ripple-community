import { sheetsToText } from '@brain-ripple/contracts/sheet-text';
import { strToU8, zipSync, type Zippable } from 'fflate';
import { describe, expect, it } from 'vitest';
import { readZip } from './zip.ts';
import { xlsxToSheets } from './xlsx.ts';
import { attr, decode, elements, runText } from './xml.ts';

// A small workbook the way Google Sheets exports it: default namespace, shared strings, a date style, two tabs.
const workbook = (sheets: string[], extra: Zippable = {}, workbookPr = '') => {
  const files: Zippable = {
    '[Content_Types].xml': strToU8('<Types/>'),
    'xl/workbook.xml': strToU8(`<?xml version="1.0"?><workbook xmlns:r="r">${workbookPr}<sheets>${
      sheets.map((_, index) => `<sheet name="${index === 0 ? '業績 &amp; 目標' : `分頁${String(index + 1)}`}" sheetId="${String(index + 1)}" r:id="rId${String(index + 1)}"/>`).join('')
    }</sheets></workbook>`),
    'xl/_rels/workbook.xml.rels': strToU8(`<Relationships>${
      sheets.map((_, index) => `<Relationship Id="rId${String(index + 1)}" Target="worksheets/sheet${String(index + 1)}.xml" Type="ws"/>`).join('')
    }</Relationships>`),
    'xl/sharedStrings.xml': strToU8('<sst><si><t>部門</t></si><si><t>金額</t></si><si><r><t>北</t></r><r><t xml:space="preserve">區 </t></r></si>'
      + '<si><t>日期</t></si><si><t>東京</t><rPh sb="0" eb="2"><t>とうきょう</t></rPh></si></sst>'),
    'xl/styles.xml': strToU8('<styleSheet><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy/m/d"/></numFmts>'
      + '<cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="4"/></cellXfs></styleSheet>'),
    'xl/media/image1.png': new Uint8Array(1000),
    ...extra,
  };
  sheets.forEach((xml, index) => { files[`xl/worksheets/sheet${String(index + 1)}.xml`] = strToU8(xml); });
  return zipSync(files);
};

const sheet = (rows: string) => `<worksheet><sheetData>${rows}</sheetData></worksheet>`;

describe('xlsxToSheets', () => {
  it('reads every tab in workbook order, with shared strings, numbers, dates, booleans and inline text', () => {
    const data = workbook([
      sheet('<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>3</v></c></row>'
        + '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" s="2"><v>1200.5</v></c><c r="C2" s="1"><v>46367</v></c></row>'
        + '<row r="4"><c r="A4" t="s"><v>4</v></c><c r="C4" t="b"><v>1</v></c><c r="D4" t="inlineStr"><is><t>備註 &lt;急&gt;</t></is></c></row>'),
      sheet('<row r="1"><c r="B1" t="str"><v>公式結果</v></c></row>'),
    ]);
    const sheets = xlsxToSheets(data);
    expect(sheets).toEqual([
      { title: '業績 & 目標', rows: [['部門', '金額', '日期'], ['北區 ', '1200.5', '2026-12-11'], [], ['東京', '', 'TRUE', '備註 <急>']] },
      { title: '分頁2', rows: [['', '公式結果']] },
    ]);
    if (typeof sheets === 'string') throw new Error(sheets);
    expect(sheetsToText(sheets, 100_000)).toEqual({
      text: '## 工作表：業績 & 目標\n第 2 列：部門：北區｜金額：1200.5｜日期：2026-12-11\n第 4 列：部門：東京｜日期：TRUE｜D：備註 <急>\n'
        + '## 工作表：分頁2\n欄位：A｜公式結果',
      cut: false,
    });
  });

  it('reads cells with a namespace prefix and without cell references', () => {
    const data = workbook([
      '<x:worksheet><x:sheetData><x:row><x:c t="inlineStr"><x:is><x:t>甲</x:t></x:is></x:c><x:c><x:v>2</x:v></x:c></x:row></x:sheetData></x:worksheet>',
    ]);
    expect(xlsxToSheets(data)).toEqual([{ title: '業績 & 目標', rows: [['甲', '2']] }]);
  });

  it('uses the 1904 date system when the workbook says so, and shows times', () => {
    const data = workbook([sheet('<row r="1"><c r="A1" s="1"><v>44905.375</v></c></row>')], {}, '<workbookPr date1904="1"/>');
    expect(xlsxToSheets(data)).toEqual([{ title: '業績 & 目標', rows: [['2026-12-11 09:00']] }]);
  });

  it('keeps at most one sheet, row and column past the caps, empty, so the text says it was cut', () => {
    const caps = { sheets: 1, rows: 2, columns: 2, cell: 100, title: 50 };
    const data = workbook([
      sheet('<row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c><c r="C1"><v>3</v></c></row>'
        + '<row r="2"><c r="A2"><v>4</v></c></row><row r="900000"><c r="A900000"><v>5</v></c></row>'),
      sheet('<row r="1"><c r="A1"><v>9</v></c></row>'),
    ]);
    const sheets = xlsxToSheets(data, caps);
    expect(sheets).toEqual([
      { title: '業績 & 目標', rows: [['1', '2', ''], ['4'], []] },
      { title: '', rows: [] },
    ]);
    if (typeof sheets === 'string') throw new Error(sheets);
    expect(sheetsToText(sheets, 10_000, caps)).toMatchObject({ cut: true });
  });

  it('says invalid for a file that is no workbook', () => {
    expect(xlsxToSheets(strToU8('%PDF-1.7'))).toBe('invalid');
    expect(xlsxToSheets(zipSync({ 'word/document.xml': strToU8('<w:document/>') }))).toBe('invalid');
  });
});

describe('readZip', () => {
  it('accepts an entry at the byte budget and rejects one byte over it even with total space left', () => {
    const xml = strToU8('<a>一般內容</a>');
    const data = zipSync({ 'a.xml': xml });
    const caps = { entries: 2, entryBytes: xml.length, totalBytes: 1024 };
    expect(readZip(data, () => true, caps)).toEqual(new Map([['a.xml', xml]]));
    expect(readZip(data, () => true, { ...caps, entryBytes: xml.length - 1 })).toBe('too_large');
  });

  it('counts the bytes that come out, not the size the archive claims', () => {
    const data = zipSync({ 'a.xml': new Uint8Array(4 * 1024 * 1024) });
    // Rewrite the uncompressed size in the local header (offset 22) and the central directory to 10 bytes.
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    view.setUint32(22, 10, true);
    const central = data.findLastIndex((_, index) => index <= data.length - 4 && view.getUint32(index, true) === 0x02014b50);
    expect(central).toBeGreaterThan(0);
    view.setUint32(central + 24, 10, true);
    expect(readZip(data, () => true, { entries: 10, entryBytes: 1024 * 1024, totalBytes: 2 * 1024 * 1024 })).toBe('too_large');
  });

  it('joins the chunks of a regular ZIP entry in order', () => {
    const xml = strToU8('<a>' + '正常的文字'.repeat(600) + '</a>');
    const data = zipSync({ 'a.xml': xml }, { level: 0 });
    expect(readZip(data, () => true)).toEqual(new Map([['a.xml', xml]]));
  });

  it('caps the total over several entries and the number of entries', () => {
    const many: Zippable = {};
    for (let index = 0; index < 5; index += 1) many[`part${String(index)}.xml`] = new Uint8Array(400 * 1024);
    const data = zipSync(many);
    expect(readZip(data, () => true, { entries: 10, entryBytes: 1024 * 1024, totalBytes: 1024 * 1024 })).toBe('too_large');
    expect(readZip(data, () => false, { entries: 4, entryBytes: 1024 * 1024, totalBytes: 1024 * 1024 })).toBe('too_large');
  });

  it('never inflates entries that are not wanted', () => {
    const data = zipSync({ 'a.xml': strToU8('<a/>'), 'big.bin': new Uint8Array(10 * 1024 * 1024) });
    const read = readZip(data, (name) => name === 'a.xml', { entries: 10, entryBytes: 1024, totalBytes: 1024 });
    expect(read).toBeInstanceOf(Map);
    expect(read instanceof Map ? [...read.keys()] : read).toEqual(['a.xml']);
  });

  it('says invalid for a cut archive', () => {
    const data = zipSync({ 'a.xml': strToU8('<a>' + 'x'.repeat(5000) + '</a>') }, { level: 0 });
    expect(readZip(data.slice(0, 200), () => true)).toBe('invalid');
  });
});

describe('xml helpers', () => {
  it('decodes entities, character references and Office escapes, and expands no declared entity', () => {
    expect(decode('a &amp; b &lt;c&gt; &#x4E2D;&#25991; _x000D_ _x005F_x &bomb;')).toBe('a & b <c> 中文 \r _x &bomb;');
  });

  it('reads attributes with or without a prefix and either quote', () => {
    expect(attr(` name='甲 &amp; 乙' sheetId="2" r:id="rId9"`, 'id')).toBe('rId9');
    expect(attr(` name='甲 &amp; 乙' sheetId="2"`, 'name')).toBe('甲 & 乙');
    expect(attr(` sheetId="2"`, 'id')).toBeUndefined();
  });

  it('leaves phonetic guides out of a string item', () => {
    expect(runText('<t>東京</t><rPh sb="0" eb="2"><t>とうきょう</t></rPh><r><t>都</t></r>')).toBe('東京都');
  });

  it('scans a long run of start tags in linear time', () => {
    const xml = '<cx '.repeat(200_000) + '<c';
    const started = performance.now();
    expect([...elements(xml, 'c')]).toEqual([]);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
