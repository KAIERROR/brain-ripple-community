import { cutText, utf8Length } from './text.ts';

/** One sheet as rows of cell values, top row first. Values are shown as text; empty or missing cells are skipped. */
export interface SheetGrid { title: string; rows: readonly (readonly unknown[])[] }

/** Parse limits (spec: size and count caps on every reader). Bytes is the knowledge-file cap, checked as text grows. */
export const sheetTextCaps = { sheets: 20, rows: 5000, columns: 52, cell: 2000, title: 200 } as const;
export interface SheetTextCaps { sheets: number; rows: number; columns: number; cell: number; title: number }

/** Spreadsheet column name: 0 → A, 25 → Z, 26 → AA. */
export const columnLetter = (index: number): string =>
  (index >= 26 ? columnLetter(Math.floor(index / 26) - 1) : '') + String.fromCharCode(65 + (index % 26));

// One line per cell value: new lines and runs of white space inside a cell become one space.
const cell = (value: unknown, max: number) => {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'string' ? value
    : typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint' ? String(value) : '';
  return cutText(text.replace(/\s+/g, ' ').trim(), max);
};

export interface SheetText {
  text: string;
  /** Some sheets, rows or columns were past the caps and were left out (the text ends with a note saying so). */
  cut: boolean;
}

/**
 * Rows become 「第 N 列：欄名：值｜欄名：值」 under a 「## 工作表：名稱」 heading. The first row with any value is the
 * header; a blank header cell is named by its column letter. Returns 'too_large' as soon as the text would pass
 * `maxBytes` (UTF-8), so a huge sheet is never built in full.
 */
export function sheetsToText(sheets: readonly SheetGrid[], maxBytes: number, caps: SheetTextCaps = sheetTextCaps): SheetText | 'too_large' {
  const lines: string[] = [];
  let size = 0;
  let cut = sheets.length > caps.sheets;
  const add = (line: string) => {
    size += utf8Length(line) + 1;
    lines.push(line);
    return size <= maxBytes;
  };
  for (const sheet of sheets.slice(0, caps.sheets)) {
    if (!add(`## 工作表：${cell(sheet.title, caps.title) || '（未命名）'}`)) return 'too_large';
    let header: string[] | undefined;
    if (sheet.rows.length > caps.rows) cut = true;
    for (const [index, row] of sheet.rows.slice(0, caps.rows).entries()) {
      if (row.length > caps.columns) cut = true;
      const values = row.slice(0, caps.columns).map((value) => cell(value, caps.cell));
      if (!values.some(Boolean)) continue;
      if (!header) {
        header = values.map((name, column) => name || columnLetter(column));
        continue;
      }
      const named = values.flatMap((value, column) => value ? [`${header?.[column] ?? columnLetter(column)}：${value}`] : []);
      if (!add(`第 ${String(index + 1)} 列：${named.join('｜')}`)) return 'too_large';
    }
    if (header && !lines.at(-1)?.startsWith('第 ')) {
      // Only a header: still show the column names so the sheet is not mistaken for an empty one.
      if (!add(`欄位：${header.join('｜')}`)) return 'too_large';
    }
  }
  if (cut && !add(`（試算表超過上限，只讀了前 ${String(caps.sheets)} 個工作表、每個前 ${String(caps.rows)} 列和 ${String(caps.columns)} 欄）`)) return 'too_large';
  return { text: lines.join('\n'), cut };
}
