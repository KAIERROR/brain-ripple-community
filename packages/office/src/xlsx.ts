import { sheetTextCaps, type SheetGrid, type SheetTextCaps } from '@brain-ripple/contracts/sheet-text';
import { readZip, zipCaps, type ZipCaps } from './zip.ts';
import { attr, decode, element, elements, runText } from './xml.ts';

export type XlsxRead = SheetGrid[] | 'too_large' | 'invalid';

const wanted = (name: string) =>
  name === 'xl/workbook.xml' || name === 'xl/_rels/workbook.xml.rels' || name === 'xl/sharedStrings.xml'
  || name === 'xl/styles.xml' || (name.startsWith('xl/worksheets/') && name.endsWith('.xml') && !name.slice(14).includes('/'));

const utf8 = new TextDecoder('utf-8', { fatal: false });

/**
 * Sheets in workbook order, each row at its row number (row 3 is index 2, gaps are empty rows). Grids never hold more
 * than one sheet, row or column past `caps`: that extra one is kept empty so sheetsToText still says the file was cut.
 */
export function xlsxToSheets(data: Uint8Array, caps: SheetTextCaps = sheetTextCaps, zip: ZipCaps = zipCaps): XlsxRead {
  const files = readZip(data, wanted, zip);
  if (typeof files === 'string') return files;
  const text = (name: string) => { const bytes = files.get(name); return bytes ? utf8.decode(bytes) : undefined; };
  const workbook = text('xl/workbook.xml');
  if (workbook === undefined) return 'invalid';
  const targets = new Map<string, string>();
  for (const relation of elements(text('xl/_rels/workbook.xml.rels') ?? '', 'Relationship')) {
    const id = attr(relation.attrs, 'Id');
    const target = attr(relation.attrs, 'Target');
    if (id && target) targets.set(id, target.startsWith('/') ? target.slice(1) : 'xl/' + target);
  }
  const shared = [...elements(text('xl/sharedStrings.xml') ?? '', 'si')].map((item) => runText(item.inner));
  const dates = dateStyles(text('xl/styles.xml') ?? '');
  const properties = element(workbook, 'workbookPr');
  const base1904 = properties ? ['1', 'true'].includes(attr(properties.attrs, 'date1904') ?? '') : false;
  const sheets: SheetGrid[] = [];
  for (const sheet of elements(workbook, 'sheet')) {
    if (sheets.length >= caps.sheets) { sheets.push({ title: '', rows: [] }); break; }
    const target = targets.get(attr(sheet.attrs, 'id') ?? '');
    const xml = target === undefined ? undefined : text(target);
    sheets.push({ title: attr(sheet.attrs, 'name') ?? '', rows: xml === undefined ? [] : grid(xml, shared, dates, base1904, caps) });
  }
  return sheets;
}

function grid(xml: string, shared: readonly string[], dates: ReadonlySet<number>, base1904: boolean, caps: SheetTextCaps) {
  const rows: (string[] | undefined)[] = [];
  let nextRow = 0;
  for (const row of elements(xml, 'row')) {
    const number = Number(attr(row.attrs, 'r'));
    const index = Number.isInteger(number) && number >= 1 ? number - 1 : nextRow;
    nextRow = index + 1;
    if (index >= caps.rows) { rows[caps.rows] = []; break; }
    const values: (string | undefined)[] = [];
    let nextColumn = 0;
    for (const cell of elements(row.inner, 'c')) {
      const column = columnIndex(attr(cell.attrs, 'r')) ?? nextColumn;
      nextColumn = column + 1;
      if (column >= caps.columns) { values[caps.columns] = ''; break; }
      values[column] = value(cell.attrs, cell.inner, shared, dates, base1904);
    }
    rows[index] = Array.from(values, (value) => value ?? '');
  }
  return Array.from(rows, (row) => row ?? []);
}

/** 「BC12」 → 54; undefined when there is no column part. */
function columnIndex(reference: string | undefined): number | undefined {
  if (!reference) return undefined;
  let index = 0;
  let letters = 0;
  for (const char of reference.toUpperCase()) {
    const code = char.charCodeAt(0);
    if (code < 65 || code > 90) break;
    letters += 1;
    if (letters > 3) return undefined;
    index = index * 26 + (code - 64);
  }
  return letters === 0 ? undefined : index - 1;
}

function value(attrs: string, inner: string, shared: readonly string[], dates: ReadonlySet<number>, base1904: boolean): string {
  const type = attr(attrs, 't') ?? 'n';
  if (type === 'inlineStr') { const item = element(inner, 'is'); return item ? runText(item.inner) : ''; }
  const stored = element(inner, 'v');
  const raw = stored ? decode(stored.inner) : '';
  if (type === 's') return shared[Number(raw)] ?? '';
  if (type === 'b') return raw === '1' ? 'TRUE' : raw === '0' ? 'FALSE' : raw;
  if (type !== 'n' || raw === '') return raw;
  const style = Number(attr(attrs, 's') ?? '0');
  return dates.has(style) ? dateText(Number(raw), base1904) ?? raw : raw;
}

// Built-in number formats that show a date or time (ECMA-376 part 1, 18.8.30).
const builtInDates = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);

/** Cell style indexes (cellXfs order) whose number format shows a date or time. */
function dateStyles(styles: string): Set<number> {
  const custom = new Map<number, string>();
  for (const format of elements(styles, 'numFmt')) {
    custom.set(Number(attr(format.attrs, 'numFmtId')), attr(format.attrs, 'formatCode') ?? '');
  }
  const out = new Set<number>();
  const list = element(styles, 'cellXfs');
  if (!list) return out;
  let index = 0;
  for (const style of elements(list.inner, 'xf')) {
    const id = Number(attr(style.attrs, 'numFmtId') ?? '0');
    const code = custom.get(id);
    if (code === undefined ? builtInDates.has(id) : isDateFormat(code)) out.add(index);
    index += 1;
  }
  return out;
}

/** A format code with y, m, d, h or s outside quotes, brackets and escapes, as Excel decides (「[Red]0.00」 is not). */
function isDateFormat(code: string): boolean {
  const bare = code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, '');
  return /[ymdhs]/i.test(bare) && !/^[#0.,%\s;-]*$/.test(bare);
}

const DAY_MS = 86_400_000;

function dateText(serial: number, base1904: boolean): string | undefined {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2_958_465) return undefined;
  // 1900 system: day 1 is 1900-01-01 and Excel counts a 1900-02-29 that never was, so from day 61 the base is 1899-12-30.
  const base = base1904 ? Date.UTC(1904, 0, 1) : serial >= 61 ? Date.UTC(1899, 11, 30) : Date.UTC(1899, 11, 31);
  const at = new Date(base + Math.round(serial * DAY_MS / 1000) * 1000);
  const day = at.toISOString().slice(0, 10);
  const time = at.toISOString().slice(11, 16);
  const whole = Number.isInteger(serial);
  if (serial < 1 && !base1904) return time;
  return whole ? day : `${day} ${time}`;
}
