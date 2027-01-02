import { createHash } from 'node:crypto';
import { sql } from 'kysely';

import { cutOutsideKeys, partOutsideKeys } from '@brain-ripple/audit';
import { kbAnswerStyles } from '@brain-ripple/contracts/kb';
import { dataLevelRank } from '@brain-ripple/contracts/policy';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import { cutText } from '@brain-ripple/contracts/text';
import type { Authz } from './authz.ts';
import type { DbSession, DbTransaction } from './db.ts';
import { withoutExcludedDocs } from './ai-exclude.ts';
import { parseHeading } from './kb.ts';
import type { KbHeading } from './kb.ts';

/**
 * Who sees an answer besides the asker: documents every member of the result channel may read (in a public channel
 * only company-wide ones), and the highest level allowed there (the outer circle reads public channels: internal).
 */
export interface KbAudience { docs: Set<string> | null; maxLevel: DataLevel }
export const inAudience = (audience: KbAudience | null, doc: { id: string; data_level: DataLevel }) =>
  !audience || ((!audience.docs || audience.docs.has(doc.id)) && dataLevelRank[doc.data_level] <= dataLevelRank[audience.maxLevel]);

export interface KbRef {
  n: number; doc_id: string; anchor: string | null; title: string; section: string | null; level: DataLevel;
}
export interface KbHit { ref: KbRef; excerpt: string }

// Bigrams that say nothing about the subject: question words and politeness.
const stopGrams = new Set([
  '什麼', '怎麼', '如何', '為何', '為什', '請問', '請你', '幫我', '我們', '你們', '他們', '一下', '是否', '可以', '有沒',
  '沒有', '哪些', '哪裡', '多少', '告訴', '知道', '這個', '那個', '的是', '是什', '麼是', '有哪', '嗎？', '一個',
]);
const wordChar = /^[\p{L}\p{N}]{2}$/u;

/** Same pairs as SQL br_kb_bigrams (lower-cased, by code point), keeping letter and digit pairs only. */
export function questionGrams(question: string): string[] {
  const cleaned = question
    .replace(/@\[[^\]\n]{1,80}\]\((?:usr|agt)_[A-Za-z0-9_-]{1,64}\)/g, ' ')
    .replace(/\[交接\s+agt_[A-Za-z0-9_-]{1,64}\]/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .toLowerCase();
  const chars = Array.from(cleaned);
  const grams = new Set<string>();
  for (let index = 0; index + 1 < chars.length; index += 1) {
    const gram = chars[index] + chars[index + 1];
    if (wordChar.test(gram) && !stopGrams.has(gram)) grams.add(gram);
  }
  return [...grams].slice(0, 200);
}

interface Section { heading: KbHeading | null; text: string }

/** Splits a body at its headings, in the same order kb.ts parseDoc found them. */
export function sections(body: string, headings: KbHeading[]): Section[] {
  const out: Section[] = [];
  let current: Section = { heading: null, text: '' };
  let next = 0;
  for (const line of body.split(/\r?\n/)) {
    if (parseHeading(line) && next < headings.length) {
      if (current.text.trim() || current.heading) out.push(current);
      current = { heading: headings[next] ?? null, text: '' };
      next += 1;
    }
    current.text += line + '\n';
  }
  if (current.text.trim() || current.heading) out.push(current);
  return out;
}

const hits = (text: string, grams: string[]) => {
  const lowered = text.toLowerCase();
  return grams.filter((gram) => lowered.includes(gram)).length;
};

// An excerpt, a title or a section is cut outside the keys in it, so that a key is masked whole or left out.
function excerptOf(text: string, grams: string[], max: number, serverSecrets: readonly string[]) {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  const lowered = trimmed.toLowerCase();
  const first = Math.min(...grams.map((gram) => {
    const at = lowered.indexOf(gram);
    return at < 0 ? Number.MAX_SAFE_INTEGER : at;
  }));
  const start = first === Number.MAX_SAFE_INTEGER ? 0 : Math.max(0, first - Math.floor(max / 4));
  const { from, to } = partOutsideKeys(trimmed, start, max, { serverSecrets });
  return (from > 0 ? '…' : '') + trimmed.slice(from, to) + (to < trimmed.length ? '…' : '');
}

const clip = (text: string, max: number, serverSecrets: readonly string[]) =>
  (text.length > max ? cutOutsideKeys(text, max - 1, { serverSecrets }) + '…' : text);

export interface KbAnswerOptions { maxDocs?: number; excerptChars?: number; candidates?: number }

export class KbAnswer {
  private readonly maxDocs: number;
  private readonly excerptChars: number;
  private readonly candidates: number;
  private readonly authz: Pick<Authz, 'listReadableKbDocs'>;

  constructor(authz: Pick<Authz, 'listReadableKbDocs'>, options: KbAnswerOptions = {}) {
    this.authz = authz;
    this.maxDocs = options.maxDocs ?? 4;
    this.excerptChars = options.excerptChars ?? 1200;
    this.candidates = options.candidates ?? 20;
  }

  /**
   * Best-matching readable sections for the question, or [] (also when the permission service is down).
   * `serverSecrets`: the values that are never cut in two, with the token of the Bridge that claims (Orchestrator.exactSecrets).
   */
  async retrieve(tx: DbTransaction, session: DbSession, question: string, audience?: KbAudience | null,
    serverSecrets: readonly string[] = []): Promise<KbHit[]> {
    const grams = questionGrams(question);
    if (grams.length < 2) return [];
    let readable: string[];
    try {
      readable = await this.authz.listReadableKbDocs(session.tenantId, session.userId);
    } catch {
      return []; // fail closed
    }
    const docs = audience?.docs;
    if (docs) readable = readable.filter((id) => docs.has(id));
    readable = await withoutExcludedDocs(tx, session.tenantId, readable);
    if (readable.length === 0) return [];
    // Inside the asker's transaction: the kb_docs RLS rule (kb_read_app) applies the same check again.
    const rows = (await sql<{
      id: string; title: string; body: string; headings: KbHeading[]; data_level: DataLevel; score: number;
    }>`select id, title, body, headings, data_level,
        cardinality(array(select unnest(grams) intersect select unnest(${grams}::text[]))) as score
      from kb_docs where tenant_id = ${session.tenantId} and not archived and trashed_at is null and id = any(${readable}::text[])
        and grams && ${grams}::text[]
      order by score desc, updated_at desc, id limit ${this.candidates}`.execute(tx)).rows
      .filter((row) => !audience || dataLevelRank[row.data_level] <= dataLevelRank[audience.maxLevel]);
    const best = rows.at(0)?.score ?? 0;
    // Enough of the question must match: at least 2 pairs, a quarter of the question, half of the best doc.
    const floor = Math.max(2, Math.ceil(grams.length / 4), Math.ceil(best / 2));
    return rows.filter((row) => row.score >= floor).slice(0, this.maxDocs).map((row, index) => {
      const parts = sections(row.body, row.headings);
      let chosen = parts.at(0) ?? { heading: null, text: row.body };
      let chosenHits = -1;
      for (const part of parts) {
        const count = hits((part.heading?.text ?? '') + '\n' + part.text, grams);
        if (count > chosenHits) {
          chosen = part;
          chosenHits = count;
        }
      }
      const ref: KbRef = {
        n: index + 1, doc_id: row.id, anchor: chosen.heading?.anchor ?? null, title: clip(row.title, 80, serverSecrets),
        section: chosen.heading && chosen.heading.text !== row.title ? clip(chosen.heading.text, 60, serverSecrets) : null,
        level: row.data_level,
      };
      return { ref, excerpt: excerptOf(chosen.text, grams, this.excerptChars, serverSecrets) };
    });
  }

  /** Cited refs the asker can still read (RLS in the asker's transaction) and the audience may see, in citation order. */
  async stillReadable(tx: DbTransaction, session: DbSession, refs: KbRef[], audience: KbAudience | null = null): Promise<KbRef[]> {
    if (refs.length === 0) return [];
    let readable: Set<string>;
    try {
      readable = new Set(await this.authz.listReadableKbDocs(session.tenantId, session.userId));
    } catch {
      return []; // fail closed: no links rather than a link the asker may no longer open
    }
    const ids = await withoutExcludedDocs(tx, session.tenantId, refs.map((ref) => ref.doc_id).filter((id) => readable.has(id)));
    if (ids.length === 0) return [];
    const visible = new Set((await sql<{ id: string; data_level: DataLevel }>`select id, data_level from kb_docs
      where tenant_id = ${session.tenantId} and not archived and trashed_at is null and id = any(${ids}::text[])`.execute(tx)).rows
      .filter((row) => inAudience(audience, row)).map((row) => row.id));
    return refs.filter((ref) => visible.has(ref.doc_id));
  }
}

export const maxKbLevel = (refs: KbRef[]): DataLevel =>
  refs.reduce<DataLevel>((level, ref) => (dataLevelRank[ref.level] > dataLevelRank[level] ? ref.level : level), 'public');

export const kbLabel = (ref: KbRef) => ref.title + (ref.section ? ' › ' + ref.section : '');

/** Context text for one hit; the orchestrator wraps it as <data source="kb">. */
export const kbContextText = (hit: KbHit) => '[K' + String(hit.ref.n) + '] ' + kbLabel(hit.ref) + '\n' + hit.excerpt;

export const kbNotice = 'context 裡標了 [K1]、[K2] 這類編號的是公司知識庫的段落。回答用到哪一段，就在那句後面標上它的編號，例如 [K1]；'
  + '沒用到的不要標，也不要編造其他出處。知識庫沒有答案時直接說查不到。\n' + kbAnswerStyles;

export const kbNoHitNotice = '接工作時的自動比對沒有命中段落，這不代表知識庫沒有相關文件：有知識庫工具時先搜尋再回答。'
  + '查過仍沒有來源（或沒有工具可查）時，能不能對客戶承諾的問題請回答「查不到，不能承諾」，不要推測。';

export function citedNumbers(text: string): Set<number> {
  const cited = new Set<number>();
  for (const match of text.matchAll(/\[(K\d{1,2}(?:\s*[,，、]\s*K\d{1,2})*)\]/g)) {
    for (const part of match[1].matchAll(/K(\d{1,2})/g)) cited.add(Number(part[1]));
  }
  return cited;
}

// Link token the web renders as an in-app link (agent-text.tsx). Labels drop the characters that would end it.
const tokenLabel = (text: string) => text.replace(/[[\]|\n]/g, ' ');
export const kbToken = (ref: KbRef) =>
  '[[kb:' + ref.doc_id + (ref.anchor ? '#' + tokenLabel(ref.anchor) : '') + '|' + tokenLabel(kbLabel(ref)) + ']]';

/** Footer listing the cited sources; '' when the answer cites none of them. */
export function citationFooter(refs: KbRef[]): string {
  if (refs.length === 0) return '';
  return '\n\n來源：\n' + refs.map((ref) => '[K' + String(ref.n) + '] ' + kbToken(ref)).join('\n');
}

/** Appends the footer within a length cap, cutting the answer rather than the footer. */
export function withFooter(text: string, footer: string, cap: number): string {
  if (!footer) return cutText(text, cap);
  if (footer.length >= cap) return cutText(text, cap);
  return cutText(text, cap - footer.length) + footer;
}


/** The question as the audit keeps it: mention and handoff markup removed, one line, at most 200 characters. */
export function auditQuestion(words: string) {
  return cutText(words
    .replace(/@\[([^\]\n]{1,80})\]\((?:usr|agt)_[A-Za-z0-9_-]{1,64}\)/g, ' ')
    .replace(/\[交接\s+agt_[A-Za-z0-9_-]{1,64}\]/g, ' ')
    .replace(/\s+/g, ' ').trim(), 200)
    // Never half of a character cut at 200 (an emoji is two UTF-16 units).
    .replace(/[\uD800-\uDBFF]$/, '');
}

export function questionSha256(question: string) {
  return createHash('sha256').update(question.toLowerCase()).digest('hex');
}

export function liveCitationCount(text: string) {
  return new Set(Array.from(text.matchAll(/\[\[(kb|drive):([^\]|\n]{1,200})/g), (match) => match[1] + ':' + match[2])).size;
}

/**
 * Whether the answer as a whole says 查不到: in its opening words, or as the fixed phrase kbAnswerStyles asks for. The styles
 * also ask for 查不到 beside a single part ("資料夾：查不到"), so a colon, a table bar or a citation before it means a part.
 */
const wholeAnswerNotFound = (answer: string) =>
  answer.includes('查不到，不能承諾') || /^[^。！？!?\n：:|[]*查不到/.test(answer.trimStart());

export function knowledgeOutcome(input: { answer: string; resolvedClaimCitations: number; claimHits: number;
  liveRead: boolean }) {
  const citationCount = input.resolvedClaimCitations + liveCitationCount(input.answer);
  const notFound = input.answer.includes('查不到');
  return {
    knowledge: input.claimHits > 0 || input.liveRead || citationCount > 0 || notFound,
    hasSource: citationCount > 0 && !wholeAnswerNotFound(input.answer),
    citationCount,
  };
}
