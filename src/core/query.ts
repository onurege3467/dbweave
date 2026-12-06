/**
 * Shared query core: every adapter turns `where` into the same tree, then either
 * filters rows in memory (matchRow), builds SQL (toSql) or a Mongo filter (toMongo).
 *
 *   { age: { $gte: 18 }, role: { $in: ['a', 'b'] }, $or: [{ x: 1 }, { y: { $exists: false } }] }
 */

export type Where = Record<string, any> | null | undefined;

export const OPERATORS = ['$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$nin', '$like', '$exists'] as const;
export type Operator = typeof OPERATORS[number];

export interface Cond { field: string; op: Operator; value: any }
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
    out.push({ field, op: op as Operator, value: op === '$exists' ? !!v : v });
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
  const out: Record<string, any> = {};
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
  if (!where) return undefined;
  const v = where[field];
  return v !== null && typeof v === 'object' && !(v instanceof Date) ? undefined : v;
}

// ---------------- in-memory ----------------

/** Loose equality kept from earlier versions: 1 and "1" are equal; null matches null/missing. */
function looseEq(a: any, b: any): boolean {
  if (b === null) return a == null;
  if (b instanceof Date) b = b.toISOString();
  if (a instanceof Date) a = a.toISOString();
  return String(a) === String(b);
}

/** Orders a stored value against an operand: numerically for numbers, as text otherwise. */
function cmp(a: any, b: any): number | null {
  if (a == null) return null;
  if (typeof b === 'number') {
    const n = typeof a === 'number' ? a : Number(a);
    return Number.isNaN(n) ? null : n - b;
  }
  if (b instanceof Date) {
    const t = new Date(a).getTime();
    return Number.isNaN(t) ? null : t - b.getTime();
  }
  const x = String(a), y = String(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function likeToRegExp(pattern: string): RegExp {
  let src = '';
  for (const ch of pattern) src += ch === '%' ? '.*' : ch === '_' ? '.' : ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${src}$`, 'is');
}

function test(row: any, c: Cond): boolean {
  const v = row[c.field];
  switch (c.op) {
    case '$eq': return looseEq(v, c.value);
    case '$ne': return !looseEq(v, c.value);
    case '$in': return c.value.some((x: any) => looseEq(v, x));
    case '$nin': return !c.value.some((x: any) => looseEq(v, x));
    case '$exists': return (v != null) === c.value;
    case '$like': return v != null && likeToRegExp(c.value).test(String(v));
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
  /** Expression reading a column as a number (columns may be TEXT). Default: the column itself. */
  num?(col: string): string;
  /** Case-insensitive LIKE operator. Default: LIKE. */
  like?: string;
  /** Value for "no limit" when only OFFSET is given (Postgres: ALL, SQLite: -1). */
  noLimit?: string;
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
  const cond = (c: Cond): string => {
    const col = d.id(c.field);
    switch (c.op) {
      case '$eq': return c.value === null ? `${col} IS NULL` : `${col} = ${p(c.value)}`;
      case '$ne': return c.value === null ? `${col} IS NOT NULL` : `(${col} IS NULL OR ${col} <> ${p(c.value)})`;
      case '$in': return c.value.length ? `${col} IN (${c.value.map(p).join(', ')})` : '1 = 0';
      case '$nin': return c.value.length ? `(${col} IS NULL OR ${col} NOT IN (${c.value.map(p).join(', ')}))` : '1 = 1';
      case '$exists': return `${col} IS ${c.value ? 'NOT ' : ''}NULL`;
      case '$like': return `${col} ${d.like ?? 'LIKE'} ${p(c.value)}`;
      default: {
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
      case '$eq': return { [c.field]: val(c, c.value) };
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

/** Numeric when both sides look numeric, text otherwise; null/missing sort last. */
function sortCmp(a: any, b: any): number {
  if (a == null || b == null) return a == null ? (b == null ? 0 : 1) : -1;
  const x = typeof a === 'number' ? a : Number(a), y = typeof b === 'number' ? b : Number(b);
  if (!Number.isNaN(x) && !Number.isNaN(y) && String(a).trim() !== '' && String(b).trim() !== '') return x - y;
  const s = String(a), t = String(b);
  return s < t ? -1 : s > t ? 1 : 0;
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
  if (opts.fields) {
    const fields = opts.fields;
    out = out.map((r: any) => { const p: any = {}; for (const f of fields) if (f in r) p[f] = r[f]; return p; });
  }
  return out;
}

/** Column list for SELECT. */
export function sqlColumns(opts: SelectOptions | undefined, d: SqlDialect): string {
  return opts?.fields?.length ? opts.fields.map(f => d.id(f)).join(', ') : '*';
}

/** ORDER BY / LIMIT / OFFSET tail. Text columns sort numerically first (via d.num), then as text. */
export function sqlTail(opts: SelectOptions | undefined, d: SqlDialect): string {
  if (!opts) return '';
  let sql = '';
  const keys = sortKeys(opts);
  if (keys.length) {
    sql += ' ORDER BY ' + keys.map(([f, dir]) => {
      const col = d.id(f), up = dir.toUpperCase();
      // NULLs last in both directions, matching the in-memory order
      const nulls = `CASE WHEN ${col} IS NULL THEN 1 ELSE 0 END, `;
      return nulls + (d.num ? `${d.num(col)} ${up}, ${col} ${up}` : `${col} ${up}`);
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
  const out: Record<string, null> = {};
  for (const [f] of sortKeys(opts)) out[f] = null;
  for (const f of opts?.fields ?? []) out[f] = null;
  return out;
}
