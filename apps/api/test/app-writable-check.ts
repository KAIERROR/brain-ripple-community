
/** One registry row. */
export interface AppWritable {
  table: string;
  /** One column when readBy names a definer; several only when no definer mentions any of them. */
  columns: string[];
  /**
   * Every SECURITY DEFINER function whose source names both the table and the column, with what it does with the
   * value and why the API changing it is safe. Also the ones that only mention a same-named column of another table:
   * say so. The test fills nothing in: a definer that mentions it and is missing here is red.
   */
  readBy: Record<string, string>;
  /** Why the API role changing this column is safe: the policy, trigger or check that limits it, by name. */
  why: string;
}

/** A column brain_ripple_app may UPDATE (has_column_privilege, so through PUBLIC and role membership too). */
export interface Granted { table: string; column: string }
/** A SECURITY DEFINER function and the text it is matched against (definerTexts). */
export interface Definer { name: string; source: string }
/** One function or procedure from the catalog (one row per overload). */
export interface CatalogFunction {
  name: string;
  /** pg_get_functiondef, so a body in SQL-standard form (BEGIN ATOMIC, empty prosrc) is there too. */
  source: string;
  definer: boolean;
  /** The tables its triggers sit on, space-separated ('' when it is no trigger function). */
  triggerTables: string;
}

const fixHow = (table: string, column: string) =>
  `${table}.${column} 給了 app 角色 UPDATE：登記到 apps/api/test/app-writable/<功能>.ts，寫明哪些 definer 信任它。` +
  'definer 會照它改別的資料的話，改成由 definer 一次做完，或加只能從 NULL 寫一次的觸發器。';

const escape = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
 * A whole word in lower-cased definition text, the way Postgres' \m…\M sees words (letters, digits, underscore):
 * "user" does not match inside "user_id" or "current_user".
 */
export function mentions(source: string, word: string) {
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escape(word.toLowerCase())}(?![\\p{L}\\p{N}_])`, 'u').test(source);
}

/**
 * One text per SECURITY DEFINER name (overloads joined): its definitions, "-- trigger on <table>" for each table its
 * triggers sit on, and the definition of every plain function it reaches by name, transitively. Over-matches on
 * purpose: a plain function that only shares a word is pulled in too.
 */
export function definerTexts(functions: CatalogFunction[]): Definer[] {
  const byName = new Map<string, { sources: string[]; definer: boolean; tables: Set<string> }>();
  for (const fn of functions) {
    const entry = byName.get(fn.name) ?? { sources: [], definer: false, tables: new Set<string>() };
    entry.sources.push(fn.source);
    entry.definer ||= fn.definer;
    for (const table of fn.triggerTables.split(/\s+/).filter(Boolean)) entry.tables.add(table);
    byName.set(fn.name, entry);
  }
  const helpers = [...byName].filter(([, fn]) => !fn.definer).map(([name, fn]) =>
    ({ name, word: name.slice(name.lastIndexOf('.') + 1).toLowerCase(), source: fn.sources.join('\n') }));
  return [...byName].filter(([, fn]) => fn.definer).map(([name, fn]) => {
    const parts = [...fn.sources, ...[...fn.tables].sort().map((table) => `-- trigger on ${table}`)];
    const reached = new Set<string>();
    const queue = [fn.sources.join('\n').toLowerCase()];
    for (let text = queue.pop(); text !== undefined; text = queue.pop()) {
      for (const helper of helpers) {
        if (reached.has(helper.name) || !mentions(text, helper.word)) continue;
        reached.add(helper.name);
        parts.push(`-- calls ${helper.name}\n${helper.source}`);
        queue.push(helper.source.toLowerCase());
      }
    }
    return { name, source: parts.join('\n') };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

/** Definers whose definition names both the table and the column (case-insensitive, whole words). Over-matches on purpose. */
export function mentionedBy(definers: Definer[], table: string, column: string) {
  return definers
    .filter((definer) => {
      const source = definer.source.toLowerCase();
      return mentions(source, table) && mentions(source, column);
    })
    .map((definer) => definer.name)
    .sort();
}

/** Every reason the registry and the database disagree, one line each, each saying how to fix it. */
export function appWritableProblems(granted: Granted[], definers: Definer[], registry: AppWritable[]) {
  const problems: string[] = [];
  const key = (table: string, column: string) => `${table}.${column}`;
  const registered = new Map<string, AppWritable>();
  for (const row of registry) {
    if (row.columns.length === 0) problems.push(`${row.table}：登記列沒有欄位，刪掉或補上欄位`);
    if (row.why.trim().length < 20) {
      problems.push(`${row.table}.${row.columns.join(',')}：why 太短，寫出限制它的 policy、觸發器或檢查的名稱`);
    }
    const readers = Object.entries(row.readBy);
    if (readers.length > 0 && row.columns.length !== 1) {
      problems.push(`${row.table}.${row.columns.join(',')}：有 readBy 的列一列只放一個欄位，各欄分開寫 definer 怎麼用它`);
    }
    for (const [name, how] of readers) {
      if (how.trim().length < 20) problems.push(`${row.table}.${row.columns.join(',')}：readBy.${name} 太短，寫它拿這個值做什麼、為什麼安全`);
    }
    for (const column of row.columns) {
      const id = key(row.table, column);
      if (registered.has(id)) problems.push(`${id} 登記了兩次，留一列`);
      registered.set(id, row);
    }
  }
  const grantedKeys = new Set(granted.map((column) => key(column.table, column.column)));
  for (const column of granted) {
    const id = key(column.table, column.column);
    const row = registered.get(id);
    if (!row) {
      problems.push(fixHow(column.table, column.column));
      continue;
    }
    const mentioned = mentionedBy(definers, column.table, column.column);
    const listed = Object.keys(row.readBy).sort();
    const missing = mentioned.filter((name) => !listed.includes(name));
    if (missing.length) {
      problems.push(`${id}：${missing.join(', ')} 的原始碼提到這個表和欄位，沒列在 readBy` +
        '（原始碼也算它的觸發器掛的表、它直接或間接呼叫的一般函式）。' +
        '寫明它拿這個值做什麼；只是提到別的表的同名欄位也要寫出來，不要改比對規則。' +
        (row.columns.length > 1 ? `先把 ${column.column} 拆成自己一列。` : ''));
    }
    const stale = listed.filter((name) => !mentioned.includes(name));
    if (stale.length) {
      problems.push(`${id}：readBy 的 ${stale.join(', ')} 不是 SECURITY DEFINER，或原始碼已經不提這個表和欄位，從 readBy 刪掉`);
    }
  }
  for (const id of registered.keys()) {
    if (!grantedKeys.has(id)) problems.push(`${id} 登記了，但 app 角色已經不能 UPDATE 它（權限收回或欄位不在了）：從登記檔刪掉`);
  }
  return problems;
}
