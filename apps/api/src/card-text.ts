import { maskedText, privateKeyOpen, privateKeyRest } from '@brain-ripple/audit';
import type { ComputerUseRequest } from '@brain-ripple/contracts/desktop';

/**
 * How a card for a yes or a no shows what an engine sent. Each name and each text is masked on its own, before they are
 * put together: masking the whole JSON text at once can reach over a quote and take the next cell away unseen.
 */
export type MaskText = (text: string) => string;
/** Whether a card may show this text, masked as it is (maskForCard). `url`: the text is one address. */
export type FitsCard = (text: string, url?: boolean) => boolean;

/** What stands for a value that is not shown: the Bridge writes the first, the server the second. */
const hiddenMarks = /\[secret\]|\[已遮蔽\]/g;
export const hiddenCount = (text: string) => text.match(hiddenMarks)?.length ?? 0;
/** The card's own line on what it does not show. The marks can also be words of the value, so it says only that they are there. */
export const hiddenLine = (count: number) => '有 ' + String(count) + ' 處寫著 [secret] 或 [已遮蔽]，原本的字沒有顯示';

/** The names and values of a JSON object, or null for any other text. */
export function cellsOf(text: string): [string, unknown][] | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? Object.entries(value) : null;
}

/** Every text inside a value, the names too. */
export function textsOf(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(textsOf);
  if (typeof value === 'object' && value !== null) return Object.entries(value).flatMap(([name, item]) => [name, ...textsOf(item)]);
  return [];
}

/** A value as JSON text, each name and text masked on its own. Never put back into an object: two names masked alike would be one. */
function maskedJson(value: unknown, mask: MaskText): string {
  if (typeof value === 'string') return JSON.stringify(mask(value));
  if (Array.isArray(value)) return '[' + value.map((item) => maskedJson(item, mask)).join(',') + ']';
  if (typeof value === 'object' && value !== null) {
    return '{' + Object.entries(value).map(([name, item]) => JSON.stringify(mask(name)) + ':' + maskedJson(item, mask)).join(',') + '}';
  }
  return JSON.stringify(value);
}

/**
 * One cell as a card shows it: its name, its value as text, and as JSON. A private key that begins in the name, or in one
 * text of a list or an object, and does not end there goes on in the next text, which looks like no key by itself: then
 * the whole value is masked.
 */
export function maskCell(name: string, value: unknown, mask: MaskText) {
  const keyGoesOn = privateKeyOpen(name) || (typeof value === 'object' && textsOf(value).some(privateKeyOpen));
  const text = keyGoesOn ? maskedText : typeof value === 'string' ? mask(value) : null;
  const json = text === null ? maskedJson(value, mask) : JSON.stringify(text);
  return { name: mask(name), text: text ?? json, json };
}

/** Cells a private key begun in an earlier cell never takes away: what is done. */
const alwaysShown = ['command', 'url'];

function maskedCells(cells: readonly [string, unknown][], mask: MaskText) {
  let keyBegan = false;
  return '{' + cells.map(([name, value]) => {
    const texts = [name, ...textsOf(value)];
    const rest = keyBegan && !alwaysShown.includes(name) && texts.some(privateKeyRest);
    keyBegan ||= texts.some(privateKeyOpen);
    const shown = maskCell(name, value, mask);
    return JSON.stringify(rest && privateKeyRest(name) ? maskedText : shown.name) + ':' + (rest ? JSON.stringify(maskedText) : shown.json);
  }).join(',') + '}';
}

/**
 * What a card says of an action that is no MCP call: the Bridge's own text, masked cell by cell when it is a JSON object
 * and as one text when it is not, with a first line that counts what is not shown. That line stands outside the JSON,
 * where no line break of the Agent's reaches. A text with nothing to hide stays as it was sent, to the letter.
 */
export function maskDetail(detail: string, mask: MaskText) {
  const cells = cellsOf(detail);
  let shown = mask(detail);
  if (cells) {
    const each = maskedCells(cells, mask);
    const asSent = '{' + cells.map(([name, value]) => JSON.stringify(name) + ':' + JSON.stringify(value)).join(',') + '}';
    // A name written twice is two in the text and one cell here, so the text itself must have nothing to hide either.
    shown = shown === detail && each === asSent ? detail : each;
  }
  const hidden = hiddenCount(shown);
  return hidden > 0 ? hiddenLine(hidden) + '\n' + shown : shown;
}

/**
 * Whether a card may show this action: what it runs or opens, not the words around it. Judged on the text as the Bridge
 * sent it. With neither a command nor an address in it, the whole text is judged. A command that is no text, which no
 * tool sends, is judged as JSON: a secret of the server's with a quote in it is not found there, only hidden on the card.
 */
export function detailFits(detail: string, fits: FitsCard) {
  const cells = new Map(cellsOf(detail));
  const does = ['command', 'url'].filter((name) => cells.has(name));
  if (does.length === 0) return fits(detail);
  return does.every((name) => {
    const value = cells.get(name);
    return fits(typeof value === 'string' ? value : JSON.stringify(value), name === 'url');
  });
}

/**
 * Whether a card may show this Computer Use step, judged on what the Bridge sent. Typed text: there, as long as the
 * Bridge says it is (else a part was sent), and fit to show; it is never said to be an address, whatever it holds.
 * Where the step goes: the target of a `navigate` (its start, when the address is long) and the detail's `url`, whatever
 * the act is. The rest of the detail only describes the step and may have hidden words. A detail that is no JSON object
 * is judged as one text.
 */
export function stepFits(step: ComputerUseRequest, detail: string, fits: FitsCard) {
  const { act, target, text_preview: typed, text_length: length } = step;
  if (act === 'type' || typed !== null || length !== undefined) {
    if (typed === null || length !== typed.length) return false;
    if (!fits(typed)) return false;
  }
  if (act === 'navigate' && !fits(target, true)) return false;
  const cells = cellsOf(detail);
  if (!cells) return fits(detail);
  const url = new Map(cells).get('url');
  return url === undefined || fits(typeof url === 'string' ? url : JSON.stringify(url), true);
}

