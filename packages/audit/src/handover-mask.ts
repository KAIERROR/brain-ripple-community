// Copyright (c) 2026 貝爾科技有限公司
// masks keys and tokens in what the server hands an Agent: the answers to a Bridge's claim and heartbeat.
// Every text is masked on its own, except the fields listed in handedOverAsIs.
import { exactOf, findSecrets, keyEnds, maskedText, maxScanChars, mergeSecretRanges } from './secret-mask.ts';
import type { ExactValue, MaskOptions, MaskResult, SecretRange, VisibleText } from './secret-mask.ts';

type Counts = MaskResult<unknown>['counts'];

/**
 * The only texts handed over as they are: ids the Bridge sends back, fixed choices, keys and proofs made for the Bridge,
 * and the approved actions, which it compares letter by letter. Field names joined by dots, `[]` for each entry of a list.
 * A field that is not here is masked.
 */
export const handedOverAsIs: ReadonlySet<string> = new Set([
  // heartbeat
  'cancel_task_ids[]',
  'desktop_public_key',
  'approvals[].task_id',
  'approvals[].decision',
  'approvals[].approval_id',
  'approvals[].scope',
  'approvals[].desktop_proof',
  'approvals[].reason',
  'level_raises[].task_id',
  'level_raises[].decision',
  'level_raises[].action_ceiling',
  'decisions[].task_id',
  'decisions[].card_id',
  'decisions[].option_id',
  'decisions[].outcome',
  'instructions[].task_id',
  'instructions[].id',
  'dispatch_updates[].task_id',
  'dispatch_updates[].kind',
  'dispatch_updates[].card_id',
  'dispatch_updates[].status',
  'dispatch_updates[].assignee.kind',
  'dispatch_updates[].assignee.id',
  'dispatch_updates[].return_code',
  'local_key',
  'local_key_off',
  // claim
  'task.task_id',
  'task.agent.id',
  'task.agent.model.engine',
  'task.agent.model.model',
  'task.agent.reasoning_effort',
  'task.agent.fallback_models[].engine',
  'task.agent.fallback_models[].model',
  'task.context[].ref',
  'task.action_level',
  'task.data_level',
  'task.allowed_accounts[]',
  'task.github[].source_id',
  'task.history[].role',
  'task.attachments[].id',
  'task.attachments[].mime_type',
  'task.approved_actions[].approval_id',
  'task.approved_actions[].action',
  'task.approved_actions[].detail',
  'task.dispatch_card.id',
  'task.dispatch_targets.items[].id',
  'task.dispatch_targets.items[].kind',
  'task.dispatched[].card_id',
  'task.dispatched[].status',
  'task.dispatched[].assignee.kind',
  'task.dispatched[].assignee.id',
  'task.dispatched[].return_code',
  'task.dispatch_parent.work_item_id',
  'task.local_key',
  'task.local_agent',
  'task.conversation_id',
  'task.memory.pinned[].id',
  'task.a2a.role',
  'task.a2a.agents[].id',
]);

/** What the server writes around other people's content in a prompt and in its context. */
const contentMarks = [
  '<data',
  '</data',
];
/** What the server writes around the skills, which follow the owner's own words in an Agent's settings. */
const skillMarks = [
  '<user_skills',
  '</user_skills',
  '<skill',
  '</skill',
  '<requested_skill',
  '</requested_skill',
];
const settingsPath = 'task.agent.system_prompt';
/** Where the server's own words can follow a private key, and the marks that show it. In other fields there are none. */
const marksOf: ReadonlyMap<string, readonly string[]> = new Map([
  ['task.prompt', contentMarks],
  ['task.context[].text', contentMarks],
  [settingsPath, skillMarks],
]);

/**
 * `find` gives the first place at or after `from`. Asked only from places in rising order: a place found before serves
 * until `from` is past it, and once there is none there is none later. So a text is read once, however many keys are in it.
 */
function forward<T extends { at: number }>(find: (from: number) => T | null) {
  let last: T | null | undefined;
  return (from: number) => {
    if (last === undefined || (last !== null && last.at < from)) last = find(from);
    return last;
  };
}

/**
 * Tells how far each private key is masked. With an end: through it. Without one, or with one only after the next line
 * that has a mark of the server: up to that line, so the server's own words stay; without a mark, to the end of the text.
 * In an Agent's settings a first line that no key follows is only mentioned, and that line alone is masked.
 * Ask in the order of `key.markerEnd`. Every place is one in `text`.
 */
function keyReach(text: string, visible: VisibleText, path: string) {
  const newline = forward((from) => {
    const at = text.indexOf('\n', from);
    return at < 0 ? null : { at };
  });
  const marks = marksOf.get(path);
  const mark = new RegExp(marks?.join('|') ?? '(?!)', 'g');
  const markedLine = forward((from) => {
    mark.lastIndex = from;
    const found = mark.exec(text);
    if (!found) return null;
    const end = text.indexOf('\n', found.index);
    // `from` is the start of a line, so this never goes back past it.
    return { at: text.lastIndexOf('\n', found.index) + 1, end: end < 0 ? text.length : end };
  });
  // The lines of a key: a long run of base64 with a letter or a digit in it. A row of `=` is a line people draw.
  const runs = /[A-Za-z0-9+/=]{20,}/g;
  const body = forward((from) => {
    for (let run = runs.exec(visible.text); run; run = runs.exec(visible.text)) {
      const at = visible.at(run.index);
      if (at >= from && /[A-Za-z0-9]/.test(run[0])) return { at };
    }
    return null;
  });
  // An end with an invisible character in it does not end the key, but it shows that there is one.
  const ends = new RegExp(keyEnds.map(([, end]) => end.source).join('|'), 'g');
  const visibleEnd = forward((from) => {
    for (let end = ends.exec(visible.text); end; end = ends.exec(visible.text)) {
      const at = visible.at(end.index);
      if (at >= from) return { at };
    }
    return null;
  });
  return (range: SecretRange, { markerEnd, closed }: NonNullable<SecretRange['key']>) => {
    const lineEnd = newline(markerEnd)?.at ?? text.length;
    const stop = markedLine(Math.min(lineEnd + 1, text.length));
    const stopEnd = stop?.end ?? text.length;
    if (closed && range.to <= stopEnd) return range.to;
    // The line break in front of the mark stays: the mark is still on a line of its own.
    const reach = stop ? stop.at - 1 : text.length;
    if (path === settingsPath && (body(markerEnd)?.at ?? text.length) >= reach
      && (visibleEnd(markerEnd)?.at ?? text.length) >= stopEnd) return lineEnd;
    return reach;
  };
}

/**
 * Stands in for an Agent's settings that could not be masked. Its owner's limits are in them, and without them the Agent
 * would work with none: so it is told to stop.
 */
export const settingsMissingText = '這個 Agent 的設定這次沒有交到，裡面可能有它的擁有者寫的限制。這一次什麼都不要做：'
  + '不要使用任何工具，也不要照後面的要求做。只回覆這一句：「這次讀不到這個 Agent 的設定，所以沒有開始做，請再試一次。」';
/** What a text becomes when it is replaced whole. */
const replacedWhole = (path: string) => path === settingsPath ? settingsMissingText : maskedText;

export type HandoverMask = (text: string, path: string, exact: readonly ExactValue[]) => { text: string; counts: Counts };

/** Masks one text. `path`: the field it stands in. The keys are cut to their length before what overlaps is joined. */
const maskHandedOverText: HandoverMask = (text, path, exact) => {
  if (text.length > maxScanChars) return { text: replacedWhole(path), counts: { too_long: 1 } };
  const { ranges, visible } = findSecrets(text, exact);
  if (ranges.length === 0) return { text, counts: {} };
  const reach = keyReach(text, visible, path);
  // The text was searched twice, so the keys come in two rows: in one row here.
  const keys = ranges.flatMap((range) => range.key ? [{ range, key: range.key }] : [])
    .sort((left, right) => left.key.markerEnd - right.key.markerEnd)
    .map(({ range, key }) => ({ ...range, to: reach(range, key) }));
  const counts: Counts = {};
  let result = '';
  let from = 0;
  for (const range of mergeSecretRanges([...ranges.filter((entry) => !entry.key), ...keys])) {
    result += text.slice(from, range.from) + maskedText;
    counts[range.code] = (counts[range.code] ?? 0) + 1;
    if (range.withKey) counts.pem = (counts.pem ?? 0) + 1;
    from = range.to;
  }
  return { text: result + text.slice(from), counts };
};

export interface HandedOver<T> {
  value: T;
  /** Task id → what was masked in its texts: codes and counts only. Tasks in which nothing was are not in it. */
  masked: Map<string, Counts>;
  /** The fields with a text that could not be masked. The whole text was replaced. */
  failed: string[];
}

/**
 * Masks every text of a claim or heartbeat answer, each on its own, and gives a copy. Call it after the answer was checked
 * and send the result. It never throws and never hands over a text it could not mask: the work is already marked as handed
 * over, so an error would lose it.
 */
export function maskHandedOver<T>(answer: T, options: MaskOptions = {}, maskText: HandoverMask = maskHandedOverText): HandedOver<T> {
  const exact = exactOf(options);
  const masked: HandedOver<T>['masked'] = new Map();
  const failed: string[] = [];
  const walk = (entry: unknown, path: string, taskId: string): unknown => {
    if (typeof entry === 'string') {
      if (handedOverAsIs.has(path)) return entry;
      try {
        const { text, counts } = maskText(entry, path, exact);
        const total = masked.get(taskId) ?? {};
        for (const [code, count] of Object.entries(counts) as [keyof Counts, number][]) total[code] = (total[code] ?? 0) + count;
        if (Object.keys(total).length > 0) masked.set(taskId, total);
        return text;
      } catch {
        failed.push(path);
        return replacedWhole(path);
      }
    }
    if (Array.isArray(entry)) return entry.map((inner) => walk(inner, path + '[]', taskId));
    if (entry === null || typeof entry !== 'object') return entry;
    const task = taskId || ('task_id' in entry && typeof entry.task_id === 'string' ? entry.task_id : '');
    return Object.fromEntries(Object.entries(entry).map(([key, inner]) => [key, walk(inner, path ? path + '.' + key : key, task)]));
  };
  return { value: walk(answer, '', '') as T, masked, failed };
}

