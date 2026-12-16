import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { docxToText, pptxToText } from './documents.ts';
import { readOfficeText } from './sandbox.ts';

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const docx = (body: string) => zipSync({
  '[Content_Types].xml': strToU8('<Types/>'),
  'word/document.xml': strToU8(`<?xml version="1.0"?><w:document ${W}><w:body>${body}</w:body></w:document>`),
  'word/media/image1.png': new Uint8Array(500),
});
const para = (...runs: string[]) => `<w:p><w:pPr><w:pStyle w:val="a"/></w:pPr>${runs.map((run) => `<w:r><w:t xml:space="preserve">${run}</w:t></w:r>`).join('')}</w:p>`;

// Slides listed out of file order: presentation order wins. The plain id comes before r:id on purpose.
const pptx = (slides: Record<string, string[]>, order: string[]) => zipSync({
  'ppt/presentation.xml': strToU8(`<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst>${
    order.map((name, index) => `<p:sldId id="${String(256 + index)}" r:id="rel${name}"/>`).join('')}</p:sldIdLst></p:presentation>`),
  'ppt/_rels/presentation.xml.rels': strToU8(`<Relationships>${
    Object.keys(slides).map((name) => `<Relationship Id="rel${name}" Target="slides/${name}.xml"/>`).join('')}</Relationships>`),
  ...Object.fromEntries(Object.entries(slides).map(([name, lines]) => [`ppt/slides/${name}.xml`, strToU8(
    `<p:sld xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree><p:sp><p:txBody>${
      lines.map((line) => `<a:p><a:r><a:rPr lang="zh-TW"/><a:t>${line}</a:t></a:r></a:p>`).join('')}<a:p/></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`)])),
  'ppt/notesSlides/notesSlide1.xml': strToU8('<p:notes><a:p><a:r><a:t>講者備忘不讀</a:t></a:r></a:p></p:notes>'),
});

describe('docxToText (Word)', () => {
  it('keeps paragraphs in order, joins runs, decodes entities and skips empty paragraphs', () => {
    const file = docx(para('第一段', '：開頭') + '<w:p/>' + para('A &amp; B &lt;測試&gt;')
      + `<w:tbl><w:tr><w:tc>${para('表格 甲')}</w:tc><w:tc>${para('表格 乙')}</w:tc></w:tr></w:tbl>`);
    expect(docxToText(file, 10_000)).toEqual({ text: '第一段：開頭\nA & B <測試>\n表格 甲\n表格 乙', cut: false });
  });

  it('answers too_large past the text cap and invalid for something else', () => {
    expect(docxToText(docx(Array.from({ length: 50 }, () => para('很長的假資料段落')).join('')), 100)).toBe('too_large');
    expect(docxToText(zipSync({ 'other.xml': strToU8('<x/>') }), 100)).toBe('invalid');
    expect(docxToText(strToU8('plain text'), 100)).toBe('invalid');
  });
});

describe('pptxToText (PowerPoint)', () => {
  it('reads slides in presentation order through r:id, not the numeric id, and never the speaker notes', () => {
    const file = pptx({ slide1: ['封面標題'], slide2: ['第二張', '重點 &amp; 數字'] }, ['slide2', 'slide1']);
    expect(pptxToText(file, 10_000)).toEqual({ text: '## 第 1 張投影片\n第二張\n重點 & 數字\n## 第 2 張投影片\n封面標題', cut: false });
  });

  it('answers too_large past the text cap', () => {
    expect(pptxToText(pptx({ slide1: Array.from({ length: 50 }, () => '假資料內容') }, ['slide1']), 100)).toBe('too_large');
  });

  it('runs in the worker for both kinds', async () => {
    expect(await readOfficeText('docx', docx(para('工作執行緒')), 1_000)).toEqual({ text: '工作執行緒', cut: false });
    expect(await readOfficeText('pptx', pptx({ s: ['簡報'] }, ['s']), 1_000)).toEqual({ text: '## 第 1 張投影片\n簡報', cut: false });
  });
});
