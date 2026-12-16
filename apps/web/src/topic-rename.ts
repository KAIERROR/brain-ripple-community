interface TopicLine { id: string; topic: string | null }

export function renamedFrom(lines: readonly TopicLine[], messageId: string, renamed: string, newest?: ReadonlySet<string>) {
  const own = lines.find(line => line.id === messageId);
  if (own) return own.topic !== null && own.topic !== renamed ? own.topic : undefined;
  if (!newest) return undefined;
  const other = lines.find(line => newest.has(line.id) && line.topic !== null && line.topic !== renamed);
  return other?.topic ?? undefined;
}

/** Whether the view already holds the opening message, so no page needs to be fetched to find the old name. */
export function holdsOpening(lines: readonly TopicLine[], messageId: string) {
  return lines.some(line => line.id === messageId);
}

export function renameLines<T extends TopicLine>(lines: readonly T[], old: string, renamed: string): T[] {
  return lines.map(line => line.topic === old ? { ...line, topic: renamed } : line);
}
