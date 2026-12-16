import { z } from 'zod';

import { AgentId, ChannelId, DmId, DmMessageId, MessageId, UserId } from './ids.ts';

const timestamp = z.iso.datetime({ offset: true });

export const searchLimits = { query: 100, terms: 5, termMin: 2, page: 20, pageMax: 50, scan: 500, snippet: 40 } as const;

// Code points, so Chinese and emoji count as one character each and are never split.
const chars = (text: string) => Array.from(text);
const length = (text: string) => chars(text).length;

/** Whitespace-separated terms, de-duplicated case-insensitively, in the order typed. */
export function searchTerms(query: string): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const term of query.trim().split(/\s+/u)) {
    const key = term.toLowerCase();
    if (term && !seen.has(key)) {
      seen.add(key);
      terms.push(term);
    }
  }
  return terms;
}

/** Why a query cannot be searched, in the words shown to the person; null when it can. */
export function searchQueryProblem(query: string): string | null {
  const terms = searchTerms(query);
  if (terms.length === 0) return '請輸入要找的字。';
  if (terms.some((term) => length(term) < searchLimits.termMin)) return '每個關鍵字至少要兩個字。';
  if (terms.length > searchLimits.terms) return `最多 ${String(searchLimits.terms)} 個關鍵字。`;
  return null;
}

// Cursor: the last examined hit's time (microseconds, UTC, as the database keeps it) and id; opaque to clients.
export const searchCursor = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z\|(msg|dmm)_[A-Za-z0-9_-]{1,64}$/);
export function decodeSearchCursor(cursor: string) {
  const [at = '', id = ''] = cursor.split('|');
  return { at, id };
}

export const searchScope = z.enum(['all', 'channels', 'dms']);

export const messageSearchQuery = z.strictObject({
  q: z.string().trim().min(1).max(searchLimits.query).refine((q) => searchQueryProblem(q) === null),
  scope: searchScope.default('all'),
  channel_id: ChannelId.optional(),
  person_id: UserId.optional(),
  // from inclusive, to exclusive.
  from: timestamp.optional(),
  to: timestamp.optional(),
  cursor: searchCursor.optional(),
  limit: z.coerce.number().int().min(1).max(searchLimits.pageMax).default(searchLimits.page),
}).refine((query) => !(query.channel_id && query.scope === 'dms'), { message: 'channel_id searches channels only' })
  .refine((query) => !(query.from && query.to) || Date.parse(query.from) < Date.parse(query.to), { message: 'from must be before to' });
export type MessageSearchQuery = z.input<typeof messageSearchQuery>;

export const messageSearchHit = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('channel'), id: MessageId, channel_id: ChannelId, topic: z.string(), author_id: UserId,
    via_agent_id: AgentId.nullable(), created_at: timestamp, snippet: z.string(),
  }),
  z.object({
    kind: z.literal('dm'), id: DmMessageId, dm_id: DmId, author_id: UserId, created_at: timestamp, snippet: z.string(),
  }),
]);
export type MessageSearchHit = z.infer<typeof messageSearchHit>;

export const messageSearchResult = z.object({
  items: messageSearchHit.array(),
  next_cursor: searchCursor.nullable(),
  // Only on the first page (no cursor): hits within the first searchLimits.scan.
  total: z.number().int().min(0).nullable(),
  total_capped: z.boolean(),
});
export type MessageSearchResult = z.infer<typeof messageSearchResult>;

const lower = (text: string) => text.toLowerCase();

/** What the reader sees: mention tokens「@[名字](usr_…)」and「@[名字](agt_…)」shown as「@名字」. Search matches this. */
export const displayText = (body: string) => body.replace(/@\[([^\]\n]{1,80})\]\((?:usr|agt)_[A-Za-z0-9_-]{1,64}\)/g, '@$1');

/** True when every term appears in the text, case-insensitively. */
export const containsAll = (text: string, terms: readonly string[]) => terms.every((term) => lower(text).includes(lower(term)));

/**
 * About `radius` characters on each side of the first match of any term, on one line, with「…」where cut.
 * Works on code points so Chinese and emoji are never split.
 */
export function searchSnippet(text: string, terms: readonly string[], radius: number = searchLimits.snippet): string {
  const shown = chars(text.replace(/\s+/gu, ' ').trim());
  const flat = lower(shown.join(''));
  let first = -1;
  for (const term of terms) {
    const at = flat.indexOf(lower(term));
    if (at !== -1 && (first === -1 || at < first)) first = at;
  }
  // indexOf counts UTF-16 units; convert to a code point index.
  const start = first === -1 ? 0 : length(flat.slice(0, first));
  const from = Math.max(0, start - radius);
  const to = Math.min(shown.length, start + radius * 2);
  return (from > 0 ? '…' : '') + shown.slice(from, to).join('') + (to < shown.length ? '…' : '');
}

/** Split text into plain and matched parts for highlighting; longer terms win where they overlap. */
export function highlightParts(text: string, terms: readonly string[]): { text: string; match: boolean }[] {
  const wanted = [...new Set(terms.map(lower))].filter(Boolean).sort((a, b) => b.length - a.length);
  const flat = lower(text);
  const marks = new Array<boolean>(text.length).fill(false);
  for (const term of wanted) {
    for (let at = flat.indexOf(term); at !== -1; at = flat.indexOf(term, at + term.length)) {
      // toLowerCase can change length for a few characters; skip a match that would not line up.
      if (lower(text.slice(at, at + term.length)) === term) marks.fill(true, at, at + term.length);
    }
  }
  const parts: { text: string; match: boolean }[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const match = marks[index] ?? false;
    const last = parts.at(-1);
    if (last?.match === match) last.text += text.charAt(index);
    else parts.push({ text: text.charAt(index), match });
  }
  return parts;
}
