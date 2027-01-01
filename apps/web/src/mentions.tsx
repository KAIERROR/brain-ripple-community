import { mentionToken } from '@brain-ripple/contracts/chat';
import type { Member } from '@brain-ripple/contracts/chat';
import { useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';

import { numberFor, renewRefused } from './sent-once.ts';
import type { Numbered } from './sent-once.ts';

// Half-width "@" or the full-width "\uff20" that Chinese and Japanese IMEs type by default.
const atSigns = /[@\uff20]/;
// What may sit right before the @: whitespace, or CJK text and full-width punctuation ("請@產品經理").
// Latin letters and digits (either width) do not count, so "mail@bob" stays an address.
// \u3000-\u303f: CJK spaces and punctuation such as 、。「」; the \uff.. ranges: full-width punctuation such as ，（）！？：.
const beforeMention =
  /[\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff01-\uff0f\uff1a-\uff1f\uff3b-\uff40\uff5b-\uff65]/u;

// Whether an @ typed right after this character opens the mention menu.
export function mentionAllowedAfter(char: string) {
  return beforeMention.test(char);
}

// The "@query" being typed right before the caret, or null when the caret is not inside one.
// start points at the @ (either width), so inserting a token replaces it and no "\uff20" is left behind.
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const at = Math.max(before.lastIndexOf('@'), before.lastIndexOf('\uff20'));
  if (at < 0) return null;
  if (at > 0 && !beforeMention.test(before.charAt(at - 1))) return null;
  const query = before.slice(at + 1);
  if (query.length > 30 || /[\s[\]()]/.test(query) || atSigns.test(query)) return null;
  return { start: at, query };
}

// People the @ menu may offer: everyone but me, limited to `allowed` (a DM's or private channel's members) when given.
export function menuMembers(members: readonly Member[], me: string, allowed?: readonly string[]) {
  return members.filter(member => member.id !== me && (!allowed || allowed.includes(member.id)));
}

export function matchMembers(members: readonly Member[], query: string, limit = 8) {
  const needle = query.toLowerCase();
  return members.filter(member => member.name.toLowerCase().includes(needle)).slice(0, limit);
}

// Replaces "@query" with the contract token plus a trailing space; returns the new text and caret.
export function insertMention(text: string, start: number, caret: number, member: Pick<Member, 'id' | 'name'>) {
  const token = mentionToken(member) + ' ';
  return { text: text.slice(0, start) + token + text.slice(caret), caret: start + token.length };
}

// A person or an Agent, for showing the name only: whom a message notifies is the contract's mentionPattern, people alone.
const shownMention = /@\[([^\]\n]{1,80})\]\(((?:usr|agt)_[A-Za-z0-9_-]{1,64})\)/g;

// Renders a message body, turning mention tokens into highlighted names (mentions of me stand out more). Anything else
// stays as written: no links.
export function MessageBody({ body, me }: { body: string; me: string }) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of body.matchAll(shownMention)) {
    const [token, name = '', id = ''] = match;
    if (match.index > last) parts.push(body.slice(last, match.index));
    const agent = id.startsWith('agt_');
    parts.push(<span key={match.index} className={agent ? 'mention agent' : id === me ? 'mention me' : 'mention'}
      {...(agent ? { 'data-agent': id } : { 'data-user': id })}>@{name}</span>);
    last = match.index + token.length;
  }
  if (last < body.length) parts.push(body.slice(last));
  return <p className="body">{parts}</p>;
}

// Index of the first unread line, or -1 when nothing loaded is unread.
// Uses the read position when it is loaded; otherwise falls back to the server's unread count.
export function unreadDividerIndex(
  lines: readonly { id: string; author_id: string }[], lastReadId: string | null, unreadCount: number, me: string,
) {
  if (lastReadId) {
    const read = lines.findIndex(line => line.id === lastReadId);
    if (read >= 0) {
      const next = lines.findIndex((line, index) => index > read && line.author_id !== me);
      return next;
    }
  }
  if (unreadCount <= 0) return -1;
  const others = lines.map((line, index) => ({ line, index })).filter(({ line }) => line.author_id !== me);
  const first = others.at(-Math.min(unreadCount, others.length));
  return first ? first.index : -1;
}

// Unsent text per conversation ("channel:chn_…", "dm:dm_…", "staff", "agent:agt_…"), so switching conversations keeps it.
// Memory only, gone on reload: whether drafts may sit in plain text on the device (localStorage) is still being
// decided by security, so nothing is written to storage.
const drafts = new Map<string, string>();
// Long pastes listed as files on a message box that closed before they were sent, by the same key: its text alone.
const pastes = new Map<string, readonly string[]>();
// The number a message in a draft goes out with when it is sent again, by the same key, as long as its text is not touched.
const numbers = new Map<string, Numbered>();
const listeners = new Set<() => void>();
let owner: string | null = null;
// Bumped by every clear (sign-out, 401, another user): a send that started before must not write its text back.
let session = 0;
const changed = () => { for (const listener of listeners) listener(); };
export const channelDraftKey = (id: string, topic?: string) => 'channel:' + id + (topic ? ':' + topic : '');

export const draftStore = {
  get: (key: string) => drafts.get(key) ?? '',
  set: (key: string, text: string) => {
    if (text === (drafts.get(key) ?? '')) return;
    numbers.delete(key);
    if (text) drafts.set(key, text); else drafts.delete(key);
    changed();
  },
  // Only the message draft follows a channel topic. The separate topic-name draft stays under its own key.
  moveChannelMessage: (id: string, fromTopic: string, toTopic?: string) => {
    const from = channelDraftKey(id, fromTopic);
    const to = channelDraftKey(id, toTopic);
    const text = drafts.get(from);
    if (!text || drafts.has(to)) return;
    drafts.set(to, text);
    drafts.delete(from);
    const number = draftStore.takeNumber(from);
    if (number) draftStore.keepNumber(to, number);
    changed();
  },
  /** Changes when the drafts are cleared: what was typed or pasted before must not be written back. */
  session: () => session,
  keepPastes: (key: string, texts: readonly string[]) => {
    if (texts.length === 0) return;
    pastes.set(key, [...(pastes.get(key) ?? []), ...texts]);
    changed();
  },
  hasPastes: (key: string) => pastes.has(key),
  /** Hands them over: the box that takes them lists them again. */
  takePastes: (key: string) => {
    const texts = pastes.get(key) ?? [];
    pastes.delete(key);
    return texts;
  },
  /** For the text that is in the draft now: the next change to it drops the number. */
  keepNumber: (key: string, number: Numbered) => { numbers.set(key, number); },
  takeNumber: (key: string) => {
    const number = numbers.get(key);
    numbers.delete(key);
    return number;
  },
  // Every composer showing a conversation reads the store, so a remounted one shows what a send already cleared.
  subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  // Sign-out, 401, or another user / tenant: drafts never outlive the session that typed them.
  clear: () => { owner = null; session += 1; pastes.clear(); numbers.clear(); if (drafts.size > 0) { drafts.clear(); changed(); } },
  claim: (next: string) => { if (owner !== next) { draftStore.clear(); owner = next; } },
};

// The draft of one conversation as React state backed by draftStore.
export function useDraft(key: string): [string, (text: string) => void] {
  const read = () => draftStore.get(key);
  const text = useSyncExternalStore(draftStore.subscribe, read, read);
  return [text, (next: string) => { draftStore.set(key, next); }];
}

/** Call it later: whether the same person is still signed in. Ask before anything is written back into the drafts. */
export function sameSession() {
  const started = session;
  return () => started === session;
}

// Send with the draft already cleared, so a composer remounted mid-send (topic rename, switching away and back)
// cannot send the same text again. On failure the text comes back (ahead of anything typed meanwhile), or `putBack`
// says how it does.
export async function sendDraft(key: string, body: string, send: () => Promise<boolean>, putBack?: () => void) {
  draftStore.set(key, '');
  const same = sameSession();
  let ok = false;
  try {
    ok = await send();
  } finally {
    if (!ok && same()) {
      const typed = draftStore.get(key);
      if (putBack) putBack();
      else draftStore.set(key, typed && typed !== body ? body + '\n' + typed : body);
    }
  }
  return ok;
}

/** sendDraft for a message with a number: put back unchanged, it goes out with the same one, unless that was refused. */
export async function sendNumbered(key: string, body: string, message: object, send: (number: Numbered) => Promise<boolean>) {
  const number = numberFor(message, draftStore.takeNumber(key));
  const same = sameSession();
  let ok = false;
  try {
    ok = await sendDraft(key, body, () => send(number));
  } catch (problem) {
    renewRefused(number, problem);
    throw problem;
  } finally {
    if (!ok && same()) draftStore.keepNumber(key, number);
  }
  return ok;
}

// True while an input method (Chinese, Japanese, Korean IMEs) is still composing: Enter then confirms the
// candidate and must not send. keyCode 229 covers browsers (Safari, WebKit webviews) that leave isComposing false.
export function imeComposing(event: { nativeEvent: { isComposing?: boolean }; keyCode?: number }) {
  return Boolean(event.nativeEvent.isComposing) || event.keyCode === 229;
}
