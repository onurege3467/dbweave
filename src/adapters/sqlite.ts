import { IDatabase } from '../core/IDatabase';
import sqlite3 from 'sqlite3';
import fs from 'fs';
import path from 'path';
import { SQLiteConfig } from '../core/types';
import { SchemaCache } from '../core/schemaCache';

/** Backtick-quoted identifier: unlike "x", an unknown name errors instead of becoming a string literal. */
const qi = (id: string) => '`' + String(id).replace(/`/g, '``') + '`';

export class SQLiteDatabase extends IDatabase {
  private db: sqlite3.Database;
  private _queue: Array<{ operation: () => Promise<any>; resolve: (val: any) => void; reject: (err: any) => void }> = [];
  private _isOpen: boolean = false;
  private _schema = new SchemaCache();

  constructor(config: SQLiteConfig) {
    super();
    if (!config || !config.path) throw new Error('SQLite "path" gereklidir.');
    const dir = path.dirname(config.path);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    
    // SQLite open is technically async but the object is returned immediately.
    // However, we simulate a queue to serialize operations strictly.
    this.db = new sqlite3.Database(config.path, (err) => {
      if (err) {
        this._flushQueueWithError(err);
      } else if (config.wal === false) {
        this._isOpen = true;
        this._flushQueue();
      } else {
        this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;', () => {
          this._isOpen = true;
          this._flushQueue();
        });
      }
    });
  }

  private _flushQueue() {
    while (this._queue.length > 0) {
      const item = this._queue.shift();
      if (item) item.operation().then(item.resolve).catch(item.reject);
    }
  }

  private _flushQueueWithError(error: any) {
    while (this._queue.length > 0) {
      const item = this._queue.shift();
      if (item) item.reject(error);
    }
  }

  private async _execute<T>(op: string, table: string, fn: () => Promise<T>): Promise<T> {
    const operation = async () => {
        const start = Date.now();
        const res = await fn().catch(e => {
          // Table changed outside dbweave: drop cached schema and retry once
          if (!/no such (table|column)|has no column/i.test(e?.message)) throw e;
          this._schema.forget(table);
          return fn();
        });
        this.recordMetric(op, table, Date.now() - start);
        return res;
    };

    if (this._isOpen) return operation();
    return new Promise((resolve, reject) => {
      this._queue.push({ operation, resolve, reject });
    });
  }

  async query(sql: string, params: any[] = []): Promise<any> {
    return new Promise((resolve, reject) => {
      const s = sql.trim().toUpperCase();
      if (s.startsWith('SELECT') || s.startsWith('PRAGMA')) {
        this.db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows));
      } else {
        this.db.run(sql, params, function (err) { err ? reject(err) : resolve({ changes: this.changes, lastID: this.lastID }); });
      }
    });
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
      const res = await this.query(sql, Object.values(data).map(v => typeof v === 'object' ? JSON.stringify(v) : v));
      return res.lastID;
    });
    await this.runHooks('afterInsert', table, { _id: id, ...data });
    return id;
  }

  async update(table: string, data: any, where: any): Promise<number> {
    await this.runHooks('beforeUpdate', table, { data, where });
    return this._execute('update', table, async () => {
      await this.ensureTable(table, { ...data, ...where });
      const set = Object.keys(data).map(k => `${qi(k)} = ?`).join(',');
      const { whereClause, values: whereValues } = this._buildWhereClause(where);
      const sql = `UPDATE ${qi(table)} SET ${set} ${whereClause}`;
      const res = await this.query(sql, [...Object.values(data).map(v => typeof v === 'object' ? JSON.stringify(v) : v), ...whereValues]);
      return res.changes;
    });
  }

  async delete(table: string, where: any): Promise<number> {
    await this.runHooks('beforeDelete', table, where);
    return this._execute('delete', table, async () => {
      await this.ensureTable(table, where);
      const { whereClause, values } = this._buildWhereClause(where);
      const sql = `DELETE FROM ${qi(table)} ${whereClause}`;
      const res = await this.query(sql, values);
      return res.changes;
    });
  }

  async select<T = any>(table: string, where: any = null): Promise<T[]> {
    return this._execute('select', table, async () => {
      await this.ensureTable(table, where || {});
      const { whereClause, values } = this._buildWhereClause(where);
      const rows = await this.query(`SELECT * FROM ${qi(table)} ${whereClause}`, values);
      return rows.map((r: any) => {
        const nr: any = {};
        for (const k in r) { try { nr[k] = JSON.parse(r[k]); } catch { nr[k] = r[k]; } }
        return nr as T;
      });
    });
  }

  async selectOne<T = any>(table: string, where: any = null): Promise<T | null> {
    const res = await this.select<T>(table, where);
    return res[0] || null;
  }

  async set(table: string, data: any, where: any): Promise<any> {
    const ex = await this.selectOne(table, where);
    return ex ? this.update(table, data, where) : this.insert(table, { ...where, ...data });
  }

  async bulkInsert(table: string, dataArray: any[]): Promise<number> {
    if (!dataArray.length) return 0;
    const { keys, sample } = await this.prepareBulk(table, dataArray);
    const count = await this._execute('bulkInsert', table, async () => {
      await this.ensureTable(table, sample);
      await this.query('BEGIN TRANSACTION');
      try {
        await new Promise<void>((resolve, reject) => {
          let firstError: any = null;
          const keep = (e: any) => { if (e && !firstError) firstError = e; };
          // A failed prepare never calls the run/finalize callbacks, so reject right here
          const stmt = this.db.prepare(`INSERT INTO ${qi(table)} (${keys.map(k => qi(k)).join(',')}) VALUES (${keys.map(() => '?').join(',')})`, e => e && reject(e));
          for (const d of dataArray) stmt.run(keys.map(k => d[k] === undefined ? null : typeof d[k] === 'object' ? JSON.stringify(d[k]) : d[k]), keep);
          // finalize is queued after every run, so we settle only once all rows are done
          stmt.finalize(e => { keep(e); firstError ? reject(firstError) : resolve(); });
        });
        await this.query('COMMIT');
        return dataArray.length;
      } catch (error) {
        await this.query('ROLLBACK').catch(() => {});
        throw error;
      }
    });
    await this.finishBulk(table, dataArray);
    return count;
  }

  async increment(table: string, incs: any, where: any): Promise<number> {
    return this._execute('increment', table, async () => {
      await this.ensureTable(table, where);
      const set = Object.keys(incs).map(f => `${qi(f)} = CAST(${qi(f)} AS NUMERIC) + ?`);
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
             this._isOpen = false;
             err ? reject(err) : resolve()
          }); 
      }); 
  }

  private _serializeValue(v: any): any {
    if (v instanceof Date) return v.toISOString().slice(0, 19).replace('T', ' ');
    return (typeof v === 'object' && v !== null) ? JSON.stringify(v) : v;
  }

  private _buildWhereClause(where: Record<string, any> | null): { whereClause: string; values: any[] } {
    if (!where) return { whereClause: '', values: [] };
    const safeWhere = where as Record<string, any>;
    const keys = Object.keys(safeWhere);
    if (!keys.length) return { whereClause: '', values: [] };
    return {
      whereClause: 'WHERE ' + keys.map(k => `${qi(k)} = ?`).join(' AND '),
      values: keys.map(k => this._serializeValue(safeWhere[k]))
    };
  }
}

export default SQLiteDatabase;