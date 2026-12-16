import { describe, expect, test } from 'vitest';

import { columnLetter, sheetsToText, sheetTextCaps } from './sheet-text.ts';
import { utf8Length } from './text.ts';

const big = 1024 * 1024;

describe('sheetsToText', () => {
  test('every value sits next to its column name, on every sheet', () => {
    const result = sheetsToText([
      { title: 'Q3 預算', rows: [['部門', '預算', '備註'], ['業務', 120, '含\n差旅'], ['研發', 300]] },
      { title: '人數', rows: [['部門', '人數'], ['業務', 8]] },
    ], big);
    expect(result).toEqual({
      cut: false,
      text: [
        '## 工作表：Q3 預算',
        '第 2 列：部門：業務｜預算：120｜備註：含 差旅',
        '第 3 列：部門：研發｜預算：300',
        '## 工作表：人數',
        '第 2 列：部門：業務｜人數：8',
      ].join('\n'),
    });
  });

  test('blank rows above the header are skipped, blank header cells use the column letter, row numbers stay true', () => {
    const result = sheetsToText([{ title: 'A', rows: [[], ['', ''], ['名稱', ''], [], ['甲', 'x']] }], big);
    expect(result).toEqual({ cut: false, text: '## 工作表：A\n第 5 列：名稱：甲｜B：x' });
  });

  test('a sheet with only a header still lists its columns', () => {
    expect(sheetsToText([{ title: '空表', rows: [['日期', '金額']] }], big))
      .toEqual({ cut: false, text: '## 工作表：空表\n欄位：日期｜金額' });
  });

  test('sheets, rows and columns past the caps are left out and the text says so', () => {
    const caps = { ...sheetTextCaps, sheets: 1, rows: 2, columns: 1 };
    const result = sheetsToText([
      { title: '一', rows: [['名稱', '不讀'], ['甲', 'x'], ['乙']] },
      { title: '二', rows: [['不讀']] },
    ], big, caps);
    expect(result).not.toBe('too_large');
    if (result === 'too_large') return;
    expect(result.cut).toBe(true);
    expect(result.text).toContain('第 2 列：名稱：甲');
    expect(result.text).not.toContain('不讀');
    expect(result.text).not.toContain('乙');
    expect(result.text).not.toContain('二');
    expect(result.text.split('\n').at(-1)).toContain('超過上限');
  });

  test('a long cell is cut to the cell cap', () => {
    const result = sheetsToText([{ title: 'A', rows: [['欄'], ['字'.repeat(5000)]] }], big);
    expect(result === 'too_large' ? 0 : result.text.length).toBeLessThan(sheetTextCaps.cell + 50);
  });

  test('text over the byte cap is too large, counted in UTF-8', () => {
    const sheet = { title: 'A', rows: [['欄'], ['中文字']] };
    const fits = sheetsToText([sheet], big);
    expect(fits).not.toBe('too_large');
    const bytes = fits === 'too_large' ? 0 : utf8Length(fits.text) + 2;
    expect(sheetsToText([sheet], bytes)).not.toBe('too_large');
    expect(sheetsToText([sheet], bytes - 3)).toBe('too_large');
  });

  test('objects, formulas the reader did not resolve, and nulls are not printed as [object Object]', () => {
    const result = sheetsToText([{ title: 'A', rows: [['a', 'b', 'c'], [{ formula: '=1' }, null, true]] }], big);
    expect(result).toEqual({ cut: false, text: '## 工作表：A\n第 2 列：c：true' });
  });
});

test('columnLetter', () => {
  expect([0, 25, 26, 51, 52, 701, 702].map(columnLetter)).toEqual(['A', 'Z', 'AA', 'AZ', 'BA', 'ZZ', 'AAA']);
});
