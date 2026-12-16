
import type { Approval } from '@brain-ripple/contracts/a2a';

export type EditableField = 'subject' | 'body';

/** The fields the server lets the asker change on this card; empty (no 編輯 button) when it says nothing. */
export function editableFields(approval: Approval): EditableField[] {
  const value: unknown = (approval as { editable_fields?: unknown }).editable_fields;
  return Array.isArray(value) ? value.filter((field): field is EditableField => field === 'subject' || field === 'body') : [];
}

export interface EditableDraft {
  approval_id: string;
  /** null when the action has no subject (a chat message). */
  subject: string | null;
  body: string;
  /** What the person cannot change on the card: recipients, account, attachments, tool. */
  fixed: { label: string; value: string }[];
  /** The server's hash of the version on screen: a send against an older version is refused (409). */
  hash: string;
}

export interface ApprovalRevision {
  subject: string | null;
  body: string;
  base_hash: string;
}

/** What the card shows after an edited send: the original and the version that went out. */
export interface RevisedSend {
  approval_id: string;
  agent_id: string;
  action: string;
  original: { subject: string | null; body: string };
  sent: { subject: string | null; body: string };
  edited_at: string;
}

export const revisionBodyMax = 4000;
export const revisionSubjectMax = 200;
export const revisionHint = '送出就等於核准這一版，Agent 只會照這一版執行一次。';
export const fixedFieldsHint = '這些不能在卡上改；要改請拒絕，請 Agent 重擬。';
export const notEditableNotice = '這個動作不能在卡上編輯；要改請拒絕，請 Agent 重擬。';
export const revisionConflict = '這張卡已經變了（處理過、過期或內容更新），請重新整理再看一次。';

const linkPattern = /https?:\/\/[^\s<>"'）)。，、；：！？」』]+/giu;

/** Links in a text, as written (the comparison is exact, so a changed link counts as a new one). */
export function linksIn(text: string) {
  return new Set(text.match(linkPattern) ?? []);
}

/** Why the edited version cannot be sent yet, or null when it can. */
export function revisionProblem(draft: Pick<EditableDraft, 'subject' | 'body'>, subject: string | null, body: string) {
  if (body.trim() === '') return '內文不能空白。';
  if (draft.subject !== null && (subject ?? '').trim() === '') return '主旨不能空白。';
  if (body.length > revisionBodyMax) return `內文最多 ${String(revisionBodyMax)} 字。`;
  if ((subject ?? '').length > revisionSubjectMax) return `主旨最多 ${String(revisionSubjectMax)} 字。`;
  if (body === draft.body && (draft.subject === null || subject === draft.subject)) return '還沒有修改。';
  const before = new Set([...linksIn(draft.body), ...linksIn(draft.subject ?? '')]);
  const added = [...linksIn(body), ...linksIn(subject ?? '')].filter(link => !before.has(link));
  if (added.length > 0) return '修訂稿不能加入新的連結或附件；要加請拒絕，請 Agent 重擬。';
  return null;
}

export interface DiffLine { kind: 'same' | 'del' | 'ins'; text: string }

/**
 * A line diff (longest common subsequence), original first: removed lines before added ones at each change.
 * Bodies are at most 4000 characters, so the table stays small.
 */
export function diffLines(original: string, revised: string): DiffLine[] {
  const a = original.split('\n');
  const b = revised.split('\n');
  const rows = a.length + 1;
  const cols = b.length + 1;
  const table = new Array<number>(rows * cols).fill(0);
  const at = (i: number, j: number) => table[i * cols + j] ?? 0;
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i * cols + j] = a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push({ kind: 'same', text: a[i] ?? '' });
      i += 1;
      j += 1;
    } else if (j >= b.length || (i < a.length && at(i + 1, j) >= at(i, j + 1))) {
      out.push({ kind: 'del', text: a[i] ?? '' });
      i += 1;
    } else {
      out.push({ kind: 'ins', text: b[j] ?? '' });
      j += 1;
    }
  }
  return out;
}

/** The text a diff compares: the subject (when there is one) as its first line. */
export function diffText(version: { subject: string | null; body: string }) {
  return version.subject === null ? version.body : `主旨：${version.subject}\n${version.body}`;
}

/** A stable short hash of a version, for the preview only (the server uses its own keyed hash). */
export function previewHash(version: { subject: string | null; body: string }) {
  let hash = 0x811c9dc5;
  for (const char of JSON.stringify([version.subject, version.body])) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return 'v1-' + hash.toString(16).padStart(8, '0');
}
