// a PDF file becomes plain text, page by page, with unpdf (MIT; it bundles Mozilla PDF.js, Apache-2.0).
// Only the text layer is read: no rendering, no images, no fonts, no
// scripts (PDF.js never runs a PDF's JavaScript, and XFA forms stay off). A scanned PDF has no text layer and
// gives empty pages. readOfficeText isolates this parser and checks its time and memory. Pages are capped here.
import { getDocumentProxy } from 'unpdf';
import type { DocumentRead } from './documents.ts';

/** Pages read at most; a longer PDF is read up to here and says it was cut. */
export const pdfMaxPages = 500;

export async function pdfToText(data: Uint8Array, maxBytes: number, maxPages = pdfMaxPages): Promise<DocumentRead> {
  if (data.length < 5 || String.fromCharCode(...data.subarray(0, 5)) !== '%PDF-') return 'invalid';
  let pdf: Awaited<ReturnType<typeof getDocumentProxy>>;
  try {
    // PDF.js may take over the buffer it is given; the caller keeps its own.
    pdf = await getDocumentProxy(data.slice(), { disableFontFace: true, enableXfa: false, verbosity: 0 });
  } catch {
    return 'invalid'; // damaged, or locked with a password
  }
  try {
    const lines: string[] = [];
    let size = 0;
    const add = (line: string) => { size += Buffer.byteLength(line, 'utf8') + 1; lines.push(line); return size <= maxBytes; };
    const pages = Math.min(pdf.numPages, maxPages);
    for (let number = 1; number <= pages; number += 1) {
      const page = await pdf.getPage(number);
      const content = await page.getTextContent();
      page.cleanup();
      let text = '';
      for (const item of content.items) {
        if (!('str' in item)) continue;
        text += item.str + (item.hasEOL ? '\n' : '');
      }
      if (!add(`## 第 ${String(number)} 頁`)) return 'too_large';
      for (const line of text.split('\n')) {
        const clean = line.replace(/\s+/g, ' ').trim();
        if (clean && !add(clean)) return 'too_large';
      }
    }
    const cut = pdf.numPages > maxPages;
    if (cut && !add(`（PDF 超過上限，只讀了前 ${String(maxPages)} 頁）`)) return 'too_large';
    return { text: lines.join('\n'), cut };
  } catch {
    return 'invalid';
  } finally {
    void pdf.loadingTask.destroy();
  }
}
