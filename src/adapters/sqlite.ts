import { IDatabase, ownValue } from '../core/IDatabase';
import sqlite3 from 'sqlite3';
import fs from 'fs';
import path from 'path';
import { SQLiteConfig } from '../core/types';
import { SchemaCache } from '../core/schemaCache';
import { toSql, SqlDialect, sampleOf, sqlColumns, sqlTail, optionFields, SelectOptions } from '../core/query';

/** Backtick-quoted identifier: unlike "x", an unknown name errors instead of becoming a string literal. */
const qi = (id: string) => '`' + String(id).replace(/`/g, '``') + '`';

/**
 * A column read as a number, NULL when it is not one. Without regex in SQLite, decimal text is checked
 * with GLOB: optional sign, digits with at most one dot, optional exponent (CAST alone turns 'abc' into 0).
 */
const sqliteNum = (c: string): string => {
  const t = `trim(${c})`;
  const u = `lower(CASE WHEN substr(${t}, 1, 1) IN ('+', '-') THEN substr(${t}, 2) ELSE ${t} END)`;
  const v = `replace(replace(${u}, 'e+', 'e'), 'e-', 'e')`;
  const ok = ["GLOB '*[0-9]*'", "NOT GLOB '*[^0-9.e]*'", "NOT GLOB '*.*.*'", "NOT GLOB '*e*e*'", "NOT GLOB '*e*.*'",
    "NOT GLOB 'e*'", "NOT GLOB '.e*'", "NOT GLOB '*e'"].map(g => `${v} ${g}`).join(' AND ');
  return `(CASE WHEN typeof(${c}) IN ('integer', 'real') THEN ${c} WHEN typeof(${c}) = 'text' AND ${ok} THEN CAST(${t} AS REAL) END)`;
};

/** Date text as releases before 1.0 wrote it (still matched by Date filters). */
const legacyDate = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ');

export class SQLiteDatabase extends IDatabase {
  private db: sqlite3.Database;
  private _ready: Promise<void>;
  private _schema = new SchemaCache();
  /** True while a transaction holds the connection. */
  private _txOpen = false;

  constructor(config: SQLiteConfig) {
    super();
    if (!config || !config.path) throw new Error('SQLite "path" gereklidir.');
    const dir = path.dirname(config.path);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    
    // Opening is async; every operation awaits it, and an open error rejects them all.
    let opened!: () => void, failed!: (e: any) => void;
    this._ready = new Promise<void>((res, rej) => { opened = res; failed = rej; });
    this._ready.catch(() => {}); // surfaced through operations, not as an unhandled rejection
    this.db = new sqlite3.Database(config.path, (err) => {
      if (err) return failed(err);
      if (config.wal === false) return opened();
      // WAL is an optimization: if it cannot be enabled, keep the current journal mode
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;', () => opened());
    });
  }

  private async _execute<T>(op: string, table: string, fn: () => Promise<T>): Promise<T> {
    // re-check after waking: a transaction may have opened between the wait and this statement
    do await this._ready; while (this._txOpen && this._txHooks === null);
    const start = Date.now();
    const res = await fn().catch(e => {
      // Table changed outside dbweave: drop cached schema and retry once
      if (!/no such (table|column)|has no column/i.test(e?.message)) throw e;
      this._schema.forget(table);
      return fn();
    });
    this.recordMetric(op, table, Date.now() - start);
    return res;
  }

  /** Waits for any open transaction first, unless called through that transaction's own view. */
  async query(sql: string, params: any[] = []): Promise<any> {
    while (this._txOpen && this._txHooks === null) await this._ready;
    return this._raw(sql, params);
  }

  /** Runs a statement right away (transaction control only). */
  private _raw(sql: string, params: any[] = []): Promise<any> {
    return new Promise((resolve, reject) => {
      const s = sql.trim().toUpperCase();
      if (s.startsWith('SELECT') || s.startsWith('PRAGMA')) {
        this.db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows));
      } else {
        this.db.run(sql, params, function (err) { err ? reject(err) : resolve({ changes: this.changes, lastID: this.lastID }); });
      }
    });
  }

  /** One connection: other operations wait until the transaction ends. Use `tx` inside, never `db`. */
  async transaction<R>(fn: (tx: IDatabase) => Promise<R>): Promise<R> {
    let tx!: this;
    const res = await this.exclusive('_ready', async open => {
      this._txOpen = true;
      try {
        await this._raw('BEGIN IMMEDIATE');
        tx = this.txView({ _ready: open });
        return await this.runTx(tx, fn, () => this._raw('COMMIT'), () => {
          this._schema = new SchemaCache(); // DDL is transactional here: tables or columns it created are gone
          return this._raw('ROLLBACK').catch(() => {});
        });
      } finally { this._txOpen = false; }
    });
    await this.afterCommit(tx);
    return res;
  }

  async ensureTable(table: string, data: any = {}): Promise<void> {
    const keys = Object.keys(data);
    let missing = this._schema.missing(table, keys);
    if (missing && !missing.length) return;
    if (!missing) {
      const info: any[] = await this.query(`PRAGMA table_info(${qi(table)})`);
      if (!info.length) {
        const defs = keys.filter(k => k !== '_id').map(k => `${qi(k)} TEXT`);
        await this.query(`CREATE TABLE IF NOT EXISTS ${qi(table)} (_id INTEGER PRIMARY KEY AUTOINCREMENT${defs.length ? ', ' + defs.join(',') : ''})`);
        this._schema.set(table, ['_id', ...keys]);
        return;
      }
      this._schema.set(table, info.map(c => c.name));
      missing = this._schema.missing(table, keys)!;
    }
    for (const key of missing) {
      await this.query(`ALTER TABLE ${qi(table)} ADD COLUMN ${qi(key)} TEXT`).catch(e => {
        if (!/duplicate column/i.test(e.message)) throw e;
      });
      this._schema.add(table, key);
    }
  }

  async insert(table: string, data: Record<string, any>): Promise<any> {
    await this.runHooks('beforeInsert', table, data);
    const id = await this._execute('insert', table, async () => {
      await this.ensureTable(table, data);
      const keys = Object.keys(data);
      const sql = `INSERT INTO ${qi(table)} (${keys.map(k => qi(k)).join(',')}) VALUES (${keys.map(() => '?').join(',')})`;
      const res = await this.query(sql, Object.values(data).map(v => this._serializeValue(v)));
      return res.lastID;
    });
    await this.runHooks('afterInsert', table, { _id: id, ...data });
    return id;
  }

  async update(table: string, data: any, where: any): Promise<number> {
    await this.runHooks('beforeUpdate', table, { data, where });
    const affected = await this._execute('update', table, async () => {
      await this.ensureTable(table, { ...data, ...sampleOf(where) });
      const set = Object.keys(data).map(k => `${qi(k)} = ?`).join(',');
      const { whereClause, values: whereValues } = this._buildWhereClause(where);
      const sql = `UPDATE ${qi(table)} SET ${set} ${whereClause}`;
      const res = await this.query(sql, [...Object.values(data).map(v => this._serializeValue(v)), ...whereValues]);
      return res.changes;
    });
    await this.runHooks('afterUpdate', table, { affected });
    return affected;
  }

  async delete(table: string, where: any): Promise<number> {
    await this.runHooks('beforeDelete', table, where);
    const affected = await this._execute('delete', table, async () => {
      await this.ensureTable(table, sampleOf(where));
      const { whereClause, values } = this._buildWhereClause(where);
      const sql = `DELETE FROM ${qi(table)} ${whereClause}`;
      const res = await this.query(sql, values);
      return res.changes;
    });
    await this.runHooks('afterDelete', table, { affected });
    return affected;
  }

  async select<T = any>(table: string, where: Record<string, any> | null = null, options?: SelectOptions): Promise<T[]> {
    return this._execute('select', table, async () => {
      await this.ensureTable(table, { ...optionFields(options), ...sampleOf(where) });
      const { whereClause, values } = this._buildWhereClause(where);
      const rows = await this.query(`SELECT ${sqlColumns(options, this._dialect)} FROM ${qi(table)} ${whereClause}${sqlTail(options, this._dialect)}`, values);
      return rows.map((r: any) => {
        const nr: any = {};
        for (const k in r) { try { nr[k] = JSON.parse(r[k]); } catch { nr[k] = r[k]; } }
        return nr as T;
      });
    });
  }

  async selectOne<T = any>(table: string, where: Record<string, any> | null = null, options?: SelectOptions): Promise<T | null> {
    const res = await this.select<T>(table, where, { ...options, limit: 1 });
    return res[0] || null;
  }
  async count(table: string, where: Record<string, any> | null = null): Promise<number> {
    return this._execute('count', table, async () => {
      await this.ensureTable(table, sampleOf(where));
      const { whereClause, values } = this._buildWhereClause(where);
      const rows = await this.query(`SELECT COUNT(*) AS n FROM ${qi(table)} ${whereClause}`, values);
      return Number(rows[0].n);
    });
  }


  async set(table: string, data: any, where: any): Promise<any> {
    const ex = await this.selectOne(table, where);
    return ex ? this.update(table, data, where) : this.insert(table, { ...where, ...data });
  }

  async bulkInsert(table: string, dataArray: any[]): Promise<number> {
    if (!dataArray.length) return 0;
    // beforeInsert hooks run first, outside the gate, so they may use the database
    const prep = { ...(await this.prepareBulk(table, dataArray)), ids: [] as number[] };
    // One connection: alone, a batch runs as its own transaction so no other statement can join it
    const count = this._txHooks === null
      ? await this.transaction<number>(tx => (tx as any)._bulkWrite(table, dataArray, prep))
      : await this._bulkWrite(table, dataArray, prep);
    await this.finishBulk(table, dataArray.map((d, i) => ({ _id: prep.ids[i], ...d }))); // after commit when standalone
    return count;
  }

  private async _bulkWrite(table: string, dataArray: any[], { keys, sample, ids }: { keys: string[]; sample: Record<string, any>; ids: number[] }): Promise<number> {
    return this._execute('bulkInsert', table, async () => {
      await this.ensureTable(table, sample);
      // A savepoint works both alone and inside a transaction
      await this.query('SAVEPOINT dbweave_bulk');
      try {
        await new Promise<void>((resolve, reject) => {
          let firstError: any = null;
          const keep = (e: any) => { if (e && !firstError) firstError = e; };
          // A failed prepare never calls the run/finalize callbacks, so reject right here
          const stmt = this.db.prepare(`INSERT INTO ${qi(table)} (${keys.map(k => qi(k)).join(',')}) VALUES (${keys.map(() => '?').join(',')})`, e => e && reject(e));
          try {
            dataArray.forEach((d, i) => stmt.run(keys.map(k => this._serializeValue(ownValue(d, k))), function (this: any, e: any) { keep(e); if (!e) ids[i] = this.lastID; }));
          } catch (e) {
            keep(e); // e.g. JSON.stringify on a circular value; stop queuing rows
          } finally {
            // finalize is queued after every run (and always releases the statement),
            // so we settle only once all queued rows are done
            stmt.finalize(e => { keep(e); firstError ? reject(firstError) : resolve(); });
          }
        });
        await this.query('RELEASE dbweave_bulk');
        return dataArray.length;
      } catch (error) {
        await this.query('ROLLBACK TO dbweave_bulk').catch(() => {});
        await this.query('RELEASE dbweave_bulk').catch(() => {});
        throw error;
      }
    });
  }

  async increment(table: string, incs: any, where: any): Promise<number> {
    return this._execute('increment', table, async () => {
      await this.ensureTable(table, sampleOf(where));
      const set = Object.keys(incs).map(f => `${qi(f)} = COALESCE(CAST(${qi(f)} AS NUMERIC), 0) + ?`);
      const { whereClause, values } = this._buildWhereClause(where);
      const sql = `UPDATE ${qi(table)} SET ${set} ${whereClause}`;
      const res = await this.query(sql, [...Object.values(incs), ...values]);
      return res.changes;
    });
  }

  async decrement(table: string, decs: any, where: any): Promise<number> {
    const incs: any = {};
    for (const k in decs) incs[k] = -decs[k];
    return this.increment(table, incs, where);
  }

  async close(): Promise<void> { 
      return new Promise((resolve, reject) => {
          this.db.close(err => {
             err ? reject(err) : resolve()
          }); 
      }); 
  }

  private _serializeValue(v: any): any {
    if (v === undefined) return null;
    if (v instanceof Date) return v.toISOString(); // full UTC ISO, as every other adapter stores it
    return (typeof v === 'object' && v !== null) ? JSON.stringify(v) : v;
  }

  private readonly _dialect: SqlDialect = { id: qi, param: () => '?', value: v => this._serializeValue(v), num: sqliteNum, noLimit: '-1', legacyDate };

  private _buildWhereClause(where: Record<string, any> | null): { whereClause: string; values: any[] } {
    const { clause, values } = toSql(where, this._dialect);
    return { whereClause: clause, values };
  }

}

export default SQLiteDatabase;