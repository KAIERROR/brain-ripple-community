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

// br/agent-lock-last and br/agent-lock-home: one transaction takes its locks in one order: the agent row and the membership
// lock, the product rows (agents, agent_grants, agent_exclusions), audit and notices, and the agent's sync row (authz_sync)
// last. agent-lock-last reports three kinds of step that can run after the agent's sync row is locked: the membership lock,
// by lockMembership or by pg_advisory_xact_lock with 'tenant-membership:' written in the same SQL; an audit record, by
// audit.record; and an insert, update, delete or merge that writes to those three tables. SQL is read, in capitals or not,
// when it is written with the sql tag. SQL given to a const itself, or picked for it by ?:, &&, || or ??, is read where a
// method is called on the name of that const, or where that name itself is an argument of a call or a part of other SQL. A
// write is also read where it is made with the query builder, by insertInto, replaceInto, updateTable, deleteFrom or
// mergeInto with the table name written there as a string. Notices and a lock of the agent row have a place in the order,
// but no rule checks it. agent-lock-home reports the name br_authz_agent_lock, the SQL function that locks the sync row, in
// a string or template text outside authz-sync.ts.
// The sync row counts as locked after pushInTransaction, pushOrUnavailable, a method of sync named lock…Agent…, markPending
// or markAllPending of an object that the file shows to be an agent, and br_authz_agent_lock in SQL written with the sql
// tag. The file shows it when type: 'agent' is written where the object is written out, or in the type written out at a
// name for the object, where a const, a let or a parameter of that name is declared, other than a rest parameter or a name
// taken apart from an object or a list. In the object the type may be the string, a ?: with the string on one side, or a
// const given the string itself. The object may be an argument of the call, alone or with as, satisfies or ! after it, or
// be reached through a const or a let given it, a list written out or spread, a list the file adds it to with push or
// unshift called on the name of the list, a for … of loop over such a list, filter, concat, slice, reverse, sort, toSorted
// or flat of such a list, a map or flatMap whose function writes the object out itself, what a function of the file builds
// and returns, where the rules follow that function (below), one side of a ?:, &&, || or ??, or an object it is spread
// into, or be the default of a parameter or of a name taken apart from an object.
// The body of each function is read in the order it runs. A lock in one branch says nothing about the other branch, and a
// lock in a branch that ends in return or throw says nothing about the code after that branch, other than a catch or a
// finally around it. A lock before a break counts after the loop, switch or label it leaves, and a lock before a continue
// counts in the next round. A loop (for, for … in, for … of, while, do … while) is read for one round; when the row is not
// locked before that round and is locked at its end, one more round is read from that state, so a lock at the end of one
// round comes before the start of the next. A callback of map, flatMap, forEach, filter, find, some, every or reduce gets
// that second round too. A catch and a finally may start with the row locked in the try.
// A callback that is itself an argument of a call, written there or named there as a function of the file is followed
// below, is read where the call is, unless the call gives a transaction of its own: then no callback of that call is read
// there, and each starts with nothing locked. Such a call is withSession, withSystemTenant, withSessionReadOnly, withKb,
// withKbSync, asRecipient, run with two arguments, execute in one chain after transaction(), or any other call where the
// first parameter of one of the callbacks is a plain tx and no argument of the call is one. A plain tx is a name alone,
// with no default, cast or braces around it, that is tx or is typed Transaction or DbTransaction where it is declared.
// A function of the same file that has no overloads is followed when it is called directly by its own name, by the name of
// a const that is given the function or a bind of it, through this. when it is written in the same class, or through the
// name of the const that is given the object literal it is written in. The members.ts methods in agentChangeHelpers count
// as the steps listed there. The names the rule looks for (sql, audit, sync, lockMembership, the lock methods) are followed
// through an import … as, a const given the name itself or a bind of it, and a const that takes it out of an object, one
// level deep and without a default; a function of the file is not followed through a destructured const. What counts is the
// name where it comes from: an audit or a sync that has another name there, or a const made with new from any class but
// Audit, is not read as one.
// A form is known to be reported only when a test in scripts/eslint-rules.test.mjs shows it; another spelling of a form
// named above may be missed. Only these forms are known: the same step or lock written in another way is not reported. Not
// seen, for example:
// - Code outside any function, or in the default of a parameter, other than the body of a function written there.
// - What a function of another file does, other than agentChangeHelpers, what a SQL function does, and what a trigger may do.
// - SQL that is not written with the sql tag: a plain string, or text made with sql.raw or CompiledQuery.raw.
// - A SQL fragment that is imported, comes from a function call, or is kept in a let, a parameter or a property. SQL kept
//   in a let, a property or a list, SQL with a method called on it ($castTo), and a write by the query builder are read
//   where they are written, not where they run. SQL kept in a const is not read when it runs from a list or is picked by ?:
//   in the call.
// - A membership lock in SQL whose key is put together outside the SQL text, or that is taken by another SQL function, such
//   as pg_try_advisory_xact_lock or pg_advisory_xact_lock_shared.
// - A table name that is not in the statement itself (a string in a const, sql.table, a value), a list of tables given to
//   the query builder, and a truncate.
// - An audit record written by anything but audit.record.
// - Objects to mark whose type is not written in the file (rows read from the database) or is set later (object.type = …).
// - Objects to mark whose type is written only in a named type (a type alias, AuthzObject[]), such as a small function's
//   parameter, even when the caller writes 'agent'; or only in a cast, at a rest parameter or in the return type of a
//   function; and an object after a cast in angle brackets (<AuthzObject>{ … }).
// - A type given by a parameter, a let, a property, an imported constant, a const that holds a ?: or another const, or ??.
// - Objects to mark that are reached through a property (work.objects) or taken apart from another object, even when the
//   file writes their type, other than by ...copy or as the default of that name.
// - An object the mark gets as a callback parameter (forEach, map) or a map returns as it got it, unless that parameter
//   writes type: 'agent' in its type or its default.
// - An object given to a function of the file as an argument and returned by it, alone or inside another object or a list,
//   unless that parameter writes type: 'agent' in its type or its default.
// - An object that splice, an index, a Set, a Map, or a push by another name of the list or after a cast or ! puts into it,
//   that an index or find takes from it, or in a call not named above (Array.from, Promise.all, Object.assign).
// - An agent marked in SQL by br_authz_mark_pending, or its authz_sync row locked in SQL, outside the sync methods.
// - A function kept in a let, taken from a parameter or taken apart from an object (const { note } = helpers), in a const
//   that is given the result of a call (memo(work)), or picked by ?: where it is called; a function with overloads, or
//   given to a property after it is declared (this.note = …); a method of a parent class, of this under another name, or of
//   this in an object literal; a method of an object inside another object (helpers.notes.note), of an object under another
//   name, or picked by a variable (helpers[name]); a static method called by its class name, a method of an object made
//   with new, and a constructor.
// - A callback handed over inside an object or an array, or picked by ?:, and the name of a function given to new (new
//   Job(work)).
// - A callback with a plain tx when its call gets { tx }, work.tx or a cast of tx: it is read as a transaction of its own.
// - The other callbacks of a call that has a callback with a plain tx, when no argument of the call is one: they are not
//   read where the call is, so a step in one of them is not reported after an earlier lock, and a lock in one of them does
//   not count after the call.
// - A function of the file that calls itself, or functions that call each other: a lock or a step in them may be missed, at
//   those calls and wherever such a function is called, directly or through another function.
// - The next round of a callback given to anything but map, flatMap, forEach, filter, find, some, every or reduce, such as
//   Array.from.
// - sql, audit, sync, lockMembership or a lock method under another name that comes from anything but a named import or a
//   const, such as a parameter, a let or a default import; from a const that picks it by ?: or is given the result of a
//   call (createAudit(db)); or from one that takes it out of an object more than one level deep or with a default; a method
//   picked by a variable (sync[method]); and an audit or a sync that has another name where it comes from.
// - An audit under another name in a class property (this.log), even when it is typed Audit. A parameter or variable typed
//   Audit is seen, unless it is taken apart from an object or a list; one typed Audit | undefined is not.
// - A helper that locks and then runs the callback it is given, and the steps and locks of a helper itself when the
//   callback it is given gets a transaction of its own.
// - br_authz_agent_lock split over several strings, in a constant imported from another file, in a regular expression, or
//   as a property name.
// - A lock of the agent row (select … for update) or a notice after the sync row, and which of the agent row and the
//   membership lock comes first.
// Two ifs on opposite conditions are read as if both could run, and a step is judged by its place, whichever tx it is
// given. A callback whose transaction parameter is not a plain tx (another name without that type, a default, or taken
// apart from an object) is read as part of the code around it, unless the call gives a transaction of its own, so a step
// after that call may be reported although the lock was taken in another transaction. Steps after a mark whose type is not
// written in the file are not reported, wherever such a mark is. The rule cannot tell whether that mark locks an agent's
// sync row, so the order of the steps around it is checked by the person who changes them.
const agentRowLocks = new Set(['pushInTransaction', 'pushOrUnavailable']);
const agentMarks = new Set(['markPending', 'markAllPending']);
export const agentWrite = /\b(?:insert\s+into|update|delete\s+from|merge\s+into)\s+(?:only\s+)?(?:public\s*\.\s*)?(agents|agent_grants|agent_exclusions)\b/g;
const agentWritten = /^(?:public\.)?(agents|agent_grants|agent_exclusions)(?:\s|$)/;
const agentRowLock = /\bbr_authz_agent_lock\b/i;
const membershipKey = 'tenant-membership:';
// kysely's statements that write a table named by a string.
const tableWrites = new Set(['insertInto', 'replaceInto', 'updateTable', 'deleteFrom', 'mergeInto']);
// Array methods that run their callback once for each item.
const eachItem = new Set(['map', 'flatMap', 'forEach', 'filter', 'find', 'some', 'every', 'reduce']);
const sameItems = new Set(['filter', 'concat', 'slice', 'reverse', 'sort', 'toSorted', 'flat']);
const memberLockStep = 'lockMembership()', auditStep = 'audit.record()';
// What these methods of members.ts do in the caller's transaction, in this order: the steps, then whether they mark the
// agent. The test checks each against members.ts.
export const agentChangeHelpers = {
  soleCore: { steps: [memberLockStep], marks: false },
  requestAgentPromotion: { steps: [auditStep], marks: false },
  requestAgentScope: { steps: [auditStep], marks: false },
  applyAgentScope: { steps: ['寫入 agents', auditStep], marks: true },
  applyAgentPosition: { steps: ['寫入 agents', auditStep], marks: true },
};
const isFunction = (node) => /Function/.test(node?.type ?? '') && Boolean(node.body);
const plain = (node) => {
  while (unwrapped.has(node.type) || node.type === 'AwaitExpression') node = node.expression ?? node.argument;
  return node;
};
const typeName = (id) => id?.typeAnnotation?.typeAnnotation?.typeName?.name ?? '';
/** What a function returns, without the functions in it. */
const returned = (fn) => fn.body.type === 'BlockStatement'
  ? [...below(fn.body, false)].flatMap((node) => node.type === 'ReturnStatement' && node.argument ? [node.argument] : []) : [fn.body];

/**
 * Reads each function given to `read` in the order it runs, and calls `report(node, step, lock)` for a step that can run
 * after the agent's sync row is locked. A state is undefined when the path has ended, null when the row is not locked,
 * else the lock: { name, line }.
 */
function agentLockReader(context, report) {
  const source = context.sourceCode;
  const join = (...states) => states.reduce((one, other) => one === undefined ? other : other === undefined ? one : one ?? other);
  const variableOf = (id) => {
    for (let scope = source.getScope(id); scope; scope = scope.upper) {
      const variable = scope.set.get(id.name);
      if (variable) return variable;
    }
    return null;
  };
  const definition = (id) => {
    const defs = variableOf(id)?.defs ?? [];
    return defs.length === 1 ? defs[0] : null;
  };
  /** The value of a const name, else null. */
  const given = (id) => {
    const def = definition(id);
    return def?.type === 'Variable' && def.parent.kind === 'const' && def.node.id === def.name ? def.node.init : null;
  };
  const isBind = (node) => node.type === 'CallExpression' && memberName(node.callee) === 'bind';
  /** What `node` is called where it comes from (the property read, the name imported, what a const name stands for), and of what. */
  const origin = (node, seen = new Set()) => {
    const at = plain(node);
    if (at.type === 'MemberExpression') return { name: memberName(at), of: at.object };
    if (isBind(at)) return origin(at.callee.object, seen);
    if (at.type === 'NewExpression') return { name: calleeName(at.callee) === 'Audit' ? 'audit' : null };
    if (at.type !== 'Identifier') return { name: null };
    const def = definition(at);
    if (!def || seen.has(at.name)) return { name: at.name };
    seen.add(at.name);
    if (def.type === 'ImportBinding' && def.node.type === 'ImportSpecifier') return { name: keyName(def.node.imported, false) };
    if (typeName(def.name) === 'Audit') return { name: 'audit' };
    if (def.type !== 'Variable' || def.parent.kind !== 'const' || !def.node.init) return { name: at.name };
    if (def.node.id !== def.name) {
      const property = def.name.parent;
      return property.type === 'Property' && property.parent === def.node.id
        ? { name: keyName(property.key, property.computed), of: def.node.init } : { name: at.name };
    }
    const value = plain(def.node.init);
    return ['Identifier', 'MemberExpression', 'NewExpression'].includes(value.type) || isBind(value)
      ? { name: at.name, ...origin(value, seen) } : { name: at.name };
  };
  /** The name of a property or a class member, with its # when it is private. */
  const partName = (part, computed) => part.type === 'PrivateIdentifier' ? '#' + part.name : keyName(part, computed);
  /** The function of this file that `node` names (or is), else null. */
  const functionOf = (node, seen = new Set()) => {
    const at = plain(node);
    if (isFunction(at)) return at;
    if (seen.has(at)) return null;
    seen.add(at);
    if (isBind(at)) return functionOf(at.callee.object, seen);
    if (at.type === 'Identifier') {
      const def = definition(at);
      if (def?.type === 'FunctionName') return isFunction(def.node) ? def.node : null;
      const value = given(at);
      return value ? functionOf(value, seen) : null;
    }
    if (at.type !== 'MemberExpression') return null;
    const name = partName(at.property, at.computed);
    const object = plain(at.object);
    let members = [];
    if (object.type === 'ThisExpression') {
      let up = at.parent;
      while (up && up.type !== 'ClassBody') up = up.parent;
      members = up?.body ?? [];
    } else if (object.type === 'Identifier') {
      const value = given(object);
      if (value && plain(value).type === 'ObjectExpression') members = plain(value).properties;
    }
    const member = members.find((part) => part.key && part.value && partName(part.key, part.computed) === name);
    return name !== null && member ? functionOf(member.value, seen) : null;
  };
  const isAgent = (node) => {
    const at = plain(node);
    if (at.type === 'ConditionalExpression') return isAgent(at.consequent) || isAgent(at.alternate);
    if (at.type === 'Identifier') {
      const value = given(at);
      return value !== null && keyName(plain(value), true) === 'agent';
    }
    return keyName(at, true) === 'agent';
  };
  /** Can this object, or this list of objects, hold one whose type is 'agent', as far as the file writes the type out? */
  const holdsAgent = (node, seen = new Set()) => {
    if (!node) return false;
    const at = plain(node);
    if (seen.has(at)) return false;
    seen.add(at);
    const any = (nodes) => nodes.some((part) => holdsAgent(part, seen));
    if (at.type === 'ArrayExpression') return any(at.elements);
    if (at.type === 'SpreadElement') return any([at.argument]);
    if (at.type === 'ConditionalExpression') return any([at.consequent, at.alternate]);
    if (at.type === 'LogicalExpression') return any([at.left, at.right]);
    if (at.type === 'ObjectExpression') {
      return at.properties.some((part) => part.type === 'SpreadElement' ? any([part.argument])
        : keyName(part.key, part.computed) === 'type' && isAgent(part.value));
    }
    if (at.type === 'CallExpression') {
      const name = memberName(at.callee);
      if (sameItems.has(name)) return any([at.callee.object, ...at.arguments]);
      const maker = name === 'map' || name === 'flatMap' ? at.arguments[0] : at.callee;
      const made = maker ? functionOf(maker) : null;
      return made ? any(returned(made)) : false;
    }
    if (at.type !== 'Identifier') return false;
    const variable = variableOf(at);
    const def = variable?.defs[0];
    if (!def) return false;
    const annotation = def.name.typeAnnotation;
    if (annotation && [...below(annotation)].some((part) => part.type === 'TSPropertySignature' && keyName(part.key, part.computed) === 'type'
      && [...below(part)].some((value) => value.type === 'Literal' && value.value === 'agent'))) return true;
    if (def.type === 'Variable' && def.node.id === def.name) {
      const loop = def.parent.parent;
      if (any([loop.type === 'ForOfStatement' && loop.left === def.parent ? loop.right : def.node.init])) return true;
    }
    return variable.references.some(({ identifier, writeExpr }) => {
      if (writeExpr) return any([writeExpr]);
      const member = identifier.parent;
      return ['push', 'unshift'].includes(memberName(member)) && member.object === identifier
        && member.parent.type === 'CallExpression' && any(member.parent.arguments);
    });
  };
  const isTransaction = (node) => node?.type === 'Identifier'
    && (node.name === 'tx' || /^(Db)?Transaction$/.test(typeName(definition(node)?.name)));
  /** Does this call run its callback in a transaction of its own? */
  const opensTransaction = (node, name, callbacks) => {
    if (transactions.has(name) || isRun(node)) return true;
    if (name === 'execute' && callbacks.length > 0) {
      for (let at = plain(node.callee).object; at; at = at.type === 'CallExpression' ? at.callee : at.object) {
        if (at.type === 'CallExpression' && calleeName(at.callee) === 'transaction') return true;
      }
    }
    return callbacks.some(({ fn }) => isTransaction(fn.params[0])) && !node.arguments.some(isTransaction);
  };
  const isSql = (node) => node.type === 'TaggedTemplateExpression' && origin(node.tag).name === 'sql';
  /** A fragment of another SQL text, or SQL kept in a const: it runs where that text or that name is used. */
  const runsElsewhere = (node) => {
    let up = node.parent;
    while (up.type === 'ConditionalExpression' || up.type === 'LogicalExpression' || unwrapped.has(up.type)) up = up.parent;
    return (up.type === 'TemplateLiteral' && up.parent.type === 'TaggedTemplateExpression')
      || (up.type === 'VariableDeclarator' && up.parent.kind === 'const');
  };

  // The function being read: the steps in it, and the first lock taken anywhere in it.
  let unit = null;
  // The try blocks around the place being read, in the same function and the callbacks read in place.
  let attempts = [];
  // Where return, break and continue go.
  let frame = null;
  const summaries = new Map();

  const locked = (node, name, state) => {
    const held = state ?? { name, line: node.loc.start.line };
    unit.held ??= held;
    for (const attempt of attempts) attempt.held ??= held;
    return held;
  };
  const act = (node, state, steps, lock, label = steps.join('、')) => {
    for (const step of steps) unit.steps.add(step);
    if (state && steps.length > 0) report(node, label, state);
    return lock ? locked(node, lock, state) : state;
  };
  const runSql = (node, query, state) => {
    const text = partText(context, query, new Set()).toLowerCase().replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ').replaceAll('"', '');
    const tables = new Set([...text.matchAll(agentWrite)].map((match) => match[1]));
    const steps = tables.size > 0 ? ['寫入 ' + [...tables].join('、')] : [];
    if (/\bpg_advisory_xact_lock\b/.test(text) && [...below((query.type === 'Identifier' && given(query)) || query)].some((part) =>
      (part.type === 'Literal' && String(part.value).includes(membershipKey))
      || (part.type === 'TemplateElement' && part.value.raw.includes(membershipKey)))) steps.unshift('成員鎖（' + membershipKey + '）');
    return act(node, state, steps, agentRowLock.test(text) ? 'br_authz_agent_lock' : null);
  };
  /** Reads a function's body from `state`; returns the state after it. */
  const invoke = (fn, state) => {
    const outer = frame;
    frame = { returned: undefined, targets: [] };
    const end = join(flow(fn.body, state), frame.returned);
    frame = outer;
    return end;
  };
  /** What a function does when nothing is locked before it: its steps, any lock in it, and the state it ends in. */
  const summary = (fn) => {
    const known = summaries.get(fn);
    if (known) return known;
    const made = { steps: new Set(), held: null, end: null };
    summaries.set(fn, made);
    const outer = [unit, attempts];
    [unit, attempts] = [made, []];
    made.end = invoke(fn, null);
    [unit, attempts] = outer;
    return made;
  };
  /** A call of a function of this file, reported at the call. */
  const follow = (node, name, fn, state) => {
    const { steps, held, end } = summary(fn);
    const label = (name ?? '這個函式') + '()';
    const after = act(node, state, [...steps], end ? label : null, label + '（裡面有：' + [...steps].join('、') + '）');
    if (held) locked(node, label, state);
    return end === undefined ? undefined : after;
  };
  const callback = ({ node, fn }, state) => plain(node) === fn ? invoke(fn, state) : follow(node, origin(node).name, fn, state);

  const call = (node, before) => {
    let callee = plain(node.callee);
    if (['call', 'apply'].includes(memberName(callee))) callee = plain(callee.object);
    const { name, of } = origin(callee);
    let state = flow(callee.type === 'MemberExpression' ? callee.object : callee, before);
    const callbacks = [];
    for (const argument of node.arguments) {
      const fn = functionOf(argument);
      if (fn) callbacks.push({ node: argument, fn });
      else state = flow(argument, state);
    }
    if (state === undefined) return undefined;
    for (const part of [callee.type === 'MemberExpression' ? plain(callee.object) : callee, ...node.arguments.map(plain)]) {
      if (part.type === 'Identifier' && given(part)) state = runSql(node, part, state);
    }
    if (opensTransaction(node, name, callbacks)) return state;
    // .then(one, other): one of them runs.
    if (['then', 'catch', 'finally'].includes(name)) return join(state, ...callbacks.map((part) => callback(part, state)));
    const start = state;
    for (const part of callbacks) {
      const once = join(state, callback(part, state));
      if (eachItem.has(name) && once && !state) callback(part, once);
      state = once;
    }
    if (name === 'lockMembership') return act(node, state, [memberLockStep]);
    if (name === 'record' && of && origin(of).name === 'audit') return act(node, state, [auditStep]);
    if (agentRowLocks.has(name) || (of && origin(of).name === 'sync' && /^lock\w*Agent/.test(name ?? ''))
      || (agentMarks.has(name) && node.arguments.some((argument) => holdsAgent(argument)))) return act(node, state, [], name + '()');
    if (tableWrites.has(name) && node.arguments.length > 0) {
      const table = agentWritten.exec(keyName(plain(node.arguments[0]), true) ?? '')?.[1];
      return act(node, state, table ? ['寫入 ' + table] : []);
    }
    const own = functionOf(callee);
    if (own === callee) return invoke(own, state);
    // The order of a helper's own steps and of the callback it runs is not known: each is read from the state before the call.
    if (own) {
      const after = follow(node, name ?? (callee.property && partName(callee.property, callee.computed)), own, start);
      return after === undefined ? undefined : join(state, after);
    }
    if (!Object.hasOwn(agentChangeHelpers, name ?? '')) return state;
    const { steps, marks } = agentChangeHelpers[name];
    return act(node, state, steps, marks ? name + '()' : null, name + '()（裡面有：' + steps.join('、') + '）');
  };
  const aimedAt = (node, target, read) => {
    frame.targets.push(target);
    const end = read();
    frame.targets.pop();
    return end;
  };
  const labelOf = (node) => node.parent.type === 'LabeledStatement' ? node.parent.label.name : null;
  const loop = (node, before) => {
    const target = { label: labelOf(node), loop: true, broken: undefined, continued: undefined };
    const testLast = node.type === 'DoWhileStatement';
    const start = flow(node.type === 'ForStatement' ? node.init : node.right, before);
    const round = (state) => {
      const body = join(flow(node.body, testLast ? state : flow(node.test, state)), target.continued);
      const next = flow(node.update, body);
      return testLast ? flow(node.test, next) : next;
    };
    const end = aimedAt(node, target, () => {
      const first = round(start);
      return first && !start ? round(first) : first;
    });
    return testLast ? join(end, target.broken) : join(start, end, target.broken);
  };
  /** The state after `node`, read from `state`. */
  function flow(node, state) {
    if (!node || state === undefined || /Function|^Class/.test(node.type)) return state;
    switch (node.type) {
      case 'IfStatement':
      case 'ConditionalExpression': {
        const tested = flow(node.test, state);
        return join(flow(node.consequent, tested), flow(node.alternate, tested));
      }
      case 'LogicalExpression': {
        const left = flow(node.left, state);
        return join(left, flow(node.right, left));
      }
      // a?.b(): the call may not run.
      case 'ChainExpression': return join(flow(node.expression, state), state);
      case 'ReturnStatement':
        frame.returned = join(frame.returned, flow(node.argument, state));
        return undefined;
      case 'ThrowStatement':
        flow(node.argument, state);
        return undefined;
      case 'BreakStatement':
      case 'ContinueStatement': {
        const kind = node.type === 'BreakStatement' ? 'broken' : 'continued';
        const target = frame.targets.findLast((at) => node.label ? at.label === node.label.name
          : at.loop || (at.choice && kind === 'broken'));
        if (target) target[kind] = join(target[kind], state);
        return undefined;
      }
      case 'LabeledStatement': {
        if (/^(For|While|DoWhile|Switch)/.test(node.body.type)) return flow(node.body, state);
        const target = { label: node.label.name, broken: undefined };
        return join(aimedAt(node, target, () => flow(node.body, state)), target.broken);
      }
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement':
      case 'WhileStatement':
      case 'DoWhileStatement': return loop(node, state);
      case 'SwitchStatement': {
        const target = { label: labelOf(node), choice: true, broken: undefined };
        let tested = flow(node.discriminant, state);
        const end = aimedAt(node, target, () => node.cases.reduce((fallen, option) => {
          tested = flow(option.test, tested);
          return option.consequent.reduce((at, statement) => flow(statement, at), join(tested, fallen));
        }, undefined));
        return join(end, target.broken, node.cases.some((option) => !option.test) ? undefined : tested);
      }
      case 'TryStatement': {
        const whole = { held: state }, block = { held: state };
        attempts.push(whole, block);
        const done = flow(node.block, state);
        attempts.pop();
        const caught = node.handler ? flow(node.handler.body, block.held) : undefined;
        attempts.pop();
        if (node.finalizer) flow(node.finalizer, whole.held);
        return flow(node.finalizer, join(done, caught));
      }
      case 'CallExpression': return call(node, state);
      case 'TaggedTemplateExpression': {
        const after = flow(node.quasi, state);
        return isSql(node) && !runsElsewhere(node) ? runSql(node, node, after) : after;
      }
      case 'NewExpression':
        return node.arguments.reduce((at, argument) => isFunction(argument) ? join(at, invoke(argument, at)) : flow(argument, at), state);
      default:
        return (source.visitorKeys[node.type] ?? []).flatMap((key) => node[key] ?? []).reduce((at, child) => flow(child, at), state);
    }
  }
  return (fn) => { summary(fn); };
}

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
    'agent-lock-last': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          early: '{{step}} 排在 {{lock}}（第 {{line}} 行，鎖住 Agent 的同步列 authz_sync）後面。同一個交易的順序是：Agent 列／成員鎖 → '
            + '產品資料（agents、agent_grants、agent_exclusions）→ audit 和通知 → Agent 同步列最後。'
            + '請把這一步搬到 {{lock}} 前面，或把 {{lock}} 搬到交易最後（在迴圈裡就搬到迴圈後面，前一輪鎖的也算）。'
            + '要先確認 Agent 的標記還在，用 sync.expectAgentMark(tx, tenantId, agentId)：它只記下來，第一次 markPending 或 pushInTransaction 時才鎖。',
        },
      },
      create(context) {
        const functions = [];
        const reported = new Set();
        const read = agentLockReader(context, (node, step, lock) => {
          if (reported.has(node)) return;
          reported.add(node);
          context.report({ node, messageId: 'early', data: { step, lock: lock.name, line: String(lock.line) } });
        });
        return {
          ':function'(node) {
            functions.push(node);
          },
          'Program:exit'() {
            for (const fn of functions) if (fn.body) read(fn);
          },
        };
      },
    },
    'agent-lock-home': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          elsewhere: 'br_authz_agent_lock 只寫在 apps/api/src/authz-sync.ts。這裡請改用 AuthzSync 的方法：推到 OpenFGA 用 '
            + 'sync.pushInTransaction(tx, tenantId, { type: \'agent\', id })，只標記用 sync.markPending(tx, tenantId, [{ type: \'agent\', id }])，'
            + '兩個都放在交易最後（產品資料和 audit 寫完之後）；要先確認標記還在，用 sync.expectAgentMark(tx, tenantId, agentId)。',
        },
      },
      create(context) {
        const check = (node, text) => {
          if (agentRowLock.test(text)) context.report({ node, messageId: 'elsewhere' });
        };
        return {
          Literal(node) {
            if (typeof node.value === 'string') check(node, node.value);
          },
          TemplateElement(node) {
            check(node, node.value.cooked ?? node.value.raw);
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
  {
    files: ['apps/api/src/**/*.ts'],
    ignores: notProduction,
    plugins: { br: plugin },
    rules: { 'br/agent-lock-last': 'error' },
  },
  {
    files: ['apps/api/src/**/*.ts'],
    // authz-sync.ts is where the agent's sync row is locked.
    ignores: [...notProduction, 'apps/api/src/authz-sync.ts'],
    plugins: { br: plugin },
    rules: { 'br/agent-lock-home': 'error' },
  },
];
