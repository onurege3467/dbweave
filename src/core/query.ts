/**
 * Shared query core: every adapter turns `where` into the same tree, then either
 * filters rows in memory (matchRow), builds SQL (toSql) or a Mongo filter (toMongo).
 */

export type Where = Record<string, any> | null | undefined;

export interface Cond { field: string; op: '$eq'; value: any }
export type QueryNode = Cond | { and: QueryNode[] };

/** Parses and validates a where object. Returns null when it matches everything. */
export function normalize(where: Where): QueryNode | null {
  if (!where) return null;
  const parts: QueryNode[] = [];
  for (const field of Object.keys(where)) {
    if (where[field] === undefined) continue;
    parts.push({ field, op: '$eq', value: where[field] });
  }
  if (!parts.length) return null;
  return parts.length === 1 ? parts[0] : { and: parts };
}

/** Loose equality kept from earlier versions: 1 and "1" are equal. */
const looseEq = (a: any, b: any) => String(a) === String(b);

function test(row: any, c: Cond): boolean {
  return looseEq(row[c.field], c.value);
}

export function matchRow(row: any, node: QueryNode | null): boolean {
  if (!node) return true;
  if ('and' in node) return node.and.every(n => matchRow(row, n));
  return test(row, node);
}

/** Builds a row predicate once; use it in loops. */
export function matcher(where: Where): (row: any) => boolean {
  const node = normalize(where);
  return node ? row => matchRow(row, node) : () => true;
}

export interface SqlDialect {
  /** Quotes an identifier. */
  id(name: string): string;
  /** Placeholder for the n-th (1-based) parameter. */
  param(n: number): string;
  /** Converts a JS value into a bind value. */
  value(v: any): any;
}

/**
 * Builds a WHERE clause (with the keyword) and its bind values.
 * `offset` is the number of parameters already used before it (for $n placeholders).
 */
export function toSql(where: Where, d: SqlDialect, offset = 0): { clause: string; values: any[] } {
  const node = normalize(where);
  if (!node) return { clause: '', values: [] };
  const values: any[] = [];
  const p = (v: any) => { values.push(d.value(v)); return d.param(offset + values.length); };
  const build = (n: QueryNode): string => {
    if ('and' in n) return n.and.map(x => build(x)).join(' AND ');
    return `${d.id(n.field)} = ${p(n.value)}`;
  };
  return { clause: 'WHERE ' + build(node), values };
}

/** Converts a where object into a MongoDB filter. `id` maps `_id` values (e.g. to ObjectId). */
export function toMongo(where: Where, id: (v: any) => any = v => v): Record<string, any> {
  const node = normalize(where);
  if (!node) return {};
  const out: Record<string, any> = {};
  const conds = 'and' in node ? node.and : [node];
  for (const c of conds as Cond[]) out[c.field] = c.field === '_id' ? id(c.value) : c.value;
  return out;
}
