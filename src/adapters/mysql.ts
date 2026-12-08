import { IDatabase, ownValue } from '../core/IDatabase';
import mysql, { Pool } from "mysql2/promise";
import { MySQLConfig } from '../core/types';
import { SchemaCache } from '../core/schemaCache';
import { toSql, SqlDialect, sampleOf, sqlColumns, sqlTail, optionFields, SelectOptions } from '../core/query';

/** Quotes a MySQL identifier. */
const qi = (id: string | undefined) => '`' + String(id).replace(/`/g, '``') + '`';


export class MySQLDatabase extends IDatabase {
  private config: MySQLConfig;
  private pool: Pool | null = null;
  private _connected: boolean = false;
  private _schema = new SchemaCache();
  private _connectionPromise: Promise<Pool>;

  constructor(config: MySQLConfig) {
    super();
    this.config = config;

    this._connectionPromise = new Promise(async (resolve, reject) => {
      try {
        // with a URL the database is the one it names, which must exist
        if (!(config.url || config.uri)) {
          const connection = await mysql.createConnection(this._conn(false));
          await connection.query(`CREATE DATABASE IF NOT EXISTS ${qi(config.database)}`);
          await connection.end();
        }

        this.pool = mysql.createPool({
          ...this._conn(),
          waitForConnections: true,
          connectionLimit: config.poolSize || 15, // Balanced limit
          queueLimit: 0,
          enableKeepAlive: true,
          keepAliveInitialDelay: 10000
        });

        this._connected = true;
        resolve(this.pool);
      } catch (error) {
        reject(error);
      }
    });
    this._connectionPromise.catch(() => {}); // surfaced through operations, not as an unhandled rejection
  }

  private async _execute<T>(op: string, table: string, fn: () => Promise<T>): Promise<T> {
    const start = Date.now();
    const res = await fn().catch(e => {
      // Table changed outside dbweave: drop cached schema and retry once
      if (!['ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR'].includes(e?.code)) throw e;
      this._schema.forget(table);
      return fn();
    });
    this.recordMetric(op, table, Date.now() - start);
    return res;
  }

  async query(sql: string, params: any[] = []): Promise<any> {
    const pool = await this._connectionPromise;
    let retries = 3;
    while (retries > 0) {
      try {
        // query, not execute: a cached prepared statement keeps the parameter type of its first run,
        // so after `userID = 101` a later `userID = 'u2'` compared as a number ('u2' = 0 matched every text)
        const [rows] = await pool.query(sql, params);
        return rows;
      } catch (error: any) {
        if ((error.code === 'ER_CON_COUNT_ERROR' || error.message.includes('Too many connections')) && retries > 1) {
          retries--;
          await new Promise(r => setTimeout(r, 1000)); // Wait 1s and retry
          continue;
        }
        throw error;
      }
    }
  }

  /**
   * Runs `fn` on one pooled connection inside a transaction. Tables and columns it needs are created
   * on another connection (see _ddl), so they stay even if the transaction rolls back.
   */
  async transaction<R>(fn: (tx: IDatabase) => Promise<R>): Promise<R> {
    const conn = await (await this._connectionPromise).getConnection();
    const tx = this.txView({ _connectionPromise: Promise.resolve(conn) });
    let res: R;
    try {
      await conn.beginTransaction();
      res = await this.runTx(tx, fn, () => conn.commit(), () => conn.rollback().catch(() => {}));
    } finally {
      conn.release();
    }
    await this.afterCommit(tx);
    return res;
  }

  /**
   * MySQL commits a transaction implicitly on DDL, so inside one, schema changes run on their own
   * pooled connection and the transaction's writes stay atomic. If the transaction already holds the
   * table's lock, the change could never get it: it gives up after a few seconds instead of hanging.
   */
  /** Connection options: the URL if given, else host/port/credentials; `withDb` false leaves the database out. */
  private _conn(withDb = true): Record<string, any> {
    const c = this.config, url = c.url || c.uri;
    // mysql2 turns TLS on with an options object; it checks the hostname only with verifyIdentity
    const ssl = c.ssl === true ? { verifyIdentity: true } : c.ssl || undefined;
    if (url) return { uri: url, ...(ssl && { ssl }) };
    return { host: c.host || 'localhost', port: c.port || 3306, user: c.username, password: c.password, ...(withDb && { database: c.database }), ...(ssl && { ssl }) };
  }

  private async _ddl(sql: string, table: string): Promise<void> {
    if (this._txHooks === null) { await this.query(sql); return; }
    // A dedicated connection, outside the pool: transactions holding every pool slot cannot starve it
    const conn = await mysql.createConnection({ ...this._conn(), connectTimeout: 5000 });
    try {
      await conn.query('SET SESSION lock_wait_timeout = 5');
      await conn.query(sql);
    } catch (e: any) {
      if (e?.code !== 'ER_LOCK_WAIT_TIMEOUT') throw e;
      throw new Error(`Cannot change the schema of "${table}" inside a transaction that already used it (MySQL DDL needs the table lock); write a row with these columns before the transaction`);
    } finally {
      await conn.end().catch(() => conn.destroy());
    }
  }

  async ensureTable(table: string, data: any = {}): Promise<void> {
    const keys = Object.keys(data);
    let missing = this._schema.missing(table, keys);
    if (missing && !missing.length) return;
    if (!missing) {
      const cols: any[] = await this.query(
        'SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
      if (!cols.length) {
        const defs = keys.filter(k => k !== '_id').map(k => `${qi(k)} TEXT`);
        await this._ddl(`CREATE TABLE IF NOT EXISTS ${qi(table)} (_id INT PRIMARY KEY AUTO_INCREMENT${defs.length ? ', ' + defs.join(', ') : ''}) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`, table);
        this._schema.set(table, ['_id', ...keys]);
        return;
      }
      this._schema.set(table, cols.map(c => c.c));
      missing = this._schema.missing(table, keys)!;
    }
    for (const key of missing) {
      await this._ddl(`ALTER TABLE ${qi(table)} ADD COLUMN ${qi(key)} TEXT`, table).catch(e => {
        if (e.code !== 'ER_DUP_FIELDNAME') throw e;
      });
      this._schema.add(table, key);
    }
  }

  async insert(table: string, data: Record<string, any>): Promise<any> {
    await this.runHooks('beforeInsert', table, data);
    const id = await this._execute('insert', table, async () => {
      await this.ensureTable(table, data);
      const keys = Object.keys(data);
      const sql = `INSERT INTO ${qi(table)} (${keys.map(k => `${qi(k)}`).join(",")}) VALUES (${keys.map(() => '?').join(",")})`;
      const result = await this.query(sql, Object.values(data).map(v => this._serializeValue(v)));
      return result.insertId;
    });
    await this.runHooks('afterInsert', table, { _id: id, ...data });
    return id;
  }

  async update(table: string, data: Record<string, any>, where: Record<string, any>): Promise<number> {
    await this.runHooks('beforeUpdate', table, { data, where });
    const affected = await this._execute('update', table, async () => {
      await this.ensureTable(table, { ...data, ...sampleOf(where) });
      const set = Object.keys(data).map(k => `${qi(k)} = ?`).join(", ");
      const { whereClause, values } = this._buildWhereClause(where);
      const sql = `UPDATE ${qi(table)} SET ${set} ${whereClause}`;
      const result = await this.query(sql, [...Object.values(data).map(v => this._serializeValue(v)), ...values]);
      return result.affectedRows;
    });
    await this.runHooks('afterUpdate', table, { affected });
    return affected;
  }

  async delete(table: string, where: Record<string, any>): Promise<number> {
    await this.runHooks('beforeDelete', table, where);
    const affected = await this._execute('delete', table, async () => {
      await this.ensureTable(table, sampleOf(where));
      const { whereClause, values } = this._buildWhereClause(where);
      const result = await this.query(`DELETE FROM ${qi(table)} ${whereClause}`, values);
      return result.affectedRows;
    });
    await this.runHooks('afterDelete', table, { affected });
    return affected;
  }

  async select<T = any>(table: string, where: Record<string, any> | null = null, options?: SelectOptions): Promise<T[]> {
    return this._execute('select', table, async () => {
      await this.ensureTable(table, { ...optionFields(options), ...sampleOf(where) });
      const { whereClause, values } = this._buildWhereClause(where);
      const rows = await this.query(`SELECT ${sqlColumns(options, this._dialect)} FROM ${qi(table)} ${whereClause}${sqlTail(options, this._dialect)}`, values);
      return rows.map((row: any) => {
        const nr: any = {};
        for (const k in row) { try { nr[k] = JSON.parse(row[k]); } catch { nr[k] = row[k]; } }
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


  async set(table: string, data: Record<string, any>, where: Record<string, any>): Promise<any> {
    const existing = await this.selectOne(table, where);
    return existing ? this.update(table, data, where) : this.insert(table, { ...where, ...data });
  }

  async bulkInsert(table: string, dataArray: Record<string, any>[]): Promise<number> {
    if (!dataArray.length) return 0;
    const { keys, sample } = await this.prepareBulk(table, dataArray);
    const affected = await this._execute('bulkInsert', table, async () => {
      await this.ensureTable(table, sample);
      const placeholders = dataArray.map(() => `(${keys.map(() => '?').join(',')})`).join(',');
      const values = dataArray.flatMap(obj => keys.map(k => this._serializeValue(ownValue(obj, k))));
      const result = await this.query(`INSERT INTO ${qi(table)} (${keys.map(qi).join(',')}) VALUES ${placeholders}`, values);
      return { n: result.affectedRows, first: Number(result.insertId), step: await this._autoIncStep() };
    });
    // Rows with their own _id keep it. MySQL generates one for a missing, null or 0 _id (unless
    // NO_AUTO_VALUE_ON_ZERO); InnoDB hands a multi-row INSERT's generated ids out in row order from
    // insertId (consecutive with innodb_autoinc_lock_mode 0/1, and with 2 for a single statement
    // like this one when no other session inserts into the table at the same time).
    let k = 0;
    // with auto_increment_increment > 1 the generated ids are spaced by that step
    await this.finishBulk(table, dataArray.map(d => (d._id != null && d._id !== 0 ? { ...d } : { ...d, _id: affected.first + affected.step * k++ })));
    return affected.n;
  }

  private _step: number | null = null;
  /** The server's auto_increment_increment (read once). */
  private async _autoIncStep(): Promise<number> {
    if (this._step === null) {
      const rows: any[] = await this.query('SELECT @@auto_increment_increment AS s');
      this._step = Number(rows[0]?.s) || 1;
    }
    return this._step;
  }

  async increment(table: string, incs: Record<string, number>, where: Record<string, any>): Promise<number> {
    return this._execute('increment', table, async () => {
      await this.ensureTable(table, sampleOf(where));
      const set = Object.keys(incs).map(f => `${qi(f)} = COALESCE(${qi(f)}, 0) + ?`).join(', ');
      const { whereClause, values } = this._buildWhereClause(where);
      const sql = `UPDATE ${qi(table)} SET ${set} ${whereClause}`;
      const result = await this.query(sql, [...Object.values(incs), ...values]);
      return result.affectedRows;
    });
  }

  async decrement(table: string, decs: Record<string, number>, where: Record<string, any>): Promise<number> {
    const incs: any = {};
    for (const k in decs) incs[k] = -decs[k];
    return this.increment(table, incs, where);
  }

  async close(): Promise<void> { if (this.pool) await this.pool.end(); }

  private _getColumnType(v: any): string {
    if (v === null || v === undefined) return 'TEXT';
    if (typeof v === 'boolean') return 'BOOLEAN';
    if (typeof v === 'number') return Number.isInteger(v) ? 'INT' : 'DOUBLE';
    if (v instanceof Date) return 'DATETIME';
    if (typeof v === 'object') return 'JSON';
    return 'TEXT';
  }

  private _serializeValue(v: any): any {
    if (v === undefined) return null;
    if (v instanceof Date) return v.toISOString(); // full UTC ISO, as every other adapter stores it
    return (typeof v === 'object' && v !== null) ? JSON.stringify(v) : v;
  }

  private readonly _dialect: SqlDialect = { id: qi, param: () => '?', value: v => this._serializeValue(v),
    legacyDate: d => d.toISOString().slice(0, 19).replace('T', ' '), // Date text as releases before 1.0 wrote it
   
    // decimal text (as in memory) read as a number, anything else NULL (a plain CAST turns 'abc' into 0)
    num: c => `(CASE WHEN ${c} REGEXP '^[[:space:]]*[-+]?([0-9]+[.]?[0-9]*|[.][0-9]+)([eE][-+]?[0-9]+)?[[:space:]]*$' THEN CAST(${c} AS DOUBLE) END)`,
  };

  private _buildWhereClause(where: Record<string, any> | null): { whereClause: string; values: any[] } {
    const { clause, values } = toSql(where, this._dialect);
    return { whereClause: clause, values };
  }

}

export default MySQLDatabase;
