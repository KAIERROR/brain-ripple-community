// The words on a card that waits for a decision, shown as written, and the label over the words a step types. FAKE data only.
import type { Approval } from '@brain-ripple/contracts/a2a';
import { taskRemovedLabel } from '@brain-ripple/contracts/dm';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';

import { typedText } from './card-rules.ts';
import { PlainDetail, PlainWords, UnseenNote } from './plain-detail.tsx';

const note = '<p class="muted">這張卡有看不見或會改變文字方向的字，已在原處標成 U+ 開頭的代號。</p>';
const inBoxNote = '<p class="muted">框裡的字有看不見或會改變文字方向的字，框裡標不出來。不放心就整段刪掉重打，或不要核准。</p>';
const words = (text: string) => renderToStaticMarkup(<PlainWords text={text} />);
const inside = (html: string) => `<bdi dir="ltr" class="plain-words">${html}</bdi>`;
const mark = (code: string) => `<mark class="unseen">U+${code}</mark>`;

describe('the words as written', () => {
  test('a character of any kind that does not show or turns the direction stands as its code, in its place', () => {
    const codes = ['0007', '200B', '202E', '2066', '2028', '2029', '00A0', '3164', '2800', '13441', '13442', '16FE4', '1D159',
      'E0041', 'FE0F', 'FFF9', 'E000', 'FFFC'];
    expect(codes.map(code => words('前' + String.fromCodePoint(parseInt(code, 16)) + '後')))
      .toEqual(codes.map(code => inside('前' + mark(code) + '後')));
    // Two in a row are two codes, and one at either end is not lost.
    expect(words('\u202E中\u200B\u200B')).toBe(inside(mark('202E') + '中' + mark('200B') + mark('200B')));
  });

  test('a line break, a tab, an ordinary space and the full-width space stay; a carriage return alone does not', () => {
    const ordinary = '一\n二\t三  四\u3000五\r\n六 é 🙂';
    expect(words(ordinary)).toBe(inside(ordinary));
    expect(words('一\r二\r\n三')).toBe(inside('一' + mark('000D') + '二\r\n三'));
  });

  test('the note is there each time a text with one such character is drawn, and only then', () => {
    const drawn = () => renderToStaticMarkup(<PlainDetail text={'匯款\u202E給小明'} />);
    expect(drawn()).toContain(note);
    expect(drawn()).toContain(note);
    expect(renderToStaticMarkup(<PlainDetail text="匯款給小明" />)).toBe(`<p class="detail">${inside('匯款給小明')}</p>`);
    const typed = { label: '要打的字（共 3 字）', text: '小\u202E明' };
    // One note for the detail and the words to type together; a card without a detail has no empty line for it.
    expect(renderToStaticMarkup(<PlainDetail text={'匯款\u202E'} typed={typed} />).split(note)).toHaveLength(2);
    expect(renderToStaticMarkup(<PlainDetail text="" typed={typed} />)).toBe('<p class="muted detail-label">要打的字（共 3 字）：</p>'
      + `<p class="detail typed">${inside('小' + mark('202E') + '明')}</p>` + note);
    expect(renderToStaticMarkup(<UnseenNote texts={['一', '二\u200B']} inBox />)).toBe(inBoxNote);
    expect(renderToStaticMarkup(<UnseenNote texts={['一', '二']} inBox />)).toBe('');
  });
});

describe('the label over the words a step types', () => {
  const typing = (text_preview: string | null, text_length?: number): Pick<Approval, 'computer_use'> => ({ computer_use: {
    app: { bundle_id: 'com.example.notes', name: '備忘錄' }, act: 'type', target: '編輯區', text_preview,
    ...(text_length === undefined ? {} : { text_length }),
  } });
  const label = (text: string, length?: number) => typedText(typing(text, length))?.label;

  test('要打的字的標籤：沒送全就說只看得到開頭', () => {
    expect(label('字'.repeat(79) + '…', 120)).toBe('要打的字（共 120 字，這裡只看得到開頭）');
  });

  test('要打的字的標籤：200 字全部送到不說開頭', () => {
    const all = ' 第一行\r\n🙂' + '字'.repeat(191) + ' ';
    expect(all).toHaveLength(200);
    expect(typedText(typing(all, 200))).toEqual({ label: '要打的字（共 200 字）', text: all });
  });

  test('要打的字的標籤：結尾被遮掉照樣說開頭', () => {
    expect(label('設定檔：[已遮蔽]', 120)).toBe('要打的字（共 120 字，有 1 處沒有顯示，可能只看得到開頭）');
  });

  test('要打的字的標籤：前面有遮、結尾是刪節號也說開頭', () => {
    expect(label('甲[已遮蔽]乙[已遮蔽]丙…', 120)).toBe('要打的字（共 120 字，有 2 處沒有顯示，可能只看得到開頭）');
  });

  test('要打的字的標籤：遮了兩處就寫有 2 處', () => {
    expect(label('甲[已遮蔽]乙[已遮蔽]丙', 60)).toBe('要打的字（共 60 字，有 2 處沒有顯示）');
  });

  test('要打的字的標籤：內容被移除就不寫字數', () => {
    expect(typedText(typing(taskRemovedLabel, 120))).toEqual({ label: '要打的字', text: taskRemovedLabel });
  });

  test('要打的字的標籤：其他幾種', () => {
    expect(label('開頭…')).toBe('要打的字（可能只看得到開頭）');
    expect(typedText(typing('', 0))).toEqual({ label: '要打的字（共 0 字）', text: '（沒有字，欄位可能會被清空）' });
    expect(label('甲[已遮蔽]乙', 40)).toBe('要打的字（共 40 字，有 1 處沒有顯示）');
    expect(typedText(typing(null))).toBeNull();
    expect(typedText({ computer_use: null })).toBeNull();
    expect(typedText({})).toBeNull();
  });

  test('要打的字的標籤：沒有字數又有遮，也要寫幾處', () => {
    expect(label('甲[已遮蔽]乙')).toBe('要打的字（有 1 處沒有顯示，可能只看得到開頭）');
  });
});
