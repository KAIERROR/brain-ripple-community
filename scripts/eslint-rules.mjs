// Mistakes that came up more than once, written as ESLint rules; each message says how to fix it.
// eslint.config.js and scripts/eslint-rules.test.mjs both read this file, so rules and tests cannot drift apart.

import typescript from 'typescript';

/** Tests, mocks and e2e are not production code. */
const notProduction = ['**/*.test.*', '**/*.spec.*', '**/e2e/**', '**/test/**', '**/mock-*'];

const levels = '/^(public|internal|confidential|secret)$/';
const levelKey = String.raw`/^(dataLevel|data_level)$/`;
const levelProperty = `:matches(Property[key.name=${levelKey}], Property[key.value=${levelKey}])`;
const dataLevel = {
  // The value itself, or the value with `as const` / `satisfies`.
  selector: [`${levelProperty} > Literal.value[value=${levels}]`, `${levelProperty} > TSAsExpression.value > Literal[value=${levels}]`,
    `${levelProperty} > TSSatisfiesExpression.value > Literal[value=${levels}]`].join(', '),
  message: '不要寫死資料等級：請用 dataLevelFor(input.dataLevel ?? defaultDataLevel(position), references, level) 算出來'
    + '（見 apps/api/src/orchestration.ts），讓來源和職位的等級都算進去。',
};

const runners = '/^(spawn|spawnSync|execFile|execFileSync|exec|execSync|capture|execPath|spawnPath)$/';
const methods = '/^(spawn|spawnSync|execFile|execFileSync|execSync|execPath|spawnPath)$/';
const byName = (callee, names) => [
  `CallExpression[${callee}=${names}][arguments.0.type='Literal'][arguments.0.value=/^[^/]/]`,
  `CallExpression[${callee}=${names}][arguments.0.type='TemplateLiteral'][arguments.0.expressions.length=0]`,
];
const pathExec = [...byName('callee.name', runners), ...byName('callee.property.name', methods)].map((selector) => ({
  selector,
  message: '不要用名字執行程式：那會跑 PATH 上第一個同名程式，別人可以在 PATH 前面放一個假的。'
    + '請用 apps/bridge/src/exec.ts 的 finder(名稱) 找一次絕對的真實路徑，再用 execPath／spawnPath 執行，或用 App 內附的版本。',
}));

const todo = /\b(TODO|FIXME|XXX|HACK)\b|暫時(先|這樣|跳過|關掉|停用|寫死|不處理|不管|拿掉|註解)|之後再/;
// Each row converter and the mask its result must go through before it leaves the API (task-timeline.ts).
const masks = { toTask: 'maskTasks', toApproval: 'maskApprovals', toStaffMessage: 'maskStaffMessages' };
const calleeName = (callee) => callee.type === 'Identifier' ? callee.name
  : callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier' ? callee.property.name : null;
// The Authz questions (apps/api/src/authz.ts). Each rejects with AuthzUnavailable when OpenFGA cannot answer.
const authzQuestions = new Set(['checkTenant', 'canJoinPublic', 'useLevel', 'listUsableAgents', 'canReadKbDoc', 'listReadableKbDocs',
  'checkAgentTenant', 'agentUseLevel', 'agentPosition', 'previewKbReaders']);
// Each runs its callback inside one transaction on one pooled connection: db.ts, kb.ts (withKb, withKbSync),
// realtime.ts asRecipient, and run(session, fn) / o.run(session, fn) (Orchestrator.run and each route file's own run,
// withSession underneath). db.transaction().execute(cb) is matched on its own.
const transactions = new Set(['withSession', 'withSystemTenant', 'withSessionReadOnly', 'withKb', 'withKbSync', 'asRecipient']);
const isRun = (node) => calleeName(node.callee) === 'run' && node.arguments.length === 2;
const wrappedQuestions = new Set(['levelOf', 'confirmedLevelOf']);
const syncQuestions = new Set(['check', 'require', 'agentHolds', 'agentUses', 'positionMatches']);
const isSync = (node) => (node.type === 'Identifier' && node.name === 'sync')
  || (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier' && node.property.name === 'sync');
const waits = new Set(['setTimeout', 'sleep', 'delay', 'setTimeoutPromise']);
const failClosed = {
  // AI 取材：權限服務故障時這次不帶知識庫文件，不讓模型讀到看不到的文件。
  'apps/api/src/extractors.ts': { extract: ['listReadableKbDocs', 'checkTenant'] },
  // AI 回答：故障時不引用文件、不附連結（retrieve、stillReadable）。
  'apps/api/src/kb-answer.ts': { retrieve: ['listReadableKbDocs'], stillReadable: ['listReadableKbDocs'] },
  'apps/api/src/agents.ts': { teamLevels: ['listUsableAgents'], levelOf: ['confirmedLevelOf'] },
  'apps/api/src/schedules.ts': { ownerStanding: ['check', 'confirmedLevelOf'], dispatch: ['levelOf'] },
};
/** The name of the function `node` is in: a declaration, a method, or a function stored under a name. */
function enclosingName(node) {
  for (let up = node.parent; up; up = up.parent) {
    if (!/Function/.test(up.type)) continue;
    if (up.id) return up.id.name;
    const holder = up.parent;
    if ((holder.type === 'MethodDefinition' || holder.type === 'Property') && holder.key.type === 'Identifier') return holder.key.name;
    if (holder.type === 'VariableDeclarator' && holder.id.type === 'Identifier') return holder.id.name;
    return null;
  }
  return null;
}
const isAuthzQuestion = (node) => {
  if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return false;
  const asked = node.callee.property.name;
  return authzQuestions.has(asked) || wrappedQuestions.has(asked) || (syncQuestions.has(asked) && isSync(node.callee.object));
};
/** Every node under `node`, not entering nested functions when `functions` is false. */
function* below(node, functions = true) {
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent') continue;
    for (const child of Array.isArray(value) ? value : [value]) {
      if (!child || typeof child.type !== 'string') continue;
      yield child;
      if (functions || !/Function/.test(child.type)) yield* below(child, functions);
    }
  }
}
const unavailableCode = /^(authz_)?unavailable$/i;
function unavailable(node) {
  for (let part = node; part && (part.type === 'NewExpression' || part.type === 'CallExpression');
    part = part.callee.type === 'MemberExpression' ? part.callee.object : null) {
    if (part.callee.type === 'Identifier' && part.callee.name === 'AuthzUnavailable') return true;
    if (part.arguments.some((argument) => argument.type === 'Literal'
      && (argument.value === 503 || (typeof argument.value === 'string' && unavailableCode.test(argument.value))))) return true;
  }
  return false;
}
const isParam = (node, param) => !!param && node?.type === 'Identifier' && node.name === param;
/** `throw error` with the caught error, as is. */
const rethrows = (node, param) => node?.type === 'ThrowStatement' && isParam(node.argument, param);
/** `if (error instanceof AuthzUnavailable) throw error;` (block or not). */
function rethrowsOutage(statement, param) {
  if (statement?.type !== 'IfStatement' || statement.alternate) return false;
  const test = statement.test;
  const then = statement.consequent.type === 'BlockStatement' && statement.consequent.body.length === 1 ? statement.consequent.body[0] : statement.consequent;
  return test.type === 'BinaryExpression' && test.operator === 'instanceof' && isParam(test.left, param)
    && test.right.type === 'Identifier' && test.right.name === 'AuthzUnavailable' && rethrows(then, param);
}
function letsOutageOut(body, param) {
  if (body.type !== 'BlockStatement') return unavailable(body);
  if (rethrowsOutage(body.body[0], param)) return true;
  const exits = [...below(body, false)].filter((node) => node.type === 'ReturnStatement' || node.type === 'ThrowStatement');
  const last = body.body.at(-1);
  return exits.length > 0 && (last?.type === 'ReturnStatement' || last?.type === 'ThrowStatement')
    && exits.every((node) => rethrows(node, param) || unavailable(node.argument));
}
const paramName = (param) => param?.type === 'Identifier' ? param.name : null;
// Rule 5: a string cut to a length cap. Small cuts (an id, a hex digest, a 60-character topic) and cuts at a found
// position (path.slice(0, path.indexOf('/'))) are left alone; arrays are told apart by type (typed linting).
const cutMethods = new Set(['slice', 'substring', 'substr']);
// A cap named as one: max, cap, githubMaxChars, webhookDataLimit, MAX_TEXT. Not escape or capture.
const capName = /(^(max|limit|cap)|Max|Limit|Cap)(?![a-z])|^[A-Z_]*(MAX|LIMIT|CAP)(_|$)/;
const isCap = (node) => node.type === 'Identifier' ? capName.test(node.name)
  : node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier' && capName.test(node.property.name);
const isLengthCap = (node) => (node.type === 'Literal' && typeof node.value === 'number' && node.value >= 100) || isCap(node)
  || (node.type === 'BinaryExpression' && (node.operator === '-' || node.operator === '+') && isLengthCap(node.left))
  || (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed
    && node.callee.object.type === 'Identifier' && node.callee.object.name === 'Math'
    && node.callee.property.type === 'Identifier' && ['min', 'max'].includes(node.callee.property.name)
    && node.arguments.some(isLengthCap));
/** 'string' when every part of the type is a string, 'maybe' when null or undefined is the only other part (a?.slice). */
function stringKind(type) {
  const parts = type.isUnion() ? type.types : [type];
  const { StringLike, Null, Undefined } = typescript.TypeFlags;
  if (parts.every((part) => part.flags & StringLike)) return 'string';
  return parts.some((part) => part.flags & StringLike) && parts.every((part) => part.flags & (StringLike | Null | Undefined))
    ? 'maybe' : null;
}

const summaryTable = 'agent_summary_details';
const summaryKeys = new Set(['tenant_id', 'message_id', 'agent_id', 'task_id']);
// Fragments made in another file, by the name they are exported under (chat.ts). The test checks the copy against chat.ts.
export const summaryFragments = {
  channelMessageSource: 'messages m left join agent_summary_details s on s.tenant_id = m.tenant_id and s.message_id = m.id',
  messageColumns: 's.body as agent_summary_body',
};
// An interpolation the rule cannot read: in a select list it may be any column, so it counts as one (fail closed).
const unknownPart = '\u0000';
// An unknown part right after a comparison, any( or in(: a value (built from unknownPart, so no control character in a regex).
const parameterPart = new RegExp(String.raw`(=|<>|!=|<=|>=|<|>|\bany\s*\(|\bin\s*\()\s*` + unknownPart, 'g');
const sqlWords = new Set(['on', 'using', 'where', 'join', 'left', 'right', 'inner', 'full', 'cross', 'natural', 'group',
  'order', 'limit', 'union', 'as', 'lateral', 'window', 'having', 'offset', 'for', 'returning', 'and', 'or', 'from',
  'select', 'set', 'values', 'except', 'intersect', 'fetch']);
// The words that start a clause: the last one before a table name says whether the name is read in a from list.
const clauseWords = /\b(select|from|join|where|on|using|group|order|having|window|limit|offset|union|except|intersect|returning|set|values|into|with|update|delete|insert|only|lateral|table)\b/g;
const fromEnds = /\b(where|group|order|having|window|limit|offset|union|except|intersect|returning|for|fetch)\b/g;
const allowSummary = /^\s*br-allow-summary-details:(.*)$/;

/** The SQL text of a tagged template, with fragments it names expanded (same file, or summaryFragments). */
function sqlText(context, node, seen = new Set()) {
  if (seen.has(node)) return unknownPart;
  seen.add(node);
  const { quasis, expressions } = node.quasi;
  let text = '';
  quasis.forEach((quasi, index) => {
    text += quasi.value.cooked ?? quasi.value.raw;
    const part = expressions[index];
    if (part) text += ' ' + partText(context, part, seen) + ' ';
  });
  // seen holds the fragments being expanded, not all expanded ones: a fragment used twice is read twice.
  seen.delete(node);
  return text;
}

function partText(context, part, seen) {
  if (part.type === 'TaggedTemplateExpression') return sqlText(context, part, seen);
  if (['TSAsExpression', 'TSNonNullExpression', 'TSSatisfiesExpression', 'TSTypeAssertion'].includes(part.type)) {
    return partText(context, part.expression, seen);
  }
  if (part.type === 'ConditionalExpression') return partText(context, part.consequent, seen) + ' ' + partText(context, part.alternate, seen);
  if (part.type === 'LogicalExpression') {
    return (part.operator === '&&' ? '' : partText(context, part.left, seen) + ' ') + partText(context, part.right, seen);
  }
  let name = part.type === 'Identifier' ? part.name
    : part.type === 'MemberExpression' && !part.computed && part.property.type === 'Identifier' ? part.property.name : null;
  if (part.type === 'Identifier') {
    let scope = context.sourceCode.getScope(part);
    for (; scope; scope = scope.upper) {
      const variable = scope.set.get(part.name);
      if (!variable) continue;
      const def = variable.defs.at(-1);
      if (def?.type === 'Variable' && def.node.init && def.parent.kind === 'const') {
        if (seen.has(def.node)) return unknownPart;
        seen.add(def.node);
        const text = partText(context, def.node.init, seen);
        seen.delete(def.node);
        return text;
      }
      if (def?.type === 'ImportBinding' && def.node.type === 'ImportSpecifier') {
        name = def.node.imported.type === 'Identifier' ? def.node.imported.name : def.node.imported.value;
      }
      break;
    }
  }
  return name && Object.hasOwn(summaryFragments, name) ? summaryFragments[name] : unknownPart;
}

/** Each character's parenthesis depth. */
function depths(text) {
  const depth = [];
  let level = 0;
  for (const char of text) {
    if (char === ')') level = Math.max(0, level - 1);
    depth.push(level);
    if (char === '(') level++;
  }
  return depth;
}

/** Where the parenthesis group around `index` starts and ends (the whole text at depth 0). */
function group(depth, index) {
  let start = index, end = index;
  while (start > 0 && depth[start - 1] >= depth[index]) start--;
  while (end < depth.length && depth[end] >= depth[index]) end++;
  return [start, end];
}

/** The last match of `words` at the depth of `index`, in its group before it. */
function lastWordBefore(lower, depth, index, words) {
  const [start] = group(depth, index);
  let found = null;
  for (const word of lower.slice(0, index).matchAll(words)) if (word.index >= start && depth[word.index] === depth[index]) found = word;
  return found;
}

/** Whether a from list holds a part the rule cannot read. */
function fromReadsUnknown(lower, depth) {
  for (const from of lower.matchAll(/\bfrom\b/g)) {
    const level = depth[from.index], [, end] = group(depth, from.index);
    let stop = end;
    for (const word of lower.slice(from.index, end).matchAll(fromEnds)) {
      if (depth[from.index + word.index] === level) { stop = from.index + word.index; break; }
    }
    const clause = lower.slice(from.index, stop).replace(parameterPart, '$1 v');
    if (clause.includes(unknownPart)) return true;
  }
  return false;
}

/**
 * Whether a select reads a body column (chat.ts's column list holds one) with no from of its own while a part the rule
 * cannot read follows at its level: the whole from list is handed in, as in select ${messageColumns} ${tail()}.
 */
function tailReadsUnknown(lower, depth) {
  for (const select of lower.matchAll(/\bselect\b/g)) {
    const level = depth[select.index];
    let [, stop] = group(depth, select.index);
    for (const word of lower.slice(select.index, stop).matchAll(/\b(union|except|intersect)\b/g)) {
      if (depth[select.index + word.index] === level) { stop = select.index + word.index; break; }
    }
    const rest = lower.slice(select.index, stop);
    if ([...rest.matchAll(/\bfrom\b/g)].some((from) => depth[select.index + from.index] === level)) continue;
    const body = /(?<![\w"])body\b/.exec(rest);
    if (!body) continue;
    for (let at = rest.indexOf(unknownPart, body.index); at >= 0; at = rest.indexOf(unknownPart, at + 1)) {
      if (depth[select.index + at] === level) return true;
    }
  }
  return false;
}

function headIsUnknown(lower, depth) {
  for (const from of lower.matchAll(/\bfrom\b/g)) {
    const level = depth[from.index], [start] = group(depth, from.index);
    const before = lower.slice(start, from.index);
    let last = null;
    for (const word of before.matchAll(/\b(select|delete|union|except|intersect)\b/g)) if (depth[start + word.index] === level) last = word;
    const values = new Set([...before.matchAll(parameterPart)].map((value) => value.index + value[0].length - 1));
    for (let at = before.indexOf(unknownPart, last ? last.index : 0); at >= 0; at = before.indexOf(unknownPart, at + 1)) {
      if (depth[start + at] === level && !values.has(at)) return true;
    }
  }
  return false;
}

function starRead(lower, depth, names) {
  for (const select of lower.matchAll(/\bselect\b/g)) {
    const level = depth[select.index], [, end] = group(depth, select.index);
    let from = -1;
    for (const word of lower.slice(select.index, end).matchAll(/\bfrom\b/g)) {
      if (depth[select.index + word.index] === level) { from = select.index + word.index; break; }
    }
    if (from < 0) continue;
    const star = [...lower.slice(select.index, from).matchAll(/\*/g)]
      .some((match) => depth[select.index + match.index] === level && !/\.\s*$/.test(lower.slice(select.index, select.index + match.index)));
    if (!star) continue;
    let stop = end;
    for (const word of lower.slice(from, end).matchAll(fromEnds)) {
      if (depth[from + word.index] === level) { stop = from + word.index; break; }
    }
    if (names.some((name) => name.index > from && name.index < stop && depth[name.index] === level)) return true;
  }
  return false;
}

/** What a query that names agent_summary_details takes beyond its keys, or null when it takes nothing more. */
function summaryUse(text) {
  const lower = text.toLowerCase().replace(/"([a-z_][a-z0-9_]*)"/g, '$1');
  const names = [...lower.matchAll(new RegExp(String.raw`\b${summaryTable}\b`, 'g'))];
  const depth = depths(lower);
  if (names.length === 0) {
    for (let at = lower.indexOf(summaryFragments.messageColumns); at >= 0; at = lower.indexOf(summaryFragments.messageColumns, at + 1)) {
      const [, end] = group(depth, at);
      if ([...lower.slice(at, end).matchAll(/\bfrom\b/g)].some((from) => depth[at + from.index] === depth[at])) return 'messageColumns（含詳情欄位）';
    }
    if (/(?<![\w"])body\b/.test(lower) && fromReadsUnknown(lower, depth)) return 'body（來源看不出是哪張表）';
    if (tailReadsUnknown(lower, depth)) return 'body（整段 from 是傳進來的，看不出來源）';
    return null;
  }
  const inserts = [], aliases = new Set(), named = new Set();
  for (const name of names) {
    const before = lower.slice(0, name.index), after = lower.slice(name.index + summaryTable.length);
    // agent_summary_details.column: a key column, or a use.
    const qualified = /^\s*\.\s*("?)(\*|[a-z_][a-z0-9_]*)\1/.exec(after);
    if (qualified && !/[".]\s*$/.test(before)) {
      if (summaryKeys.has(qualified[2])) continue;
      return summaryTable + '.' + qualified[2];
    }
    if (/\binsert\s+into\s+$/.test(before)) { inserts.push(name); continue; }
    // A read in a from list: right after from, join or a comma, in a from clause, written plainly.
    const clause = lastWordBefore(lower, depth, name.index, clauseWords)?.[1];
    if (/(?:\bfrom|\bjoin|,)\s*$/.test(before) && (clause === 'from' || clause === 'join')) {
      // Only an alias, a comma, a closing parenthesis or the end may follow (agent_summary_details* s is not a read the
      // rule knows).
      if (!/^(?:\s*$|\s*[,)]|\s+[a-z_])/.test(after)) return '認不出的寫法：' + lower.slice(name.index, name.index + summaryTable.length + 3);
      const alias = /^\s+(?:as\s+)?([a-z_][a-z0-9_]*)/.exec(after);
      if (alias && !sqlWords.has(alias[1])) {
        aliases.add(alias[1]);
        named.add(name.index + summaryTable.length + alias[0].length);
      } else {
        aliases.add(summaryTable);
        named.add(name.index + summaryTable.length);
      }
      continue;
    }
    return '認不出的寫法：' + lower.slice(Math.max(0, name.index - 20), name.index + summaryTable.length).replace(/\s+/g, ' ').trim();
  }
  // returning hands rows back, whatever the statement: not provably keys only.
  if (/\breturning\b/.test(lower)) return 'returning';
  // A plain insert writes a detail and reads nothing back.
  if (inserts.length > 0 && aliases.size === 0) return null;
  for (const alias of aliases) {
    for (const use of lower.matchAll(new RegExp(String.raw`(?<![\w."])${alias}\b(\s*\.\s*("?)(\*|[a-z_][a-z0-9_]*)\2)?`, 'g'))) {
      if (!use[1] && named.has(use.index + use[0].length)) continue;
      if (!use[1] && alias === summaryTable) continue;
      const column = use[3];
      if (column && summaryKeys.has(column)) continue;
      return column ? alias + '.' + column : alias + '（整列）';
    }
  }
  if (/(?<![\w."])"?body\b/.test(lower)) return 'body（沒寫是哪張表的）';
  if (starRead(lower, depth, names)) return 'select *';
  // A part the rule cannot read inside a select list (before its from).
  for (const list of lower.matchAll(/\bselect\b([\s\S]*?)\bfrom\b/g)) if (list[1].includes(unknownPart)) return '看不出的欄位';
  if (headIsUnknown(lower, depth)) return '看不出的欄位';
  return null;
}

// br/local-marks: a task has two marks of what it had from the asker's own computer (apps/api/src/local-scope.ts):
// local_touched, it used files there, and local_notes_read, it was given words of a run that did (a note, an earlier
// message, a card). A decision on the first alone lets work with the second through, so such decisions are made in
// local-scope.ts, which says for each what it does with both; that file is not checked.
// Elsewhere a read of local_touched passes only where it is carried on as a value (an object property's value, the right
// side of `x.local_touched = …`, a value in a template or SQL text), where it is decided on together with local_notes_read
// of the same object and both count alike (as touchedLocal does), or where it records the mark. Any other place is
// reported, so a way of writing it this rule does not know is reported too.
// The column named by a string in a call (kysely's `.where('local_touched', …)`) is reported unless a call around it, in the
// same function, has a string naming local_notes_read in its arguments too; a select list only carries it on. How the two
// are joined there (`or`, `and`) is not read.
// Not seen: SQL text (`where not local_touched`), and the mark carried under another name ({ local: task.local_touched })
// and decided on there; tables-agent and the dispatch steps take both marks that way and read both.
const filesOnlyRefusal = 'localTouchedRefusal';
const markNames = new Set(['local_touched', 'local_notes_read']);
/** The name a key is written with: `name`, 'name', `name` in backquotes; else null. */
const keyName = (key, computed) => !computed && key.type === 'Identifier' ? key.name
  : key.type === 'Literal' && typeof key.value === 'string' ? key.value
  : computed && key.type === 'TemplateLiteral' && key.expressions.length === 0 ? key.quasis[0].value.cooked : null;
/** The property name of `node.name`, `node['name']` or node[`name`], else null. */
const memberName = (node) => node.type === 'MemberExpression' ? keyName(node.property, node.computed) : null;
const sameYesNo = new Set(['LogicalExpression', 'ChainExpression', 'TSNonNullExpression', 'TSAsExpression', 'TSSatisfiesExpression']);
/** The largest expression around `node` that is still read as the same yes or no: !, ??, ||, &&, ===, ?., `as`, a ?: branch. */
function yesNo(node) {
  let at = node;
  for (let up = at.parent; up; at = up, up = up.parent) {
    if (sameYesNo.has(up.type) || (up.type === 'UnaryExpression' && up.operator === '!')
      || (up.type === 'BinaryExpression' && ['===', '!==', '==', '!='].includes(up.operator))
      || (up.type === 'ConditionalExpression' && up.test !== at)) continue;
    return at;
  }
  return at;
}
/**
 * `whole` is carried on as a value: an object property's value, the right side of `x.local_touched = …` (the mark set
 * again), a value in a template or SQL text. The right side of any other assignment is not.
 */
const carried = (whole) => {
  const up = whole.parent;
  return (up.type === 'Property' && up.parent.type === 'ObjectExpression' && up.value === whole)
    || (up.type === 'AssignmentExpression' && up.operator === '=' && up.right === whole && memberName(up.left) === 'local_touched')
    || (up.type === 'TemplateLiteral' && up.expressions.includes(whole));
};
/** The mark a string names as a column ('local_touched', 't.local_notes_read', in quotes or backquotes); else null. */
const columnMark = (node) => {
  const text = node.type === 'Literal' && typeof node.value === 'string' ? node.value
    : node.type === 'TemplateLiteral' && node.expressions.length === 0 ? node.quasis[0].value.cooked : null;
  return /^(?:\w+\.)?(local_touched|local_notes_read)$/.exec(text ?? '')?.[1] ?? null;
};
/** Calls that list columns to read (kysely), so a column named there is carried on, not decided on. */
const columnLists = new Set(['select', 'returning']);
const within = (node, outer) => node.range[0] >= outer.range[0] && node.range[1] <= outer.range[1];
const unwrapped = new Set(['ChainExpression', 'TSNonNullExpression', 'TSAsExpression', 'TSSatisfiesExpression']);
const enclosingFunction = (node) => {
  let up = node.parent;
  while (up && !/Function/.test(up.type)) up = up.parent;
  return up ?? null;
};
/** `await sql`update …`.execute(tx)`. */
const sqlUpdate = (done) => done.type === 'CallExpression' && memberName(done.callee) === 'execute'
  && done.callee.object.type === 'TaggedTemplateExpression' && done.callee.object.tag.type === 'Identifier'
  && done.callee.object.tag.name === 'sql' && /^\s*update\s/i.test(done.callee.object.quasi.quasis[0].value.raw);

/** Local rules: `br/<name>`. */
export const plugin = {
  meta: { name: 'brain-ripple' },
  rules: {
    'dependency-failure': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          swallowed: '權限服務故障不是「沒權限」：{{call}} 失敗時不要回 null、false、空清單、403、404 或其他預設值，讓 AuthzUnavailable 往上丟（路由回 503）。'
            + 'catch 第一行寫 if (error instanceof AuthzUnavailable) throw error;，其他錯誤再照原本的方式處理；或原樣 throw error、明確回 503。',
          nested: '交易裡不要再拿第二條連線：{{call}} 會另開一個交易，連線池滿時兩邊互等，整個 API 卡住。'
            + '請把 tx 傳下去，在同一個交易裡做；真的要用別的身分，就在交易外先做完或之後再做。',
          wait: '交易裡不要等待：{{call}} 會讓交易一直佔著連線和鎖。請在交易外等，或改成排程下次再查。',
        },
      },
      create(context) {
        const name = (callee) => calleeName(callee) ?? '';
        const file = context.filename.replaceAll('\\', '/');
        const allowed = Object.entries(failClosed).find(([path]) => file.endsWith('/' + path))?.[1] ?? {};
        const swallowed = (node, question) => {
          const asked = question.callee.property.name;
          if (allowed[enclosingName(node)]?.includes(asked)) return;
          context.report({ node, messageId: 'swallowed', data: { call: asked + '()' } });
        };
        // A transaction: withSession and the others, Orchestrator.run(session, fn), db.transaction().execute(fn).
        const transactionCallback = (node) => {
          const called = name(node.callee);
          const fn = node.arguments.at(-1);
          if (!fn || !/Function/.test(fn.type)) return null;
          if (transactions.has(called) || isRun(node)) return fn;
          if (called === 'execute' && node.callee.type === 'MemberExpression' && node.callee.object.type === 'CallExpression'
            && name(node.callee.object.callee) === 'transaction') return fn;
          return null;
        };
        const reportInside = (fn) => {
          for (const node of [fn.body, ...below(fn.body)]) {
            if (node.type === 'CallExpression') {
              const called = name(node.callee);
              const connects = called === 'connect' && node.callee.type === 'MemberExpression'
                && /pool$|^db$/i.test(calleeName(node.callee.object) ?? '');
              if (transactions.has(called) || called === 'transaction' || connects || isRun(node)) {
                context.report({ node, messageId: 'nested', data: { call: called + '()' } });
              } else if (waits.has(called)) context.report({ node, messageId: 'wait', data: { call: called + '()' } });
            } else if (node.type === 'TaggedTemplateExpression' && node.quasi.quasis.some((part) => /pg_sleep/i.test(part.value.raw))) {
              context.report({ node, messageId: 'wait', data: { call: 'pg_sleep' } });
            }
          }
        };
        return {
          CallExpression(node) {
            const fn = transactionCallback(node);
            if (fn) {
              reportInside(fn);
              return;
            }
            const called = name(node.callee);
            if (called === 'allSettled') {
              const question = node.arguments.flatMap((argument) => [argument, ...below(argument)]).find(isAuthzQuestion);
              if (question) swallowed(node, question);
              return;
            }
            // .catch(onRejected), and .then(onFulfilled, onRejected).
            if (node.callee.type !== 'MemberExpression' || !(called === 'catch' || (called === 'then' && node.arguments.length === 2))) return;
            // Into nested functions too: Promise.all(ids.map((id) => authz.canReadKbDoc(…))).catch(…).
            const question = [node.callee.object, ...below(node.callee.object)].find(isAuthzQuestion);
            const handler = node.arguments[called === 'catch' ? 0 : 1];
            if (!question || !handler) return;
            // A named handler is not read: write it inline so the rule can see that it lets the outage out.
            if (!/Function/.test(handler.type) || !letsOutageOut(handler.body, paramName(handler.params[0]))) swallowed(handler, question);
          },
          TryStatement(node) {
            const question = [...below(node.block)].find(isAuthzQuestion);
            if (question && node.handler && !letsOutageOut(node.handler.body, paramName(node.handler.param))) swallowed(node.handler, question);
          },
        };
      },
    },
    'no-todo-comments': {
      meta: {
        type: 'problem',
        schema: [],
        messages: { todo: '正式程式碼不要留「{{word}}」註解：當天修掉；真的要之後做，開 issue，註解改寫成 issue 編號和原因。' },
      },
      create(context) {
        return {
          Program() {
            for (const comment of context.sourceCode.getAllComments()) {
              const word = todo.exec(comment.value)?.[0];
              if (word) context.report({ loc: comment.loc, messageId: 'todo', data: { word } });
            }
          },
        };
      },
    },
    'cut-text': {
      meta: {
        type: 'problem',
        hasSuggestions: true,
        schema: [],
        messages: {
          useCutText: '改成 cutText(…)（記得從 @brain-ripple/contracts/text 匯入）',
          noTypes: 'br/cut-text 沒有型別資訊，分不出這是字串還是陣列：eslint.config.js 要讓這個檔用 projectService 解析'
            + '（apps/*/src 的設定）。不要關掉規則；是陣列的話照常用 slice，型別資訊回來後就不會擋。',
          cut: '字串不要用 .{{method}}(0, …) 截斷：先遮罩、先檢查金鑰，最後才用 @brain-ripple/contracts/text 的 cutText(text, 上限) 切'
            + '（例如 cutText(redact(text), 20000)）。直接切會把表情符號切成半個字（存進 jsonb 會失敗），'
            + '先切再檢查會讓金鑰的前半段漏進記錄。',
        },
      },
      create(context) {
        const services = context.sourceCode.parserServices;
        const typed = Boolean(services?.program);
        return {
          CallExpression(node) {
            const callee = node.callee;
            if (callee.type !== 'MemberExpression' || callee.computed || callee.property.type !== 'Identifier'
              || !cutMethods.has(callee.property.name) || node.arguments.length !== 2) return;
            const [start, end] = node.arguments;
            if (start.type !== 'Literal' || start.value !== 0 || !isLengthCap(end)) return;
            if (!typed) {
              context.report({ node, messageId: 'noTypes' });
              return;
            }
            const kind = stringKind(services.getTypeAtLocation(callee.object));
            if (!kind) return;
            const text = context.sourceCode.getText(callee.object), cap = context.sourceCode.getText(end);
            // `a?.slice(…)` may be undefined: no one-click fix, the author decides what an absent text becomes.
            const suggest = kind === 'string' && !node.optional && !callee.optional
              ? [{ messageId: 'useCutText', fix: (fixer) => fixer.replaceText(node, `cutText(${text}, ${cap})`) }] : [];
            context.report({ node, messageId: 'cut', data: { method: callee.property.name }, suggest });
          },
        };
      },
    },
    'mask-before-send': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          unmasked: '{{name}} 的結果送出前要先遮：把它放進 {{mask}}(tx, session, access, …) 的參數裡'
            + '（例如 {{mask}}(tx, session, o.access, rows.map({{name}}))），看不到的 Agent 才會顯示成 @Agent。'
            + '從資料庫讀一筆也一樣：readTaskRow／readApprovalRow／readStaffMessageRow 讀出資料列，再在 {{mask}} 裡轉。',
          renamed: '{{name}} 不要改名匯入（as {{local}}）：用原名，規則才看得到它有沒有先經過 {{mask}}。',
        },
      },
      create(context) {
        const namespaces = new Set();
        const check = (node, name) => {
          const mask = masks[name];
          for (let up = node.parent; up; up = up.parent) {
            if (up.type === 'CallExpression' && calleeName(up.callee) === mask) return;
          }
          context.report({ node, messageId: 'unmasked', data: { name, mask } });
        };
        return {
          ImportNamespaceSpecifier(node) {
            namespaces.add(node.local.name);
          },
          ImportSpecifier(node) {
            const name = node.imported.type === 'Identifier' ? node.imported.name : node.imported.value;
            if (Object.hasOwn(masks, name) && node.local.name !== name) {
              context.report({ node, messageId: 'renamed', data: { name, local: node.local.name, mask: masks[name] } });
            }
          },
          MemberExpression(node) {
            if (node.object.type === 'Identifier' && namespaces.has(node.object.name) && !node.computed
              && node.property.type === 'Identifier' && Object.hasOwn(masks, node.property.name)) check(node, node.property.name);
          },
          Identifier(node) {
            const parent = node.parent;
            if (!Object.hasOwn(masks, node.name) || parent.type === 'ImportSpecifier' || parent.type === 'ExportSpecifier'
              || parent.type === 'TSTypeQuery'
              // Where the converter is made (orchestration.ts).
              || ((parent.type === 'FunctionDeclaration' || parent.type === 'VariableDeclarator') && parent.id === node)
              || (parent.type === 'MemberExpression' && parent.property === node && !parent.computed)
              || (parent.type === 'Property' && parent.key === node && !parent.shorthand)) return;
            check(node, node.name);
          },
        };
      },
    },
    'local-marks': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          filesOnly: 'localTouchedRefusal 只看 local_touched，會放過拿到「用過本機檔案的那次工作」文字的工作（local_notes_read）。'
            + '請改用 apps/api/src/local-scope.ts：工作自己的字（問題、回答、標題、結果）要進頻道用 localChannelRefusal(task, \'words\')，'
            + '只放固定字的狀態行用 localChannelRefusal(task, \'status\')；交給 Agent 用 localHandoffRefusal(task, agent)。',
          markOnly: '只看 local_touched 決定這份工作能做什麼，會放過拿到「用過本機檔案的那次工作」文字的工作（local_notes_read）。'
            + '請改用 apps/api/src/local-scope.ts 的 touchedLocal(task)（兩個標記都看）；要進頻道用 localChannelRefusal(task, \'words\')，'
            + '交給 Agent 用 localHandoffRefusal(task, agent)。自己寫條件時，兩個標記要從同一個物件讀，而且一樣看待'
            + '（例如 task.local_touched || task.local_notes_read）。只當作值往下帶時，放在物件屬性、x.local_touched = 的右邊或 SQL 的值裡。'
            + '真的只該看本機檔案時（包括 local_touched && !local_notes_read），在 local-scope.ts 加一個函式，'
            + '在註解寫明 local_notes_read 為什麼不算（例如 localCardLimit）。',
          columnOnly: '用字串欄位名 local_touched 篩選（例如 kysely 的 .where(\'local_touched\', …)），會放過拿到「用過本機檔案的那次工作」文字的工作'
            + '（local_notes_read）。請在同一個呼叫裡連 local_notes_read 一起看（例如 eb.or([eb(\'local_touched\', \'=\', true), '
            + 'eb(\'local_notes_read\', \'=\', true)])），或把判斷放進 apps/api/src/local-scope.ts 的函式。只讀出欄位時用 select。',
        },
      },
      create(context) {
        const source = context.sourceCode;
        const reads = [];
        // Functions of this file that write the mark, by name.
        const writers = new Set();
        const variableOf = (id) => {
          for (let scope = source.getScope(id); scope; scope = scope.upper) {
            const variable = scope.set.get(id.name);
            if (variable) return variable;
          }
          return null;
        };
        /** The text of an object, the same for task.x, task?.x and task['x'], however it is spaced. */
        const objectText = (node) => source.getText(node).replace(/\s+/g, '')
          .replaceAll('?.[', '[').replaceAll('?.(', '(').replaceAll('?.', '.');
        /** For a name taken out of an object (`const { local_touched: used } = task`): which mark, and from what; else null. */
        const taken = (id) => {
          const def = variableOf(id)?.defs[0];
          if (!def) return null;
          let at = def.name.parent;
          if (at.type === 'AssignmentPattern' && at.left === def.name) at = at.parent;
          if (at.type !== 'Property' || at.parent.type !== 'ObjectPattern') return null;
          const mark = keyName(at.key, at.computed);
          if (!markNames.has(mark ?? '')) return null;
          const pattern = at.parent;
          const declarator = pattern.parent;
          return { mark, from: declarator.type === 'VariableDeclarator' && declarator.id === pattern && declarator.init
            ? objectText(declarator.init) : `pattern at ${String(pattern.range[0])}` };
        };
        /** For a const name given one value (`const local = task.local_touched ?? false`): that value; else null. */
        const given = (id) => {
          const variable = variableOf(id);
          const def = variable?.defs.length === 1 ? variable.defs[0] : undefined;
          return def?.type === 'Variable' && def.parent.kind === 'const' && def.node.id === def.name && def.node.init ? def.node.init : null;
        };
        /** Is `node` a mark as read (which may be undefined)? */
        const markRead = (node) => {
          while (unwrapped.has(node.type)) node = node.expression;
          return markNames.has(memberName(node) ?? '') || (node.type === 'Identifier' && taken(node) !== null);
        };
        /** Is `node` always true or false, never null or undefined? */
        const yesOrNoOnly = (node) => {
          while (unwrapped.has(node.type)) node = node.expression;
          if (node.type === 'Literal') return typeof node.value === 'boolean';
          if (node.type === 'UnaryExpression') return node.operator === '!';
          if (node.type === 'BinaryExpression') return ['===', '!==', '==', '!='].includes(node.operator);
          if (node.type === 'LogicalExpression') {
            return node.operator === '??' ? markRead(node.left) && yesOrNoOnly(node.right) : yesOrNoOnly(node.left) && yesOrNoOnly(node.right);
          }
          return node.type === 'CallExpression' && calleeName(node.callee) === 'touchedLocal';
        };
        /**
         * Is `whole`, read as a yes or no, decided on the marks of `from` as touchedLocal decides: the same for either mark and
         * for both, and not the same as for neither? Each other part under it is tried as yes and as no. A part this cannot
         * follow counts as a part of its own, so a mark under it does not count as read.
         */
        const eitherMark = (whole, from) => {
          const leaves = new Map([['local_touched', 0], ['local_notes_read', 1]]);
          const leaf = (key) => {
            if (!leaves.has(key)) leaves.set(key, leaves.size);
            const at = leaves.get(key);
            return (values) => values[at];
          };
          const mark = (name, object) => leaf(object === from ? name : `${name} of ${object}`);
          const other = (node) => leaf('other ' + objectText(node));
          const build = (node, inlined) => {
            while (unwrapped.has(node.type)) node = node.expression;
            if (node.type === 'Literal') {
              const yes = Boolean(node.value);
              return () => yes;
            }
            if (node.type === 'Identifier') {
              if (node.name === 'undefined') return () => false;
              const named = taken(node);
              if (named) return mark(named.mark, named.from);
              const value = inlined < 4 ? given(node) : null;
              return value ? build(value, inlined + 1) : other(node);
            }
            const name = memberName(node);
            if (markNames.has(name ?? '')) return mark(name, objectText(node.object));
            if (node.type === 'UnaryExpression' && node.operator === '!') {
              const value = build(node.argument, inlined);
              return (values) => !value(values);
            }
            if (node.type === 'LogicalExpression') {
              // A mark ?? false, or a yes or no that is never null: the left side.
              if (node.operator === '??') {
                const plain = node.right.type === 'Literal' && node.right.value === false;
                return (markRead(node.left) && plain) || yesOrNoOnly(node.left) ? build(node.left, inlined) : other(node);
              }
              const left = build(node.left, inlined);
              const right = build(node.right, inlined);
              return node.operator === '&&' ? (values) => left(values) && right(values) : (values) => left(values) || right(values);
            }
            if (node.type === 'BinaryExpression' && ['===', '!==', '==', '!='].includes(node.operator)) {
              const fixed = (side) => side.type === 'Literal' && typeof side.value === 'boolean';
              const [side, value] = fixed(node.right) ? [node.left, node.right.value] : fixed(node.left) ? [node.right, node.left.value] : [];
              // A mark may be undefined: compared with true it reads as a yes or no, with false it does not.
              if (!side || !(yesOrNoOnly(side) || (value === true && markRead(side)))) return other(node);
              const same = node.operator === '===' || node.operator === '==';
              const read = build(side, inlined);
              return (values) => (read(values) === value) === same;
            }
            if (node.type === 'ConditionalExpression') {
              const [test, yes, no] = [node.test, node.consequent, node.alternate].map((part) => build(part, inlined));
              return (values) => (test(values) ? yes(values) : no(values));
            }
            if (node.type === 'CallExpression' && calleeName(node.callee) === 'touchedLocal' && node.arguments.length === 1) {
              const object = objectText(node.arguments[0]);
              const [files, notes] = [mark('local_touched', object), mark('local_notes_read', object)];
              return (values) => files(values) || notes(values);
            }
            return other(node);
          };
          const decided = build(whole, 0);
          const others = leaves.size - 2;
          if (others > 10) return false;
          let moves = false;
          for (let pick = 0; pick < 2 ** others; pick += 1) {
            const rest = Array.from({ length: others }, (_, at) => Boolean((pick >> at) & 1));
            const [both, files, notes, neither] = [[true, true], [true, false], [false, true], [false, false]]
              .map((marks) => Boolean(decided([...marks, ...rest])));
            if (files !== both || notes !== both) return false;
            if (neither !== both) moves = true;
          }
          return moves;
        };
        /** The branch only records the mark: it sets local_touched, or calls a function of this file that does. */
        const records = (statement) => {
          const body = statement.type === 'BlockStatement' ? statement.body : [statement];
          return body.length > 0 && body.every((part) => {
            if (part.type !== 'ExpressionStatement') return false;
            const done = part.expression.type === 'AwaitExpression' ? part.expression.argument : part.expression;
            return (done.type === 'AssignmentExpression' && memberName(done.left) === 'local_touched')
              || (done.type === 'CallExpression' && done.callee.type === 'Identifier' && writers.has(done.callee.name));
          });
        };
        /**
         * A function named mark… ends early when its object is marked already: `if (row.local_touched) return;` in its body,
         * then only SQL updates and calls of this file's writers, then `row.local_touched = …`.
         */
        const markedAlready = (statement, read) => {
          const leaves = statement.consequent.type === 'BlockStatement' && statement.consequent.body.length === 1
            ? statement.consequent.body[0] : statement.consequent;
          const body = statement.parent;
          if (leaves.type !== 'ReturnStatement' || leaves.argument || read.type !== 'MemberExpression'
            || enclosingFunction(statement)?.body !== body || !/^mark/.test(enclosingName(statement) ?? '')) return false;
          const object = objectText(read.object);
          const after = body.body.slice(body.body.indexOf(statement) + 1);
          const set = after.findIndex((part) => part.type === 'ExpressionStatement' && part.expression.type === 'AssignmentExpression'
            && memberName(part.expression.left) === 'local_touched' && objectText(part.expression.left.object) === object);
          return set >= 0 && after.slice(0, set).every((part) => {
            if (part.type !== 'ExpressionStatement') return false;
            const done = part.expression.type === 'AwaitExpression' ? part.expression.argument : part.expression;
            return sqlUpdate(done) || (done.type === 'CallExpression' && done.callee.type === 'Identifier' && writers.has(done.callee.name));
          });
        };
        /** Does this read of the mark (or of a const name that holds it) decide something other than as touchedLocal does? */
        const decidesAlone = (read, from, depth) => {
          const whole = yesNo(read);
          if (carried(whole)) return false;
          const up = whole.parent;
          if (up.type === 'VariableDeclarator' && up.init === whole && up.id.type === 'Identifier' && up.parent.kind === 'const'
            && up.parent.parent.type !== 'ExportNamedDeclaration') return depth >= 3 || namedAlone(up.id, from, depth + 1);
          if (eitherMark(whole, from)) return false;
          return !(up.type === 'IfStatement' && up.test === whole && !up.alternate && (records(up.consequent) || markedAlready(up, read)));
        };
        const namedAlone = (id, from, depth) => (variableOf(id)?.references ?? [])
          .some((reference) => reference.isRead() && reference.identifier !== id && decidesAlone(reference.identifier, from, depth));
        const refusal = (node) => context.report({ node, messageId: 'filesOnly' });
        // Strings naming a mark's column that a call is given, alone or in an array: { node, mark, call }.
        const columns = [];
        const column = (node) => {
          const mark = columnMark(node);
          const at = node.parent.type === 'ArrayExpression' ? node.parent : node;
          if (mark && at.parent.type === 'CallExpression' && at.parent.arguments.includes(at)) columns.push({ node, mark, call: at.parent });
        };
        /** Is there a call around `node`, in the same function, with local_notes_read named in its arguments too? */
        const withNotes = (node, call) => {
          for (let up = call; up && !/Function/.test(up.type); up = up.parent) {
            if (up.type !== 'CallExpression') continue;
            const holds = (part) => up.arguments.some((argument) => within(part, argument));
            if (holds(node) && columns.some((other) => other.mark === 'local_notes_read' && holds(other.node))) return true;
          }
          return false;
        };
        return {
          Literal: column,
          TemplateLiteral: column,
          ImportSpecifier(node) {
            const name = node.imported.type === 'Identifier' ? node.imported.name : node.imported.value;
            if (name === filesOnlyRefusal) refusal(node);
          },
          CallExpression(node) {
            if (node.callee.type === 'Identifier' && node.callee.name === filesOnlyRefusal) refusal(node);
          },
          MemberExpression(node) {
            const name = memberName(node);
            if (name === filesOnlyRefusal) refusal(node);
            if (name !== 'local_touched') return;
            if (node.parent.type === 'AssignmentExpression' && node.parent.left === node) {
              const writer = enclosingName(node);
              if (writer) writers.add(writer);
            } else reads.push({ node, alone: () => decidesAlone(node, objectText(node.object), 0) });
          },
          // const { local_touched } = task; and { local_touched: used } in a pattern. Taken any other way, it is reported.
          Property(node) {
            if (node.parent.type !== 'ObjectPattern' || keyName(node.key, node.computed) !== 'local_touched') return;
            const id = node.value.type === 'AssignmentPattern' ? node.value.left : node.value;
            reads.push({ node, alone: () => {
              const named = id.type === 'Identifier' ? taken(id) : null;
              return !named || namedAlone(id, named.from, 0);
            } });
          },
          'Program:exit'() {
            for (const { node, alone } of reads) if (alone()) context.report({ node, messageId: 'markOnly' });
            for (const { node, mark, call } of columns) {
              if (mark === 'local_touched' && !columnLists.has(calleeName(call.callee) ?? '') && !withNotes(node, call)) {
                context.report({ node, messageId: 'columnOnly' });
              }
            }
          },
        };
      },
    },
    'summary-details': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          details: '這個查詢讀到 Agent 結論的詳情（{{what}}），只有能用那個 Agent 的人看得到。送給 Agent 或貼回頻道的內容只能選 m.body'
            + '（要知道是哪個 Agent 用 s.agent_id）；確定只給讀的人自己看、而且會經過 agents.redact，才在查詢上一行加'
            + ' `// br-allow-summary-details: <理由>`。',
          noReason: '`br-allow-summary-details:` 後面要寫理由：為什麼這裡讀到的詳情只會給讀的人自己看。',
        },
      },
      create(context) {
        const comments = context.sourceCode.getAllComments();
        const report = (node, what) => {
          const allow = comments.find((comment) => comment.loc.end.line === node.loc.start.line - 1 && allowSummary.test(comment.value));
          if (!allow) context.report({ node, messageId: 'details', data: { what } });
          else if (allowSummary.exec(allow.value)[1].trim().length < 4) context.report({ loc: allow.loc, messageId: 'noReason' });
        };
        const tableName = new RegExp(String.raw`\b${summaryTable}\b`, 'i');
        return {
          Literal(node) {
            if (typeof node.value === 'string' && tableName.test(node.value)) report(node, '表名寫在字串裡，規則看不到讀了哪些欄位');
          },
          TemplateLiteral(node) {
            if (node.parent.type === 'TaggedTemplateExpression') return;
            if (node.quasis.some((quasi) => tableName.test(quasi.value.cooked ?? quasi.value.raw))) report(node, '表名寫在字串裡，規則看不到讀了哪些欄位');
          },
          TaggedTemplateExpression(node) {
            let up = node.parent;
            while (up.type === 'ConditionalExpression' || up.type === 'LogicalExpression') up = up.parent;
            if (up.type === 'TemplateLiteral' && up.parent.type === 'TaggedTemplateExpression') return;
            const what = summaryUse(sqlText(context, node));
            if (what) report(node, what);
          },
        };
      },
    },
  },
};

const childProcess = '只有 apps/bridge/src/exec.ts 可以用 child_process：請用 exec.ts 的 finder(名稱) 找一次，再用 execPath／spawnPath 以絕對路徑執行。';
const childProcessPaths = ['child_process', 'node:child_process'].map((name) => ({ name, message: childProcess }));
const childProcessLoads = [
  `CallExpression[callee.name='require'][arguments.0.value=/^(node:)?child_process$/]`,
  `ImportExpression[source.value=/^(node:)?child_process$/]`,
].map((selector) => ({ selector, message: childProcess }));

// `query`, `startup` and `prewarm` start Claude Code. claude-process.ts does it so that the Bridge knows when that of a task is gone.
const claudeSdk = '@anthropic-ai/claude-agent-sdk';
const claudeStart = '只有 apps/bridge/src/claude-process.ts 可以匯入 query、startup、prewarm，也不要整包匯入這個套件：請用 claudeQuery()，才知道工作開的 Claude Code 走了沒有。';
const claudeStartPaths = [{ name: claudeSdk, importNames: ['query', 'startup', 'prewarm', 'default'], message: claudeStart }];
const claudeStartLoads = [
  `CallExpression[callee.name='require'][arguments.0.value='${claudeSdk}']`,
  `ImportExpression[source.value='${claudeSdk}']`,
].map((selector) => ({ selector, message: claudeStart }));

export const s6p36 = [
  {
    files: ['apps/*/src/**/*.{ts,tsx}', 'packages/*/src/**/*.ts', 'apps/*/scripts/**/*.mjs', 'scripts/**/*.mjs'],
    ignores: notProduction,
    plugins: { br: plugin },
    rules: { 'br/no-todo-comments': 'error' },
  },
  { files: ['apps/api/src/**/*.ts', 'packages/*/src/**/*.ts'], ignores: notProduction, rules: { 'no-restricted-syntax': ['error', dataLevel] } },
  {
    files: ['apps/bridge/src/**/*.ts'],
    ignores: notProduction,
    rules: {
      'no-restricted-syntax': ['error', dataLevel, ...pathExec, ...childProcessLoads, ...claudeStartLoads],
      'no-restricted-imports': ['error', { paths: [...childProcessPaths, ...claudeStartPaths] }],
    },
  },
  {
    files: ['apps/bridge/src/exec.ts'],
    rules: {
      'no-restricted-imports': ['error', { paths: claudeStartPaths }],
      'no-restricted-syntax': ['error', dataLevel, ...pathExec, ...claudeStartLoads],
    },
  },
  // A staff plan is given no folder of the person, so no folder waits for its Claude Code.
  { files: ['apps/bridge/src/claude-process.ts', 'apps/bridge/src/staff-plan.ts'], rules: { 'no-restricted-imports': ['error', { paths: childProcessPaths }] } },
  { files: ['apps/bridge-mock/src/**/*.ts', 'apps/desktop/scripts/**/*.mjs'], ignores: notProduction, rules: { 'no-restricted-syntax': ['error', ...pathExec] } },
  {
    files: ['apps/api/src/**/*.ts', 'apps/bridge/src/**/*.ts'],
    ignores: notProduction,
    plugins: { br: plugin },
    rules: { 'br/cut-text': 'error' },
  },
  {
    files: ['apps/api/src/**/*.ts'],
    ignores: notProduction,
    plugins: { br: plugin },
    rules: { 'br/mask-before-send': 'error', 'br/dependency-failure': 'error' },
  },
  {
    files: ['apps/api/src/**/*.ts'],
    ignores: notProduction,
    plugins: { br: plugin },
    rules: { 'br/summary-details': 'error' },
  },
  {
    files: ['apps/api/src/**/*.ts'],
    // local-scope.ts is where each decision on the local marks is made, saying what it does with local_notes_read.
    ignores: [...notProduction, 'apps/api/src/local-scope.ts'],
    plugins: { br: plugin },
    rules: { 'br/local-marks': 'error' },
  },
];
