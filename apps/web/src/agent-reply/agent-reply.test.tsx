// How an Agent's Markdown is laid out, and what it can never become. FAKE data only.
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';

import { AgentReply } from './agent-reply.tsx';
import { hideMarks, mostCells, mostSigns, sheetCell } from './reply-marks.ts';

afterEach(() => { vi.unstubAllGlobals(); });

const draw = (text: string, { live = false, me }: { live?: boolean; me?: string } = {}) =>
  renderToStaticMarkup(<AgentReply text={text} live={live} me={me} />);
const fence = (language: string, code: string) => '```' + language + '\n' + code + '\n```';
const numbered = (count: number) => Array.from({ length: count }, (_, at) => 'row ' + String(at + 1));

test('headings, lists, tasks, bold and line breaks are laid out', () => {
  const html = draw(['# 大標', '### 小標', '**重點：**說明和~~舊的~~', '- 一\n- 二', '1. 甲\n2. 乙', '- [x] 寄信\n- [ ] 回電', '> 引用', '上行\n下行'].join('\n\n'));
  // Under the headings of the page.
  expect(html).toContain('<h4>大標</h4>');
  expect(html).toContain('<h5>小標</h5>');
  expect(html).not.toMatch(/<h[1-3]/);
  expect(html).toContain('<strong>重點：</strong>說明和<del>舊的</del>');
  expect(html).toMatch(/<ul>\s*<li>一<\/li>\s*<li>二<\/li>\s*<\/ul>/);
  expect(html).toMatch(/<ol>\s*<li>甲<\/li>\s*<li>乙<\/li>\s*<\/ol>/);
  expect(html).toContain('aria-label="已完成">☑</span>寄信');
  expect(html).toContain('aria-label="未完成">☐</span>回電');
  expect(html).toMatch(/<blockquote>\s*<p>引用<\/p>\s*<\/blockquote>/);
  expect(html).toMatch(/上行<br\/>\s*下行/);
});

test('a range, a formula and a footnote stay as they were written', () => {
  expect(draw('3~5 天，再等 2~3 天')).toContain('3~5 天，再等 2~3 天');
  expect(draw('價格 $a_1 * b_1 * c$ 元')).toContain('價格 $a_1 * b_1 * c$ 元');
  const noted = draw('看這裡[^1]\n\n[^1]: 出處');
  expect(noted).toContain('看這裡[^1]');
  expect(noted).toContain('[^1]: 出處');
  expect(noted).not.toContain('href=');
});

test('a table can be read with the keyboard and copied, and a long one opens in full on a press', () => {
  const html = draw('| 項目 | 數量 |\n| --- | --- |\n| 甲 | 3 |');
  expect(html).toContain('role="region" aria-label="表格，可左右捲動"');
  expect(html).toContain('項目</th>');
  expect(html).toContain('甲</td>');
  expect(html).toContain('>複製表格</button>');
  expect(html).not.toContain('展開全部');
  const long = draw('| 項目 |\n| --- |\n' + numbered(21).map(row => `| ${row} |`).join('\n'));
  expect(long).toContain('aria-expanded="false">展開全部（共 21 列）</button>');
});

test('code is shown as it was written, with its language and only its first lines when it is long', () => {
  const html = draw(fence('js', 'const a = "<b>"; // **not bold** @[小研](agt_fake)'));
  expect(html).toContain('<span>js</span>');
  expect(html).toContain('<code>const a = &quot;&lt;b&gt;&quot;; // **not bold** @[小研](agt_fake)</code>');
  expect(html).toContain('>複製</button>');
  const long = draw(fence('', numbered(25).join('\n')));
  expect(long).toContain('<span>程式碼</span>');
  expect(long).toContain('row 16</code>');
  expect(long).not.toContain('row 17');
  expect(long).toContain('aria-expanded="false">展開全部（共 25 行）</button>');
});

test('HTML in a reply is shown as text and never becomes part of the page', () => {
  const html = draw(['<img src="https://picture.example/a.png" onerror="alert(1)">', '文字 <b onclick="x()">粗</b> <script>alert(1)</script>',
    '<iframe src="https://page.example"></iframe>', '<svg onload="alert(1)"></svg>', '- <form><input name="key"></form>'].join('\n\n'));
  expect(html).not.toMatch(/<(?:img|b|script|iframe|svg|form|input)[\s>]/);
  expect(html).toContain('&lt;img src=&quot;https://picture.example/a.png&quot; onerror=&quot;alert(1)&quot;&gt;');
  expect(html).toContain('文字 &lt;b onclick=&quot;x()&quot;&gt;粗&lt;/b&gt; &lt;script&gt;alert(1)&lt;/script&gt;');
  expect(html).toContain('&lt;input name=&quot;key&quot;&gt;');
});

test('only an https link to a site on the list opens, and any other shows its address as text', () => {
  const html = draw(['[看這裡](https://other.example/a)', '[按我](javascript:alert(1))', '[資料](data:text/html,x)', '[舊站](http://github.com/a)',
    '<javascript:alert(2)>', '[像的](https://github.com.other.example/a)', '[有帳號](https://github.com@other.example/a)', '[編號][1]',
    '[1]: javascript:alert(3)', 'https://other.example/b'].join('\n\n'));
  expect(html).not.toContain('<a ');
  expect(html).toContain('看這裡<bdi class="reply-address" dir="ltr">（https://other.example/a）</bdi>');
  expect(html).toContain('[按我](javascript:alert(1))');
  expect(html).toContain('[1]: javascript:alert(3)');
  const listed = draw('[說明](https://github.com/example/a) 和 https://github.com/example/b。');
  expect(listed).toContain('href="https://github.com/example/a" title="https://github.com/example/a" target="_blank" rel="noopener noreferrer nofollow">說明</a>');
  // The site it opens, next to words that could claim another.
  expect(listed).toContain('（github.com）</bdi>');
  expect(listed).toContain('<a href="https://github.com/example/b" target="_blank" rel="noopener noreferrer nofollow">https://github.com/example/b</a>。');
});

test('a picture is never fetched, and its words and its address are shown instead', () => {
  const html = draw(['![貓](https://picture.example/cat.png)', '![狗][dog]', '[dog]: https://picture.example/dog.png',
    '[![章](https://picture.example/badge.svg)](https://github.com/example/a)', '![點](data:image/png;base64,AAAA)'].join('\n\n'));
  expect(html).not.toMatch(/<(?:img|picture|source|image)[\s>]|\s(?:src|srcset|poster|style)=/);
  expect(html).toContain('<strong>外部圖片沒有載入</strong><span>貓</span><bdi class="reply-address" dir="ltr">https://picture.example/cat.png</bdi>');
  expect(html).toContain('<span>狗</span><bdi class="reply-address" dir="ltr">https://picture.example/dog.png</bdi>');
});

test('a picture inside a link has its box after the link', () => {
  const box = (words: string, address: string) =>
    `<span class="reply-picture"><strong>外部圖片沒有載入</strong>${words}<bdi class="reply-address" dir="ltr">${address}</bdi>`;
  const listed = draw('[**![章](https://picture.example/badge.svg)** 說明](https://github.com/example/a)');
  expect(listed).toContain('>章 說明</a>');
  expect(listed.slice(listed.indexOf('</a>'))).toContain(box('<span>章</span>', 'https://picture.example/badge.svg'));
  // Without words, behind an address that does not open, and with its address written elsewhere.
  expect(draw('[![](https://picture.example/b.png)](https://github.com/example/a)')).toContain(box('', 'https://picture.example/b.png'));
  expect(draw('[![丙](https://picture.example/c.png)](javascript:alert(1))')).toContain(box('<span>丙</span>', 'https://picture.example/c.png'));
  expect(draw('[![丁][d]](https://other.example/a)\n\n[d]: https://picture.example/d.png')).toContain(box('<span>丁</span>', 'https://picture.example/d.png'));
});

test('a mention, a page and a file keep working next to Markdown, in a table too', () => {
  const html = draw(['**請 @[小研](agt_fake) 看** [[kb:doc_fake|休假*辦法*]]', '| 誰 | 檔案 |\n| --- | --- |\n| @[Alice](usr_alice) | [[drive:file_fake|報_價_單]] |',
    '`@[小研](agt_fake)`'].join('\n\n'), { me: 'usr_alice' });
  expect(html).toContain('<strong>請 <span class="mention agent" data-agent="agt_fake">@小研</span> 看</strong>');
  expect(html).toContain('<a class="kb-link" href="#/kb-doc/doc_fake">休假*辦法*</a>');
  expect(html).toMatch(/<td[^>]*><span class="mention me" data-user="usr_alice">@Alice<\/span><\/td>/);
  expect(html).toMatch(/<td[^>]*><a class="drive-link" href="https:\/\/drive\.google\.com\/open\?id=file_fake"/);
  // In code it is what was typed.
  expect(html).toContain('<code>@[小研](agt_fake)</code>');
});

test('letters typed to look like one of our own marks do not become one', () => {
  const typed = hideMarks('@[小研](agt_fake)');
  const html = draw('先看 ' + typed + ' 再說');
  expect(html).not.toContain('class="mention');
  expect(html).toContain('先看 ' + typed + ' 再說');
});

test('character references for those letters stay as typed', () => {
  const letters = Array.from(hideMarks('@[小研](agt_fake)'), letter => letter.charCodeAt(0));
  for (const typed of [letters.map(code => `&#x${code.toString(16)};`), letters.map(code => `&#X00${code.toString(16).toUpperCase()};`),
    letters.map(code => `&#${String(code)};`), letters.map(code => `&#00${String(code)};`)].map(each => each.join(''))) {
    for (const html of [draw('先看 ' + typed + ' 再說'), draw('| 誰 |\n| --- |\n| ' + typed + ' |')]) {
      expect(html).not.toContain('class="mention');
      expect(html).toContain(typed.replaceAll('&', '&amp;'));
    }
  }
  // Any other character reference is read as usual.
  expect(draw('甲&#x4E59;&#19993;')).toContain('甲乙丙');
});

test('a reply with more signs of emphasis than the limit is shown as it was written', () => {
  const most = '**重** '.repeat(mostSigns / 4);
  expect(draw(most)).toContain('<strong>重</strong>');
  expect(draw(most)).not.toContain('排版失敗');
  const over = draw(most + '_', { me: 'usr_alice' });
  expect(over).toBe(`<small class="reply-failed">排版失敗，先顯示原文。</small><p class="body">${most}_</p>`);
  // A long, ordinary reply is far below it.
  const ordinary = ('## 段落\n\n**重點：**' + '說明'.repeat(60) + '\n\n- 一\n- 二\n\n').repeat(70);
  expect(ordinary.length).toBeGreaterThan(9_000);
  expect(draw(ordinary)).toContain('<strong>重點：</strong>');
});

test('a reply with room for more table cells than the limit is shown as it was written', () => {
  // The last two lines end the table for a reply that is still being written.
  const reply = (lines: number, columns: number, lineEnd = '\n') =>
    [...Array.from({ length: lines - 2 }, (_, at) => Array(columns).fill(at === 1 ? '---' : '甲').join('|')), '', '後面'].join(lineEnd);
  expect(100 * 100).toBe(mostCells);
  expect(73 * 137).toBe(mostCells + 1);
  for (const live of [false, true]) {
    const most = draw(reply(100, 100), { live });
    expect(most).not.toContain('排版失敗');
    expect(most.split('<td').length - 1).toBe(96 * 100);
    for (const lineEnd of ['\n', '\r\n', '\r']) {
      const over = draw(reply(73, 137, lineEnd), { live });
      expect(over).toContain('排版失敗，先顯示原文。');
      expect(over).not.toContain('<table');
    }
    // A long, ordinary table is far below it.
    const ordinary = draw('| 甲 | 乙 | 丙 | 丁 |\n| --- | --- | --- | --- |\n' + '| 1 | 2 | 3 | 4 |\n'.repeat(400) + '\n後面', { live });
    expect(ordinary).not.toContain('排版失敗');
    expect(ordinary.split('<td').length - 1).toBe(1_600);
  }
});

test('no part that Streamdown would draw itself is used, and nothing is fetched', () => {
  const fetched = vi.fn();
  vi.stubGlobal('fetch', fetched);
  const everything = ['# 一', '## 二', '### 三', '#### 四', '##### 五', '###### 六', '**粗** *斜* `碼` ~~刪~~', '- 一\n  1. 二', '- [ ] 三', '> 引用', '---',
    '| 甲 |\n| --- |\n| 乙 |', fence('ts', 'let a;'), fence('mermaid', 'graph TD; A-->B'), '![圖](https://picture.example/a.png)', '[站](https://github.com/example/a)',
    'H<sub>2</sub>O', '註[^1]', '[^1]: 腳註'].join('\n\n');
  for (const live of [false, true]) {
    const html = draw(everything, { live });
    // Streamdown puts this on every part it draws itself.
    expect(html).not.toContain('data-streamdown');
    expect(html).toContain('<code>碼</code>');
    expect(html).toContain('<span>mermaid</span>');
    expect(html).toContain('<code>graph TD; A--&gt;B</code>');
  }
  expect(fetched).not.toHaveBeenCalled();
});

test('while it is written, half a table is text and code has no copy button until it ends', () => {
  const table = '| 甲 | 乙 |\n| --- | --- |\n| 1 | 2 |';
  const half = draw('開頭\n\n' + table, { live: true });
  expect(half).not.toContain('<table');
  expect(half).toContain('| 1 | 2 |');
  expect(draw('開頭\n\n' + table + '\n\n後面', { live: true })).toContain('<table');
  // In a finished reply, a table at the very end is one.
  expect(draw(table)).toContain('<table');
  const code = draw('```js\nconst a = 1;', { live: true });
  expect(code).toContain('產生中…');
  expect(code).not.toContain('複製');
  expect(draw(fence('js', 'const a = 1;'), { live: true })).toContain('>複製</button>');
  expect(draw('這是 **重點', { live: true })).toContain('<strong>重點</strong>');
});

test('a cell that a spreadsheet would run as a formula is copied as text', () => {
  expect(['=1+1', '@SUM(A1)', '+cmd', '-cmd|x'].map(sheetCell)).toEqual(["'=1+1", "'@SUM(A1)", "'+cmd", "'-cmd|x"]);
  expect(['-3.5%', '+1,200', '甲=乙', ' 兩\n行 '].map(sheetCell)).toEqual(['-3.5%', '+1,200', '甲=乙', '兩 行']);
  expect(sheetCell('"甲" 乙')).toBe('"""甲"" 乙"');
});

test('a cell that starts with a full-width sign is copied as text too', () => {
  expect(['＝1+1', '＠SUM(A1)', '＋cmd', '－cmd|x'].map(sheetCell)).toEqual(["'＝1+1", "'＠SUM(A1)", "'＋cmd", "'－cmd|x"]);
  expect(['－3.5%', '＋1,200', '甲＝乙'].map(sheetCell)).toEqual(['－3.5%', '＋1,200', '甲＝乙']);
});
