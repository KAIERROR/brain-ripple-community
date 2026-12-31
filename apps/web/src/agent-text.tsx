import type { ReactNode } from 'react';

import { safeLink } from './agent-mentions.ts';
import { OutsideLink } from './outside-link.tsx';

/** A mention, a page of the knowledge base, a file in Drive. */
export const marks = /@\[([^\]\n]{1,80})\]\(((?:usr|agt)_[A-Za-z0-9_-]{1,64})\)|\[\[kb:([A-Za-z0-9_-]{1,64})(?:#([^\]\n|]{1,200}))?\|([^\]\n]{1,200})\]\]|\[\[drive:([A-Za-z0-9_-]{1,200})\|([^\]\n]{1,200})\]\]/;
/** What is not plain text: those, and a link. */
export const tokens = new RegExp(marks.source + String.raw`|https:\/\/[^\s<>"'）)\]]+`, 'g');

/** The words, with what is not plain text drawn as what it is. */
export function agentPieces(text: string, me?: string): ReactNode[] {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(tokens)) {
    const [token, name, id, docId, anchor, label, driveId, driveLabel] = match;
    if (match.index > last) parts.push(text.slice(last, match.index));
    if (name !== undefined && id !== undefined) {
      const agent = id.startsWith('agt_');
      parts.push(<span key={match.index} className={'mention' + (agent ? ' agent' : '') + (id === me ? ' me' : '')}
        {...(agent ? { 'data-agent': id } : { 'data-user': id })}>@{name}</span>);
    } else if (driveId !== undefined && driveLabel !== undefined) {
      const href = 'https://drive.google.com/open?id=' + encodeURIComponent(driveId);
      parts.push(<OutsideLink key={match.index} className="drive-link" href={href} label={driveLabel} />);
    } else if (docId !== undefined && label !== undefined) {
      const href = '#/kb-doc/' + encodeURIComponent(docId) + (anchor ? '/' + encodeURIComponent(anchor) : '');
      parts.push(<a key={match.index} className="kb-link" href={href}>{label}</a>);
    } else {
      const href = safeLink(token);
      parts.push(href
        ? <a key={match.index} href={href} target="_blank" rel="noopener noreferrer nofollow">{token}</a>
        : token);
    }
    last = match.index + token.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

export function AgentText({ text, me, className = 'body' }: { text: string; me?: string | undefined; className?: string }) {
  return <p className={className}>{agentPieces(text, me)}</p>;
}
