import { masked, maskSecrets } from '@brain-ripple/audit/secret-mask';
import type { WebSearchRefusal } from '@brain-ripple/contracts/bridge';

export const memoryOverlapMin = 10;
/**
 * The longest query the rules look at, in UTF-16 units of the query as the model wrote it. A longer one is refused
 * before any rule runs, so the query's share of the time the rules take stays bounded (the memory is not limited here).
 * The raw length counts: NFKC can make a text longer.
 */
export const queryLengthMax = 400;

const email = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}/u;
// The phone forms the check knows: Taiwan mobile (09xx-xxx-xxx, +886 9xx xxx xxx), Taiwan landline ((02) 2345-6789,
// 04-2234-5678, +886-2-2345-6789, 0800-123-456), and a leading + with a country code (+1 415 555 0100), with spaces or
// hyphens between the digits. A date (2026-12-22) or a 13-digit ISBN without hyphens (9789571234567) has none.
const phone = new RegExp([
  String.raw`(?<!\d)(?:\+?886[\s-]?|0)9\d{2}[\s-]?\d{3}[\s-]?\d{3}(?!\d)`,
  String.raw`(?<!\d)(?:\+?886[\s-]?\(?|\(?0)[2-8]\d{0,2}\)?[\s-]?\d{3,4}[\s-]?\d{3,4}(?!\d)`,
  String.raw`(?<![\w+])\+\d{1,3}[\s-]?\(?\d{1,4}\)?(?:[\s-]?\d){6,12}(?!\d)`,
].join('|'), 'u');
// Taiwan national ID (A123456789, 2nd digit 1 or 2), the new resident certificate (8 or 9) and the old one (A-D).
// The check digit is not verified on purpose: a mistyped number is still someone's number. ASCII only around it, so a
// number written right after Chinese text is still found.
const nationalId = /(?<![A-Za-z0-9])[A-Za-z][12ABCDabcd89]\d{8}(?!\d)/u;

/** Unseen characters: format characters (zero-width space, ZWJ, soft hyphen, BOM, direction marks) and the other
 *  default ignorable ones (combining grapheme joiner, variation selectors, Hangul fillers). A reader sees one phone
 *  number while a rule would see two pieces. */
const unseenChars = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
/**
 * Before any rule: unseen characters go, and full-width digits, letters and the full-width at sign become their plain
 * forms (NFKC), so neither can hide a shape. Removed before NFKC, so NFKC also composes what one kept apart; U+3164
 * and U+FFA0 (which NFKC turns into U+1160) are themselves ignorable, so they go here already. Removed again after
 * NFKC, in case a newer Unicode maps a visible character to an unseen one (none does in Node 26).
 */
const plain = (text: string) => text.replace(unseenChars, '').normalize('NFKC').replace(unseenChars, '');
/** For the memory comparison: no spaces, punctuation or symbols, lower case, so a name followed by a comma and
 *  the same name followed by a space match. */
const squash = (text: string) => plain(text).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');

/** True when `query` shares memoryOverlapMin characters in a row with any of `memory`. */
export function copiesMemory(query: string, memory: readonly string[]) {
  const chars = Array.from(squash(query));
  if (chars.length < memoryOverlapMin) return false;
  const notes = memory.map(squash).filter(note => Array.from(note).length >= memoryOverlapMin);
  for (let start = 0; start + memoryOverlapMin <= chars.length; start += 1) {
    const piece = chars.slice(start, start + memoryOverlapMin).join('');
    if (notes.some(note => note.includes(piece))) return true;
  }
  return false;
}

/**
 * Why a WebSearch call must not go out, or null when it may. `memory`: the bodies of the pinned notes and of every note
 * memory_search answered in this run. A key is found by the audit package's own rules (secret-mask.ts), not a copy.
 */
export function webSearchRefusalOf(toolInput: unknown, memory: readonly string[]): WebSearchRefusal | null {
  const query = toolInput !== null && typeof toolInput === 'object' ? (toolInput as { query?: unknown }).query : undefined;
  if (typeof query !== 'string') return 'invalid';
  if (query.length > queryLengthMax) return 'invalid';
  const text = plain(query);
  // After plain(): a query of unseen characters only is empty too.
  if (text.trim() === '') return 'invalid';
  if (masked(maskSecrets(text).counts)) return 'secret';
  if (email.test(text)) return 'email';
  if (nationalId.test(text)) return 'national_id';
  if (phone.test(text)) return 'phone';
  if (copiesMemory(query, memory)) return 'memory';
  return null;
}

const publicOnly = ' Search with public keywords only (no personal data, keys, or text from your memory notes), or answer'
  + ' without searching.';
/** What the model is told for each refusal (the gate's reason). Never echoes the query. */
export const webSearchRefusedText: Record<WebSearchRefusal, string> = {
  email: 'This search was not sent: the query contains an email address.' + publicOnly,
  phone: 'This search was not sent: the query contains a phone number.' + publicOnly,
  national_id: 'This search was not sent: the query contains an ID number.' + publicOnly,
  secret: 'This search was not sent: the query contains something that looks like a key or password.' + publicOnly,
  memory: 'This search was not sent: the query copies text from your memory notes.' + publicOnly,
  invalid: 'This search was not sent: the query is empty, not text, or longer than ' + String(queryLengthMax)
    + ' characters.' + publicOnly,
};

export const webSearchRefusedLabel = '網頁搜尋沒有送出（搜尋字不是公開關鍵字）';
