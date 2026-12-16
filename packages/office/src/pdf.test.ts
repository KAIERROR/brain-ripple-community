import { describe, expect, it } from 'vitest';
import { pdfToText } from './pdf.ts';
import { readOfficeText } from './sandbox.ts';

/** A small valid PDF with one text line per page (Helvetica, ASCII), xref offsets computed. */
function makePdf(pages: string[][]) {
  const objects: string[] = [];
  const add = (body: string) => { objects.push(body); return objects.length; };
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pagesId = objects.length + 1 + pages.length * 2;
  const kids: number[] = [];
  for (const lines of pages) {
    const stream = 'BT /F1 12 Tf 72 720 Td 14 TL ' + lines.map((line) => `(${line}) Tj T*`).join(' ') + ' ET';
    const content = add(`<< /Length ${String(stream.length)} >>\nstream\n${stream}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${String(pagesId)} 0 R /MediaBox [0 0 612 792] /Contents ${String(content)} 0 R /Resources << /Font << /F1 ${String(font)} 0 R >> >> >>`));
  }
  add(`<< /Type /Pages /Kids [${kids.map((kid) => `${String(kid)} 0 R`).join(' ')}] /Count ${String(kids.length)} >>`);
  const catalog = add(`<< /Type /Catalog /Pages ${String(pagesId)} 0 R >>`);
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, index) => { offsets.push(out.length); out += `${String(index + 1)} 0 obj\n${body}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${String(objects.length + 1)}\n0000000000 65535 f \n` + offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${String(objects.length + 1)} /Root ${String(catalog)} 0 R >>\nstartxref\n${String(xref)}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

describe('pdfToText (PDF)', () => {
  it('reads every page in order under a page heading', async () => {
    expect(await pdfToText(makePdf([['Fake report', 'page one'], ['Second page']]), 10_000))
      .toEqual({ text: '## 第 1 頁\nFake report\npage one\n## 第 2 頁\nSecond page', cut: false });
  });

  it('stops at the page cap and says so; too_large past the text cap', async () => {
    const pdf = makePdf([['one'], ['two'], ['three']]);
    expect(await pdfToText(pdf, 10_000, 2)).toEqual({ text: '## 第 1 頁\none\n## 第 2 頁\ntwo\n（PDF 超過上限，只讀了前 2 頁）', cut: true });
    expect(await pdfToText(pdf, 15)).toBe('too_large');
  });

  it('answers invalid for something that is not a PDF or is damaged, and leaves the caller its bytes', async () => {
    expect(await pdfToText(new TextEncoder().encode('hello'), 1_000)).toBe('invalid');
    expect(await pdfToText(new TextEncoder().encode('%PDF-1.4\ngarbage only'), 1_000)).toBe('invalid');
    const pdf = makePdf([['kept']]);
    await pdfToText(pdf, 1_000);
    expect(pdf.byteLength).toBeGreaterThan(100);
  });

  it('runs in the worker', async () => {
    expect(await readOfficeText('pdf', makePdf([['In a worker']]), 1_000)).toEqual({ text: '## 第 1 頁\nIn a worker', cut: false });
  });
});
