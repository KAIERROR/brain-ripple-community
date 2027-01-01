/** The longest text an approval card holds: what an action does, and what a Computer Use step types. */
export const approvalDetailMax = 4000;

export const cutText = (text: string, max: number) => text.slice(0, Math.max(0, max)).replace(/[\uD800-\uDBFF]$/, '');

export function cutForSending(text: string, max: number) {
  if (text.length <= max) return text;
  if (max <= 0) return '';
  const kept = cutText(text, max - 1);
  let end = kept.length;
  while (end > 0 && /[!-~]/.test(kept[end - 1] ?? '')) end -= 1;
  const begin = kept.lastIndexOf('-----BEGIN');
  if (begin >= 0 && begin < end && !kept.includes('-----END', begin)) end = begin;
  return kept.slice(0, end) + '…';
}

/** UTF-8 byte length (contracts build without DOM or Node types, so no TextEncoder). */
export function utf8Length(text: string) {
  let length = 0;
  for (const character of text) {
    const point = character.codePointAt(0) ?? 0;
    length += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
  }
  return length;
}
