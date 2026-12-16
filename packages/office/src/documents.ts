import { readZip, zipCaps, type ZipCaps } from './zip.ts';
import { attr, decode, elements } from './xml.ts';

export interface DocumentText { text: string; cut: boolean }
export type DocumentRead = DocumentText | 'too_large' | 'invalid';

const utf8 = new TextDecoder('utf-8', { fatal: false });

/** Lines joined until `maxBytes` (UTF-8) would be passed; then 'too_large', so a huge document is never built in full. */
function collect(maxBytes: number) {
  const lines: string[] = [];
  let size = 0;
  return {
    add(line: string) {
      size += Buffer.byteLength(line, 'utf8') + 1;
      lines.push(line);
      return size <= maxBytes;
    },
    done: (): DocumentText => ({ text: lines.join('\n'), cut: false }),
  };
}

/**
 * The text of one paragraph: its text runs in order, a tab or line break kept as a space. Run elements of a
 * paragraph are flat, so one left-to-right pass is enough.
 */
function paragraphText(inner: string) {
  let text = '';
  for (const run of elements(inner, 't')) text += decode(run.inner);
  return text.replace(/\s+/g, ' ').trim();
}

/** Word: every paragraph of the body with text, one per line (table cells included, each cell's paragraphs in turn). */
export function docxToText(data: Uint8Array, maxBytes: number, zip: ZipCaps = zipCaps): DocumentRead {
  const files = readZip(data, (name) => name === 'word/document.xml', zip);
  if (typeof files === 'string') return files;
  const body = files.get('word/document.xml');
  if (!body) return 'invalid';
  const out = collect(maxBytes);
  for (const paragraph of elements(utf8.decode(body), 'p')) {
    const text = paragraphText(paragraph.inner);
    if (text && !out.add(text)) return 'too_large';
  }
  return out.done();
}

/** PowerPoint: slides in presentation order, each under 「## 第 N 張投影片」, one line per paragraph with text. */
export function pptxToText(data: Uint8Array, maxBytes: number, zip: ZipCaps = zipCaps): DocumentRead {
  const wanted = (name: string) => name === 'ppt/presentation.xml' || name === 'ppt/_rels/presentation.xml.rels'
    || (name.startsWith('ppt/slides/') && name.endsWith('.xml') && !name.slice(11).includes('/'));
  const files = readZip(data, wanted, zip);
  if (typeof files === 'string') return files;
  const text = (name: string) => { const bytes = files.get(name); return bytes ? utf8.decode(bytes) : undefined; };
  const presentation = text('ppt/presentation.xml');
  if (presentation === undefined) return 'invalid';
  const targets = new Map<string, string>();
  for (const relation of elements(text('ppt/_rels/presentation.xml.rels') ?? '', 'Relationship')) {
    const id = attr(relation.attrs, 'Id');
    const target = attr(relation.attrs, 'Target');
    if (id && target) targets.set(id, target.startsWith('/') ? target.slice(1) : 'ppt/' + target);
  }
  const out = collect(maxBytes);
  let number = 0;
  for (const slide of elements(presentation, 'sldId')) {
    number += 1;
    // 「<p:sldId id="256" r:id="rId2"/>」: the plain id is a number, the relationship is the prefixed one.
    const relation = /\s[A-Za-z0-9_]+:id\s*=\s*["']([^"']*)["']/.exec(slide.attrs)?.[1];
    const target = targets.get(decode(relation ?? ''));
    const xml = target === undefined ? undefined : text(target);
    if (!out.add(`## 第 ${String(number)} 張投影片`)) return 'too_large';
    for (const paragraph of elements(xml ?? '', 'p')) {
      const line = paragraphText(paragraph.inner);
      if (line && !out.add(line)) return 'too_large';
    }
  }
  return out.done();
}
