/**
 * Remembers which tables/columns are known to exist so adapters skip
 * schema introspection on every query. Cleared per table on schema errors.
 */
export class SchemaCache {
  private tables = new Map<string, Set<string>>();

  /** Columns from `keys` not yet known for `table`; null if the table itself is unknown. */
  missing(table: string, keys: string[]): string[] | null {
    const cols = this.tables.get(table);
    if (!cols) return null;
    return keys.filter(k => k !== '_id' && !cols.has(k));
  }

  set(table: string, cols: Iterable<string>): void {
    this.tables.set(table, new Set(cols));
  }

  add(table: string, col: string): void {
    this.tables.get(table)?.add(col);
  }

  forget(table: string): void {
    this.tables.delete(table);
  }
}
