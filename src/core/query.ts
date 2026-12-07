/**
 * Shared query core: every adapter turns `where` into the same tree, then either
 * filters rows in memory (matchRow), builds SQL (toSql) or a Mongo filter (toMongo).
 *
 *   { age: { $gte: 18 }, role: { $in: ['a', 'b'] }, $or: [{ x: 1 }, { y: { $exists: false } }] }
 */

export type Where = Record<string, any> | null | undefined;

export const OPERATORS = ['$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$nin', '$like', '$exists'] as const;
export type Operator = typeof OPERATORS[number];

export interface Cond {
  field: string; op: Operator; value: any;
  /** Compiled $like pattern (in-memory). */
  like?: (s: string) => boolean;
}
export type QueryNode = Cond | { and: QueryNode[] } | { or: QueryNode[] };

const isOpObject = (v: any): v is Record<string, any> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) &&
  Object.keys(v).length > 0 && Object.keys(v).every(k => k.startsWith('$'));

function condsFor(field: string, value: any): Cond[] {
  if (!isOpObject(value)) return [{ field, op: '$eq', value }];
  const out: Cond[] = [];
  for (const op of Object.keys(value)) {
    if (!(OPERATORS as readonly string[]).includes(op)) throw new Error(`Unknown operator "${op}" on "${field}"`);
    const v = value[op];
    if ((op === '$in' || op === '$nin') && !Array.isArray(v)) throw new Error(`${op} on "${field}" needs an array`);
    if (op === '$like' && typeof v !== 'string') throw new Error(`$like on "${field}" needs a string`);
    const c: Cond = { field, op: op as Operator, value: op === '$exists' ? !!v : v };
    if (op === '$like') c.like = likeMatcher(v);
    out.push(c);
  }
  return out;
}

/** Parses and validates a where object. Returns null when it matches everything. */
export function normalize(where: Where): QueryNode | null {
  if (!where) return null;
  const parts: QueryNode[] = [];
  for (const key of Object.keys(where)) {
    const value = where[key];
    if (value === undefined) continue;
    if (key === '$or' || key === '$and') {
      if (!Array.isArray(value)) throw new Error(`${key} needs an array of conditions`);
      const kids = value.map(w => normalize(w) ?? { and: [] });
      parts.push(key === '$or' ? { or: kids } : { and: kids });
    } else if (key.startsWith('$')) {
      throw new Error(`Unknown top-level operator "${key}"`);
    } else {
      parts.push(...condsFor(key, value));
    }
  }
  if (!parts.length) return null;
  return parts.length === 1 ? parts[0] : { and: parts };
}

/** Field names a where refers to (for schema preparation; operators are not columns). */
export function fieldsOf(where: Where): string[] {
  const out = new Set<string>();
  const walk = (n: QueryNode | null) => {
    if (!n) return;
    if ('and' in n) n.and.forEach(walk);
    else if ('or' in n) n.or.forEach(walk);
    else out.add(n.field);
  };
  walk(normalize(where));
  return [...out];
}

/** A plain { field: sampleValue } object for schema preparation (types come from operands). */
export function sampleOf(where: Where): Record<string, any> {
  // null prototype: a field named e.g. `constructor` must not look already sampled
  const out: Record<string, any> = Object.create(null);
  const walk = (n: QueryNode) => {
    if ('and' in n) return n.and.forEach(walk);
    if ('or' in n) return n.or.forEach(walk);
    if (out[n.field] != null) return;
    const v = Array.isArray(n.value) ? n.value[0] : n.op === '$exists' ? null : n.value;
    out[n.field] = v === undefined ? null : v;
  };
  const node = normalize(where);
  if (node) walk(node);
  return out;
}

/** A where that is exactly { field: scalar } (fast paths such as direct key lookups). */
export function plainEq(where: Where, field: string): any {
  if (!where || !Object.prototype.hasOwnProperty.call(where, field)) return undefined;
  const v = where[field];
  return v !== null && typeof v === 'object' && !(v instanceof Date) ? undefined : v;
}

// ---------------- in-memory ----------------

/** Loose equality kept from earlier versions: 1 and "1" are equal; null matches null/missing. */
function looseEq(a: any, b: any): boolean {
  if (b === null || a == null) return a == null && b == null; // null only ever equals null (as in SQL), never the text 'null'
  if (b instanceof Date) b = b.toISOString();
  if (a instanceof Date) a = a.toISOString();
  return text(a) === text(b);
}

/** Text of a value for loose comparison; never throws (an object's own toString may not be callable). */
function text(v: any): string {
  if (v !== null && typeof v === 'object') { try { return String(v); } catch { return JSON.stringify(v); } }
  return String(v);
}

/** Decimal number syntax accepted in text values (same pattern as the SQL dialects use). */
export const NUMERIC_TEXT = /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/;

/** A value as a number: numbers and decimal text only (not '', hex, booleans); otherwise null. */
export function toNum(v: any): number | null {
  if (typeof v === 'number') return Number.isNaN(v) ? null : v;
  if (typeof v === 'string' && NUMERIC_TEXT.test(v)) return Number(v);
  return null;
}

/** Orders a stored value against an operand: numerically for numbers, as text otherwise. */
function cmp(a: any, b: any): number | null {
  if (a == null) return null;
  if (typeof b === 'number') {
    const n = toNum(a);
    return n === null || Number.isNaN(b) ? null : n - b;
  }
  if (b instanceof Date) {
    const t = new Date(a).getTime();
    return Number.isNaN(t) ? null : t - b.getTime();
  }
  const x = String(a), y = String(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** LIKE pattern as a regex source for MongoDB (runs on the server). Runs of % collapse into one .* */
export function likeToRegExp(pattern: string): RegExp {
  let src = '';
  for (const ch of pattern.replace(/%+/g, '%')) src += ch === '%' ? '.*' : ch === '_' ? '.' : ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${src}$`, 'is');
}

/**
 * Case-insensitive LIKE without regex backtracking: greedy wildcard matching that only ever
 * resumes from the last %, so it is O(text × pattern) worst case. `_` is one code point.
 */
export function likeMatcher(pattern: string): (s: string) => boolean {
  // split first, then fold each code point: '_' stays one original character even when its lowercase is longer
  // final sigma folds like sigma (whole-string lowercasing would have made 'ΟΣ' match 'ος')
  const fold = (t: string) => Array.from(t, c => c.toLowerCase().replace(/ς/g, 'σ'));
  const p = fold(pattern.replace(/%+/g, '%'));
  return (text: string) => {
    const s = fold(text);
    let i = 0, j = 0, star = -1, mark = 0;
    while (i < s.length) {
      if (j < p.length && p[j] !== '%' && (p[j] === '_' || p[j] === s[i])) { i++; j++; }
      else if (j < p.length && p[j] === '%') { star = j++; mark = i; }
      else if (star >= 0) { j = star + 1; i = ++mark; }
      else return false;
    }
    while (j < p.length && p[j] === '%') j++;
    return j === p.length;
  };
}

function test(row: any, c: Cond): boolean {
  const v = row[c.field];
  switch (c.op) {
    case '$eq': return looseEq(v, c.value);
    case '$ne': return !looseEq(v, c.value);
    case '$in': return c.value.some((x: any) => looseEq(v, x));
    case '$nin': return !c.value.some((x: any) => looseEq(v, x));
    case '$exists': return (v != null) === c.value;
    case '$like': return v != null && (c.like ?? likeMatcher(c.value))(String(v));
    default: {
      const d = cmp(v, c.value);
      if (d === null) return false;
      return c.op === '$gt' ? d > 0 : c.op === '$gte' ? d >= 0 : c.op === '$lt' ? d < 0 : d <= 0;
    }
  }
}

export function matchRow(row: any, node: QueryNode | null): boolean {
  if (!node) return true;
  if ('and' in node) return node.and.every(n => matchRow(row, n));
  if ('or' in node) return node.or.some(n => matchRow(row, n));
  return test(row, node);
}

/** Builds a row predicate once; use it in loops. */
export function matcher(where: Where): (row: any) => boolean {
  const node = normalize(where);
  return node ? row => matchRow(row, node) : () => true;
}

// ---------------- SQL ----------------

export interface SqlDialect {
  /** Quotes an identifier. */
  id(name: string): string;
  /** Placeholder for the n-th (1-based) parameter. */
  param(n: number): string;
  /** Converts a JS value into a bind value. */
  value(v: any): any;
  /** Expression reading a column as a number, NULL when it is not one (columns may be TEXT). */
  num?(col: string): string;
  /** Case-insensitive LIKE operator. Default: LIKE. */
  like?: string;
  /** Value for "no limit" when only OFFSET is given (Postgres: ALL, SQLite: -1). */
  noLimit?: string;
  /** Older text form of a Date in TEXT columns; Date filters then match rows in either form. */
  legacyDate?(d: Date): string;
}

const SQL_CMP: Record<string, string> = { $gt: '>', $gte: '>=', $lt: '<', $lte: '<=' };

/**
 * Builds a WHERE clause (with the keyword) and its bind values.
 * `offset` is the number of parameters already used before it (for $n placeholders).
 */
export function toSql(where: Where, d: SqlDialect, offset = 0): { clause: string; values: any[] } {
  const node = normalize(where);
  if (!node) return { clause: '', values: [] };
  const values: any[] = [];
  const p = (v: any) => { values.push(d.value(v)); return d.param(offset + values.length); };
  const legacy = (v: any): string | null => (v instanceof Date && d.legacyDate ? d.legacyDate(v) : null);
  const cond = (c: Cond): string => {
    const col = d.id(c.field);
    const l = legacy(c.value);
    switch (c.op) {
      case '$eq': return c.value === null ? `${col} IS NULL` : l ? `(${col} = ${p(c.value)} OR ${col} = ${p(l)})` : `${col} = ${p(c.value)}`;
      case '$ne': return c.value === null ? `${col} IS NOT NULL`
        : `(${col} IS NULL OR (${col} <> ${p(c.value)}${l ? ` AND ${col} <> ${p(l)}` : ''}))`;
      case '$in': case '$nin': {
        // null is a separate IS [NOT] NULL test: IN (NULL) never matches in SQL
        const vals = c.value.filter((v: any) => v != null).flatMap((v: any) => { const x = legacy(v); return x ? [v, x] : [v]; });
        const hasNull = c.value.some((v: any) => v == null);
        const list = vals.length ? `${col} ${c.op === '$in' ? 'IN' : 'NOT IN'} (${vals.map(p).join(', ')})` : '';
        if (c.op === '$in') return hasNull ? (list ? `(${col} IS NULL OR ${list})` : `${col} IS NULL`) : list || '1 = 0';
        return hasNull ? (list ? `(${col} IS NOT NULL AND ${list})` : `${col} IS NOT NULL`) : list ? `(${col} IS NULL OR ${list})` : '1 = 1';
      }
      case '$exists': return `${col} IS ${c.value ? 'NOT ' : ''}NULL`;
      case '$like': return `${col} ${d.like ?? 'LIKE'} ${p(c.value)}`;
      default: {
        if (l) {
          // ISO text and legacy text sort differently ('T' vs ' '), so each form compares against its own operand.
          // Legacy text has whole seconds: with milliseconds in the operand, >= becomes > and < becomes <=.
          const ms = (c.value as Date).getUTCMilliseconds() > 0;
          const lop = ms && c.op === '$gte' ? '>' : ms && c.op === '$lt' ? '<=' : SQL_CMP[c.op];
          const iso = `${col} LIKE '%T%'`; // ISO text (expanded years too); legacy text has no 'T'
          return `((${iso} AND ${col} ${SQL_CMP[c.op]} ${p(c.value)}) OR (NOT ${iso} AND ${col} ${lop} ${p(l)}))`;
        }
        const lhs = typeof c.value === 'number' && d.num ? d.num(col) : col;
        return `${lhs} ${SQL_CMP[c.op]} ${p(c.value)}`;
      }
    }
  };
  const build = (n: QueryNode): string => {
    if ('and' in n) return n.and.length ? `(${n.and.map(build).join(' AND ')})` : '1 = 1';
    if ('or' in n) return n.or.length ? `(${n.or.map(build).join(' OR ')})` : '1 = 0';
    return cond(n);
  };
  return { clause: 'WHERE ' + build(node), values };
}

// ---------------- MongoDB ----------------

/** Converts a where object into a MongoDB filter. `id` maps `_id` values (e.g. to ObjectId). */
export function toMongo(where: Where, id: (v: any) => any = v => v): Record<string, any> {
  const node = normalize(where);
  if (!node) return {};
  const val = (c: Cond, v: any) => (c.field === '_id' ? id(v) : v);
  const cond = (c: Cond): Record<string, any> => {
    switch (c.op) {
      // explicit $eq: an object operand stays a value instead of becoming query syntax
      case '$eq': return { [c.field]: { $eq: val(c, c.value) } };
      case '$in': case '$nin': return { [c.field]: { [c.op]: c.value.map((v: any) => val(c, v)) } };
      case '$exists': return { [c.field]: c.value ? { $ne: null } : { $eq: null } };
      case '$like': return { [c.field]: { $regex: likeToRegExp(c.value).source, $options: 'is' } };
      default: return { [c.field]: { [c.op]: val(c, c.value) } };
    }
  };
  const build = (n: QueryNode): Record<string, any> => {
    if ('and' in n) return n.and.length ? { $and: n.and.map(build) } : {};
    if ('or' in n) return n.or.length ? { $or: n.or.map(build) } : { _id: { $in: [] } };
    return cond(n);
  };
  return build(node);
}

// ---------------- select options ----------------

export type SortDirection = 'asc' | 'desc';

export interface SelectOptions {
  /** `{ age: 'desc', name: 'asc' }`, or a single field name (ascending). */
  orderBy?: Record<string, SortDirection> | string;
  limit?: number;
  offset?: number;
  /** Return only these fields. */
  fields?: string[];
}

const nonNegInt = (v: any, name: string) => {
  if (v === undefined) return undefined;
  if (!Number.isInteger(v) || v < 0) throw new Error(`${name} must be a non-negative integer`);
  return v as number;
};

/** Validated sort keys in order. */
export function sortKeys(opts?: SelectOptions): [string, SortDirection][] {
  const o = opts?.orderBy;
  if (!o) return [];
  const entries: [string, any][] = typeof o === 'string' ? [[o, 'asc']] : Object.entries(o);
  return entries.map(([f, dir]) => {
    const d = String(dir).toLowerCase();
    if (d !== 'asc' && d !== 'desc') throw new Error(`orderBy "${f}" must be "asc" or "desc"`);
    return [f, d];
  });
}

/**
 * A total order: numbers (and numeric text) first, compared numerically, then everything else as text;
 * null/missing last. Classifying each value on its own keeps mixed comparisons transitive.
 */
function sortCmp(a: any, b: any): number {
  if (a == null || b == null) return a == null ? (b == null ? 0 : 1) : -1;
  const x = toNum(a), y = toNum(b);
  if (x !== null && y !== null) return x - y;
  if (x !== null || y !== null) return x !== null ? -1 : 1;
  const s = String(a), t = String(b);
  return s < t ? -1 : s > t ? 1 : 0;
}

/** Validated `fields` option: a non-empty list of names, or undefined when omitted. */
export function fieldList(opts?: SelectOptions): string[] | undefined {
  const f = opts?.fields;
  if (f === undefined) return undefined;
  if (!Array.isArray(f) || !f.length || f.some(x => typeof x !== 'string' || !x)) throw new Error('fields must be a non-empty array of field names');
  return f;
}

/** Sort, page and project rows in memory (for adapters without a query engine). */
export function applyOptions<T = any>(rows: T[], opts?: SelectOptions): T[] {
  if (!opts) return rows;
  const keys = sortKeys(opts);
  const offset = nonNegInt(opts.offset, 'offset') ?? 0;
  const limit = nonNegInt(opts.limit, 'limit');
  let out = rows;
  if (keys.length) {
    out = [...out].sort((r1: any, r2: any) => {
      for (const [f, d] of keys) {
        const c = sortCmp(r1[f], r2[f]);
        if (c) return d === 'asc' ? c : (r1[f] == null || r2[f] == null ? c : -c); // nulls stay last
      }
      return 0;
    });
  }
  if (offset || limit !== undefined) out = out.slice(offset, limit === undefined ? undefined : offset + limit);
  const fields = fieldList(opts);
  if (fields) {
    out = out.map((r: any) => { const p: any = {}; for (const f of fields) if (f in r) p[f] = r[f]; return p; });
  }
  return out;
}

/** Column list for SELECT. */
export function sqlColumns(opts: SelectOptions | undefined, d: SqlDialect): string {
  const fields = fieldList(opts);
  return fields ? fields.map(f => d.id(f)).join(', ') : '*';
}

/** ORDER BY / LIMIT / OFFSET tail. Text columns sort numerically first (via d.num), then as text. */
export function sqlTail(opts: SelectOptions | undefined, d: SqlDialect): string {
  if (!opts) return '';
  let sql = '';
  const keys = sortKeys(opts);
  if (keys.length) {
    sql += ' ORDER BY ' + keys.map(([f, dir]) => {
      const col = d.id(f), up = dir.toUpperCase();
      // Same order as in memory: NULLs last either way; then numbers before text (reversed by DESC)
      const nulls = `CASE WHEN ${col} IS NULL THEN 1 ELSE 0 END, `;
      if (!d.num) return nulls + `${col} ${up}`;
      const n = d.num(col);
      // raw text order only among non-numbers: equal numbers ('2', '02') fall through to the next key
      return nulls + `CASE WHEN ${n} IS NULL THEN 1 ELSE 0 END ${up}, ${n} ${up}, CASE WHEN ${n} IS NULL THEN ${col} END ${up}`;
    }).join(', ');
  }
  const limit = nonNegInt(opts.limit, 'limit'), offset = nonNegInt(opts.offset, 'offset');
  // Validated integers are inlined: some drivers reject bound LIMIT/OFFSET in prepared statements
  if (limit !== undefined) sql += ` LIMIT ${limit}`;
  if (offset) sql += limit === undefined ? ` LIMIT ${d.noLimit ?? '18446744073709551615'} OFFSET ${offset}` : ` OFFSET ${offset}`;
  return sql;
}

/** Fields referenced by options, as null samples for schema preparation. */
export function optionFields(opts?: SelectOptions): Record<string, null> {
  const out: Record<string, null> = Object.create(null);
  for (const [f] of sortKeys(opts)) out[f] = null;
  for (const f of fieldList(opts) ?? []) out[f] = null;
  return out;
}
