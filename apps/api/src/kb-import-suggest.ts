import type { KbImportReason } from '@brain-ripple/contracts/kb';
import type { DataLevel } from '@brain-ripple/contracts/policy';

/** Words that make a folder name look sensitive. The names of the files in a waiting folder are compared in the database
 *  with its own copy of this list (kb_sensitive_name_words), which only a migration changes; a test compares the two. */
export const sensitiveNameWords = ['薪資', '人事', '合約', '財報', '報價', '身分證', '存摺'] as const;

export const looksSensitive = (name: string) =>
  sensitiveNameWords.some((word) => name.toLowerCase().includes(word.toLowerCase()));

/** What the source says about who may read one group of documents. */
export interface SourceAudience { complete: boolean; ownerOnly: boolean; domains: readonly string[]; linkAnyone: boolean }

export interface FolderFacts {
  folder: string;
  /** Number of documents with a sensitive word in their path within the folder. The folder name is checked separately. */
  sensitiveNames: number;
  looksPersonal: boolean;
  /** One for every group of documents; null: the source gave no list for it. */
  audiences: readonly (SourceAudience | null)[];
}

function audienceReason(audience: SourceAudience | null): KbImportReason {
  if (!audience?.complete) return 'source_unreadable';
  if (audience.linkAnyone) return 'source_link';
  if (audience.domains.length > 0) return 'source_domain';
  return audience.ownerOnly ? 'source_owner_only' : 'source_few';
}

const reasonLevel: Readonly<Record<KbImportReason, 'internal' | 'confidential'>> = {
  sensitive_name: 'confidential', looks_personal: 'confidential', source_owner_only: 'confidential', source_few: 'confidential',
  source_unreadable: 'confidential', source_domain: 'internal', source_link: 'internal',
};

/** The level to suggest for a folder: the highest that any of the facts asks for, with the facts that ask for it. Never
 *  below internal, and confidential when nothing says otherwise. */
export function suggestLevel(facts: FolderFacts): { level: DataLevel; reasons: KbImportReason[] } {
  const found = new Set<KbImportReason>(facts.audiences.map(audienceReason));
  if (facts.sensitiveNames > 0 || looksSensitive(facts.folder)) found.add('sensitive_name');
  if (facts.looksPersonal) found.add('looks_personal');
  const level = found.size === 0 || [...found].some((reason) => reasonLevel[reason] === 'confidential')
    ? 'confidential' : 'internal';
  const order = Object.keys(reasonLevel) as KbImportReason[];
  return { level, reasons: order.filter((reason) => found.has(reason) && reasonLevel[reason] === level) };
}
