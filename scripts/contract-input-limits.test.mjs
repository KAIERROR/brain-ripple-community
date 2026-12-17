import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expect, test } from 'vitest';

const contractsDir = join(import.meta.dirname, '../packages/contracts/src');
const apiSrc = join(import.meta.dirname, '../apps/api/src');
// The same zod the contracts use (the repo root has none).
const { z } = await import(createRequire(join(contractsDir, 'index.ts')).resolve('zod'));
const { workGraph } = await import('../packages/contracts/src/work-graph.ts');

// String formats whose own pattern already has a fixed length.
const fixedFormats = new Set(['uuid', 'guid', 'ulid', 'cuid', 'cuid2', 'nanoid', 'xid', 'ksuid', 'datetime', 'date', 'time',
  'ipv4', 'ipv6', 'cidrv4', 'cidrv6', 'e164']);

const defOf = (schema) => schema._zod.def;
const checksOf = (def) => (def.checks ?? []).map((check) => check._zod.def);

/** Split a regex source on `|` outside groups and classes. */
function branches(source) {
  const out = [];
  let depth = 0, inClass = false, start = 0;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\') { i++; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') inClass = true;
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === '|' && depth === 0) { out.push(source.slice(start, i)); start = i + 1; }
  }
  out.push(source.slice(start));
  return out;
}

/** True when every match of the regex has a bounded length: each top-level branch is anchored at both ends and
 *  nothing repeats without an upper bound (`*`, `+`, `{n,}`). */
function regexIsBounded(regex) {
  if (regex.flags.includes('m')) return false;
  return branches(regex.source).every((branch) => {
    const trailingSlashes = /\\*\$$/.exec(branch)?.[0].length ?? 0; // `\$` is a literal dollar, not an anchor
    if (!branch.startsWith('^') || !branch.endsWith('$') || trailingSlashes % 2 === 0) return false;
    const body = branch.replace(/\\./g, 'x').replace(/\[[^\]]*\]/g, 'x');
    return !/[*+]|\{\d*,\}/.test(body);
  });
}

/** Paths of every string, array or record in `schema` without an upper limit. */
function unboundedFields(schema, path = '', seen = new Set()) {
  if (seen.has(schema)) return [];
  seen.add(schema);
  const def = defOf(schema);
  const checks = checksOf(def);
  const hasMax = checks.some((check) => check.check === 'max_length' || check.check === 'length_equals');
  const at = path;
  switch (def.type) {
    case 'string': {
      const bounded = hasMax || fixedFormats.has(def.format ?? '') || checks.some((check) =>
        check.check === 'string_format' && check.format === 'regex' && check.pattern instanceof RegExp && regexIsBounded(check.pattern));
      return bounded ? [] : [`${at}: string`];
    }
    case 'array':
      return [...(hasMax ? [] : [`${at}: array`]), ...unboundedFields(def.element, `${path}[]`, seen)];
    case 'object':
      return [
        ...Object.entries(def.shape).flatMap(([key, value]) =>
          unboundedFields(value, path ? `${path}.${key}` : key, seen)),
        ...(def.catchall && defOf(def.catchall).type !== 'never' ? unboundedFields(def.catchall, `${path}.*`, seen) : []),
      ];
    case 'record': {
      // Bounded only when the keys are: an enum or literal key set caps the entry count; or a refine counts the keys
      // and .meta({ maxProperties }) says so (contracts tableCells). The meta alone is no limit: without a refine it is flagged.
      const keyType = defOf(def.keyType).type;
      const maxProperties = schema.meta()?.maxProperties;
      const keysBounded = keyType === 'enum' || keyType === 'literal'
        || (Number.isInteger(maxProperties) && maxProperties > 0 && checks.some((check) => check.check === 'custom'));
      return [...(keysBounded ? [] : [`${at}: record`]), ...unboundedFields(def.valueType, `${path}{}`, seen)];
    }
    case 'union':
      return def.options.flatMap((option, i) => unboundedFields(option, `${path}|${i}`, seen));
    case 'intersection':
      return [...unboundedFields(def.left, path, seen), ...unboundedFields(def.right, path, seen)];
    case 'tuple':
      return [
        ...def.items.flatMap((item, i) => unboundedFields(item, `${path}[${i}]`, seen)),
        ...(def.rest ? [`${at}: array`] : []),
      ];
    case 'optional': case 'nullable': case 'default': case 'prefault': case 'readonly': case 'catch': case 'nonoptional':
      return unboundedFields(def.innerType, path, seen);
    case 'pipe':
      // z.preprocess(fn, schema) is a pipe from a transform: the schema after it is what bounds the input.
      return unboundedFields(defOf(def.in).type === 'transform' ? def.out : def.in, path, seen);
    case 'lazy':
      return unboundedFields(def.getter(), path, seen);
    case 'any': case 'unknown': case 'map': case 'set': case 'custom': case 'template_literal': case 'transform':
      return [`${at}: ${def.type}`];
    default: // number, boolean, enum, literal, date, null, never …: fixed size.
      return [];
  }
}

const sourceFiles = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
  entry.isDirectory() ? sourceFiles(join(dir, entry.name))
    : entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [join(dir, entry.name)] : []);

// A schema name, then any of .array() .partial() .optional() .nullable() .strict() .extend(…) .pick(…) .omit(…).
const schemaRef = String.raw`\b([A-Za-z_]\w*)(?:\.(?:array|partial|optional|nullable|strict|extend|pick|omit)\([^()]*\))*`;
/** Names the API parses requests with: `X.safeParse(`, `parse…(request|c.req.raw|…, X)`, and `X.parse(` of a body. */
function inputNamesIn(text) {
  const names = new Set();
  for (const match of text.matchAll(new RegExp(schemaRef + String.raw`\.safeParse\(`, 'g'))) names.add(match[1]);
  for (const match of text.matchAll(new RegExp(String.raw`\bparse\w*\((?:c\.req\.raw|request|req|c)\b[^,()]*(?:\([^()]*\))?[^,()]*,\s*` + schemaRef.slice(2) + String.raw`\s*\)`, 'g'))) names.add(match[1]);
  for (const match of text.matchAll(new RegExp(schemaRef + String.raw`\.parse\(\s*(?:await\s+)?(?:c\.req\.(?:json|query|param)|request\.json|readBody)\b`, 'g'))) names.add(match[1]);
  return names;
}
const LOCAL_SCHEMAS = [
  'cursorBody', // tables.ts: a page cursor the API wrote itself, decoded from base64url: { o: int 0..5000 }
  'dataLevelSchema', // contracts policy.ts dataLevel, imported under another name (an enum)
  'emptyBody', // promotions.ts: z.strictObject({}), a POST that takes no fields (nothing to bound)
  'groupMemberAdd', // agents.ts: { user_id: UserId }
  'input', // app.ts: workGraph[entity].input, walked below as workGraph.<entity>.input
  'isoDate', // tables.ts: z.iso.date() for a date cell, inside contracts' bounded cell values (a fixed-format string)
  'legacyDmSend', // dm.ts: contracts staffRequest under another name (walked as staffRequest)
  'listQuery', // agents.ts: { kind: agentKind enum }
  'noticeSchema', // realtime.ts: a database NOTIFY payload, not a request (ids and enums)
  'schema', // the parameter of readBody helpers (skills.ts, message-removal.ts, orchestration-routes.ts); callers pass contracts schemas
  'statusSchema', // app.ts: workGraph[entity].status, an enum
];
function inputNames() {
  const names = new Set();
  for (const file of sourceFiles(apiSrc)) for (const name of inputNamesIn(readFileSync(file, 'utf8'))) names.add(name);
  return names;
}

async function contractsExports() {
  const out = new Map();
  for (const file of readdirSync(contractsDir).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))) {
    const module = await import(join(contractsDir, file));
    for (const [name, value] of Object.entries(module)) {
      if (value instanceof z.ZodType && !out.has(name)) out.set(name, value);
    }
  }
  return out;
}

test('every request schema the API parses bounds its strings, arrays and records', async () => {
  const exported = await contractsExports();
  const inputs = new Map([...inputNames()].filter((name) => exported.has(name)).map((name) => [name, exported.get(name)]));
  // `entity.input.safeParse(` in app.ts: the work-graph create bodies.
  for (const [entity, spec] of Object.entries(workGraph)) inputs.set(`workGraph.${entity}.input`, spec.input);
  // The scan itself must keep working: these are request schemas today.
  for (const name of ['messageCreate', 'dmSend', 'agentCreate', 'scheduleCreate', 'eventsRequest', 'heartbeatRequest',
    'kbSourceCreate', 'taskListQuery', 'workGraph.goals.input']) expect(inputs.has(name), `scan lost ${name}`).toBe(true);
  expect(inputs.size).toBeGreaterThan(60);

  expect([...inputNames()].filter((name) => !exported.has(name)).sort(), '新的本機請求 schema：搬進 contracts，或確認有上限後加進這份清單並寫原因。')
    .toEqual(LOCAL_SCHEMAS);

  const problems = [...inputs].flatMap(([name, schema]) => unboundedFields(schema).map((field) => `${name}${field.startsWith(':') ? '' : '.'}${field}`));
  expect(problems, '輸入欄位要有上限：加 `.max(N)`，N 照 DB 的 CHECK 或規格（ID 用 ids.ts 的型別、固定選項用 z.enum）。'
    + '沒有上限，一筆過長的資料就會讓整批工作停擺（#196）。').toEqual([]);
});

test('the request bodies bound every field', async () => {
  const { dispatchReview, rollupNoteUpdate } = await import('../packages/contracts/src/dispatch.ts');
  expect(unboundedFields(dispatchReview)).toEqual([]);
  expect(unboundedFields(rollupNoteUpdate)).toEqual([]);
  // The limits the spec sets (§4): a review note 1..1000, a rollup note up to 4000, both trimmed.
  expect(dispatchReview.safeParse({ expected_version: 1, accept: false, note: 'x'.repeat(1000) }).success).toBe(true);
  expect(dispatchReview.safeParse({ expected_version: 1, accept: false, note: 'x'.repeat(1001) }).success).toBe(false);
  expect(dispatchReview.safeParse({ expected_version: 1, accept: false }).success).toBe(false);
  expect(dispatchReview.safeParse({ expected_version: 1, accept: false, note: '   ' }).success).toBe(false);
  expect(dispatchReview.safeParse({ expected_version: 1, accept: true }).success).toBe(true);
  expect(dispatchReview.safeParse({ accept: true }).success).toBe(false);
  expect(rollupNoteUpdate.safeParse({ expected_version: 1, note: 'x'.repeat(4000) }).success).toBe(true);
  expect(rollupNoteUpdate.safeParse({ expected_version: 1, note: 'x'.repeat(4001) }).success).toBe(false);
  expect(rollupNoteUpdate.safeParse({ expected_version: 1, note: null }).success).toBe(true);
});

// Blocks / passes: the walker itself.
test('flags strings, arrays and records without a limit, nested anywhere', () => {
  expect(unboundedFields(z.object({ name: z.string() }))).toEqual(['name: string']);
  expect(unboundedFields(z.object({ tags: z.string().max(20).array() }))).toEqual(['tags: array']);
  expect(unboundedFields(z.strictObject({ a: z.union([z.literal('x'), z.object({ b: z.string().optional() })]) })))
    .toEqual(['a|1.b: string']);
  expect(unboundedFields(z.object({ cron: z.string().trim().regex(/^(?:[\d*,/-]+\s+){4}[\d*,/-]+$/) })))
    .toEqual(['cron: string']);
  expect(unboundedFields(z.object({ id: z.string().regex(/^agt_[a-z]+$/) }))).toEqual(['id: string']);
  expect(unboundedFields(z.object({ id: z.string().regex(/^a|b$/) }))).toEqual(['id: string']);
  expect(unboundedFields(z.object({ id: z.string().regex(/^a$|^b+$/) }))).toEqual(['id: string']); // every branch counts
  expect(unboundedFields(z.object({ price: z.string().regex(/^\d{1,4}\$/) }))).toEqual(['price: string']); // `\$` is no anchor
  expect(unboundedFields(z.object({ line: z.string().regex(/^[a-z]{1,8}$/m) }))).toEqual(['line: string']); // m: per line
  expect(unboundedFields(z.object({ labels: z.record(z.string().max(10), z.string().max(10)) }))).toEqual(['labels: record']);
  // A maxProperties note without the refine that enforces it is no limit.
  expect(unboundedFields(z.object({ cells: z.record(z.string().max(10), z.number()).meta({ maxProperties: 30 }) }))).toEqual(['cells: record']);
  expect(unboundedFields(z.object({ raw: z.unknown() }))).toEqual(['raw: unknown']);
  expect(unboundedFields(z.object({ x: z.string().transform((s) => s.length).pipe(z.number()) }))).toEqual(['x: string']);
});

test('passes bounded strings, fixed formats, bounded regexes, enums and enum-keyed records', () => {
  expect(unboundedFields(z.strictObject({
    name: z.string().trim().min(1).max(80),
    id: z.uuid(),
    at: z.iso.datetime(),
    agent: z.string().regex(/^agt_[A-Za-z0-9_-]{1,64}$/),
    model: z.string().regex(/^$|^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/),
    key: z.string().regex(/^(approve|assign):(core|inner)$/),
    cursor: z.string().regex(/^\d{4}\|(msg|dmm)_[a-z]{1,64}$/),
    kind: z.enum(['a', 'b']),
    ids: z.uuid().array().max(50),
    labels: z.partialRecord(z.enum(['core', 'inner']), z.string().max(20)),
    limit: z.coerce.number().int().max(100),
    cells: z.record(z.string().max(10), z.number()).refine((cells) => Object.keys(cells).length <= 30).meta({ maxProperties: 30 }),
  }))).toEqual([]);
});

test('walks through z.preprocess and flags custom and template literal schemas', () => {
  const trim = (value) => (typeof value === 'string' ? value.trim() : value);
  expect(unboundedFields(z.object({ q: z.preprocess(trim, z.string()) }))).toEqual(['q: string']);
  expect(unboundedFields(z.object({ q: z.preprocess(trim, z.string().max(80)) }))).toEqual([]);
  expect(unboundedFields(z.object({ q: z.custom((value) => typeof value === 'string') }))).toEqual(['q: custom']);
  expect(unboundedFields(z.object({ q: z.templateLiteral(['agt_', z.string()]) }))).toEqual(['q: template_literal']);
});

test('finds request schemas in each way the API parses a request', () => {
  const found = (text) => [...inputNamesIn(text)];
  expect(found('const parsed = messageCreate.safeParse(await c.req.json());')).toEqual(['messageCreate']);
  expect(found('const r = memberAdd.array().safeParse(body);')).toEqual(['memberAdd']);
  expect(found('const input = await parse(c.req.raw, staffRequest);')).toEqual(['staffRequest']);
  expect(found('const body = await parseBody(c.req.raw, agentUpdate.partial());')).toEqual(['agentUpdate']);
  expect(found('const q = parseQuery(c, taskListQuery);')).toEqual(['taskListQuery']);
  expect(found('const input = kbSourceCreate.parse(await readBody(c));')).toEqual(['kbSourceCreate']);
  expect(found('const q = listQuery.parse(c.req.query());')).toEqual(['listQuery']);
  expect(found('const row = recordSchema.parse(dbRow);')).toEqual([]); // parsing what the database returned is no request
});
