import { renamedFrom, renameLines } from './topic-rename.ts';

export interface Version {
  id: string;
  created_at: string;
  edited_at: string | null;
  topic: string | null;
  deleted_at?: string | null | undefined;
  // Also set alone, by the view of the core member who just removed the message (before the server's tombstone comes).
  deleted_by?: string | null | undefined;
}

export interface TopicRename { message_id: string; topic: string }

const removed = (line: Version) => Boolean(line.deleted_at) || Boolean(line.deleted_by);
const editedAt = (line: Version) => (line.edited_at === null ? 0 : Date.parse(line.edited_at)) || 0;
const order = (a: Version, b: Version) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id);

/**
 * Which of two copies of one message stays. A tombstone always does (nothing brings a removed message back); between
 * two that are not, the one edited later. Otherwise `incoming`, as before: the copy that came last.
 */
export function later<T extends Version>(held: T, incoming: T): T {
  if (removed(held) !== removed(incoming)) return removed(held) ? held : incoming;
  return editedAt(held) > editedAt(incoming) ? held : incoming;
}

/**
 * The line as the core member who just removed it sees it, before the server's tombstone comes: nothing of the message
 * is left, not its text, its files nor the objects it named with @.
 */
export const removedByAdmin = <T extends Version>(line: T) =>
  ({ ...line, body: '', mentions: [], files: [], refs: [], deleted_by: 'admin' as const });

/** `list` with `incoming` added, one copy of each message (see `later`), oldest first. */
export function merge<T extends Version>(list: readonly T[], incoming: readonly T[]): T[] {
  const byId = new Map(list.map(line => [line.id, line]));
  for (const line of incoming) {
    const held = byId.get(line.id);
    byId.set(line.id, held ? later(held, line) : line);
  }
  return [...byId.values()].sort(order);
}

export function missing<T extends Version>(held: readonly T[], page: readonly T[], more: boolean): T[] {
  const ids = new Set(page.map(line => line.id));
  const oldest = page[0];
  return held.filter(line => !ids.has(line.id) && (!more || (oldest !== undefined && line.created_at.localeCompare(oldest.created_at) > 0)));
}

/**
 * A topic's view after a reconnect: `undefined` when its lines are still under this name, else the name they have now
 * (`to: undefined` when they are further back than the channel's newest page, so nobody knows).
 * The server pages in the order messages were stored, `created_at` is when each was begun: of two people's messages at
 * the same moment, the one with the later time may be the last line before the page. So before the view gives up the
 * topic, `before` reads the page that comes before this one, under the same name. It is asked only when in doubt.
 */
export async function wentTo<T extends Version>(
  held: readonly T[], page: { items: readonly T[]; has_more: boolean }, topic: string,
  newest: () => Promise<readonly { id: string; topic: string }[]>,
  before: (id: string) => Promise<readonly { id: string }[]>,
): Promise<{ to: string | undefined } | undefined> {
  const left = missing(held, page.items, page.has_more);
  if (left.length === 0) return undefined;
  const ids = new Set(left.map(line => line.id));
  const found = (await newest()).find(item => ids.has(item.id));
  if (found) return found.topic === topic ? undefined : { to: found.topic };
  const oldest = page.items[0];
  if (page.has_more && oldest) {
    for (const item of await before(oldest.id)) ids.delete(item.id);
    if (ids.size === 0) return undefined;
  }
  return { to: undefined };
}

export function newestOnly<T extends Version>(held: readonly T[], page: readonly T[]): T[] {
  const ids = new Set(page.map(line => line.id));
  const newest = page.at(-1);
  return merge(held.filter(line => ids.has(line.id) || !newest || order(line, newest) > 0), page);
}

/** Whether `page` starts at the oldest line of `held`, or before it. */
export const reachesBack = <T extends Version>(page: readonly T[], held: readonly T[]) =>
  page[0] !== undefined && held[0] !== undefined && order(page[0], held[0]) <= 0;

/** `page` from the oldest line of `held` on: nothing comes in above what the reader has on screen. */
export const asFarAs = <T extends Version>(page: readonly T[], held: readonly T[]): T[] =>
  page.filter(line => held[0] === undefined || order(line, held[0]) >= 0);

/**
 * The changes that arrive while a page is being read (the first page, an older one, the catch-up after a reconnect),
 * kept until every read is over and put on each page as it comes back. Nothing is kept outside a read: then a change
 * to a message the view has not loaded is not its business, and a page asked for later already has it.
 */
export function lateChanges<T extends Version>() {
  let reads = 0;
  const changes = new Map<string, T>();
  const renames: TopicRename[] = [];
  const names: { old: string; topic: string }[] = [];
  return {
    /** A read starts. Call the answer when it is over, whether it came back or failed. */
    reading() {
      reads += 1;
      let over = false;
      return () => {
        if (over) return;
        over = true;
        reads -= 1;
        if (reads > 0) return;
        changes.clear();
        renames.length = 0;
        names.length = 0;
      };
    },
    /** An edited or removed message, as its event carries it. */
    changed(line: T) {
      if (reads === 0) return;
      const seen = changes.get(line.id);
      changes.set(line.id, seen ? later(seen, line) : line);
    },
    /** topic.renamed: the event has the new name only. */
    renamed(event: TopicRename) {
      if (reads > 0) renames.push({ message_id: event.message_id, topic: event.topic });
    },
    /** The view found the old name of a renamed topic among its lines: a page read before the rename still has it. */
    named(old: string, topic: string) {
      if (reads > 0) names.push({ old, topic });
    },
    /** For a page that just came back: what was seen so far, as of now (the list is put together later). */
    landing() {
      const seen = new Map(changes);
      const events = [...renames];
      const known = [...names];
      return {
        renames: events,
        settle: (lines: readonly T[]): T[] => {
          let next = [...lines];
          for (const name of known) next = renameLines(next, name.old, name.topic);
          for (const event of events) {
            const old = renamedFrom(next, event.message_id, event.topic);
            if (old) next = renameLines(next, old, event.topic);
          }
          return next.map(line => {
            const change = seen.get(line.id);
            return change ? { ...later(line, change), topic: line.topic } : line;
          });
        },
      };
    },
  };
}

