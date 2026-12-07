import { IDatabase, ownValue } from '../core/IDatabase';
import { Pool } from 'pg';
import { PostgreSQLConfig } from '../core/types';
import { SchemaCache } from '../core/schemaCache';
import { toSql, SqlDialect, sampleOf, sqlColumns, sqlTail, optionFields, SelectOptions } from '../core/query';

/** The URL without its TLS parameters: pg lets those override an explicit `ssl` option. */
const withoutTls = (url: string): string => {
  const q = url.indexOf('?');
  if (q < 0) return url;
  const params = new URLSearchParams(url.slice(q + 1));
  for (const k of ['ssl', 'sslmode', 'sslcert', 'sslkey', 'sslrootcert', 'sslcompat', 'sslnegotiation']) params.delete(k);
  const rest = params.toString();
  return url.slice(0, q) + (rest ? '?' + rest : '');
};

/** The URL's `sslnegotiation` (e.g. `direct`), kept as a client option when its TLS parameters are dropped. */
const negotiation = (url: string): { sslnegotiation?: 'postgres' | 'direct' } => {
  const q = url.indexOf('?'), v = q < 0 ? null : new URLSearchParams(url.slice(q + 1)).get('sslnegotiation');
  return v === 'direct' || v === 'postgres' ? { sslnegotiation: v } : {};
};

/** Quotes a Postgres identifier. */
const qi = (id: string | undefined) => '"' + String(id).replace(/"/g, '""') + '"';

export class PostgreSQLDatabase extends IDatabase {
  private config: PostgreSQLConfig;
  private pool: Pool | null = null;
  private _connected: boolean = false;
  private _schema = new SchemaCache();
  private _connectionPromise: Promise<Pool>;

  constructor(config: PostgreSQLConfig) {
    super();
    this.config = config;
    this._connectionPromise = new Promise(async (resolve, reject) => {
      try {
        const url = config.url || config.uri;
        const conn = (database?: string) => url
          ? (config.ssl !== undefined ? { connectionString: withoutTls(url), ssl: config.ssl, ...negotiation(url) } : { connectionString: url })
          : { host: config.host || 'localhost', port: config.port || 5432, user: config.username, password: config.password, database, ssl: config.ssl };
        // with a URL the database is the one it names, which must exist
        if (!url) {
          const tempPool = new Pool(conn('postgres'));
          try { await tempPool.query(`CREATE DATABASE ${qi(config.database)}`); } catch (e: any) { if (!e.message.includes('already exists')) console.warn(e.message); }
          await tempPool.end();
        }
        this.pool = new Pool({ ...conn(config.database), max: config.poolSize || 10 });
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
      if (!['42P01', '42703'].includes(e?.code)) throw e;
      this._schema.forget(table);
      return fn();
    });
    this.recordMetric(op, table, Date.now() - start);
    return res;
  }

  async query(sql: string, params: any[] = []): Promise<any> {
    const pool = await this._connectionPromise;
    const res = await pool.query(sql, params);
    return res.rows;
  }

  /** Runs `fn` on one pooled client between BEGIN and COMMIT. */
  async transaction<R>(fn: (tx: IDatabase) => Promise<R>): Promise<R> {
    const client = await (await this._connectionPromise).connect();
    // its own schema cache: what it creates is invisible to others until commit, and gone on rollback
    const tx = this.txView({ _connectionPromise: Promise.resolve(client), _schema: new SchemaCache() });
    let res: R;
    try {
      await client.query('BEGIN');
      res = await this.runTx(tx, fn, async () => {
        // after an error inside (even one fn caught), Postgres answers COMMIT with ROLLBACK
        const r = await client.query('COMMIT');
        if (r.command !== 'COMMIT') throw new Error('Transaction was aborted by an earlier error and rolled back');
      }, () => client.query('ROLLBACK').catch(() => {}));
    } finally {
      client.release();
    }
    await this.afterCommit(tx);
    return res;
  }

  async ensureTable(table: string, data: any = {}): Promise<void> {
    const keys = Object.keys(data);
    let missing = this._schema.missing(table, keys);
    if (missing && !missing.length) return;
    if (!missing) {
      const existing = await this.query(`SELECT column_name FROM information_schema.columns WHERE table_name = $1 AND table_schema = 'public'`, [table]);
      if (!existing.length) {
        const defs = keys.filter(k => k !== '_id').map(k => `${qi(k)} ${this._getColumnType(data[k])}`);
        await this.query(`CREATE TABLE IF NOT EXISTS ${qi(table)} ("_id" SERIAL PRIMARY KEY${defs.length ? ', ' + defs.join(',') : ''})`);
        this._schema.set(table, ['_id', ...keys]);
        return;
      }
      this._schema.set(table, existing.map((c: any) => c.column_name));
      missing = this._schema.missing(table, keys)!;
    }
    for (const key of missing) {
      await this.query(`ALTER TABLE ${qi(table)} ADD COLUMN IF NOT EXISTS ${qi(key)} ${this._getColumnType(data[key])}`);
      this._schema.add(table, key);
    }
  }

  async insert(table: string, data: Record<string, any>): Promise<any> {
    await this.runHooks('beforeInsert', table, data);
    const id = await this._execute('insert', table, async () => {
      await this.ensureTable(table, data);
      const keys = Object.keys(data);
      const sql = `INSERT INTO ${qi(table)} (${keys.map(k => `${qi(k)}`).join(",")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(",")}) RETURNING "_id"`;
      const res = await this.query(sql, Object.values(data).map(v => this._serializeValue(v)));
      return res[0]._id;
    });
    await this.runHooks('afterInsert', table, { _id: id, ...data });
    return id;
  }

  async update(table: string, data: any, where: any): Promise<number> {
    await this.runHooks('beforeUpdate', table, { data, where });
    const affected = await this._execute('update', table, async () => {
      await this.ensureTable(table, { ...data, ...sampleOf(where) });
      const dataKeys = Object.keys(data);
      const set = dataKeys.map((k, i) => `${qi(k)} = $${i + 1}`).join(",");
      const { whereClause, values: whereValues } = this._buildWhereClause(where, dataKeys.length);
      const sql = `UPDATE ${qi(table)} SET ${set} ${whereClause}`;
      const pool = await this._connectionPromise;
      const res = await pool.query(sql, [...Object.values(data).map(v => this._serializeValue(v)), ...whereValues]);
      return res.rowCount ?? 0;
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
      const pool = await this._connectionPromise;
      const res = await pool.query(sql, values);
      return res.rowCount ?? 0;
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
        for (const k in r) {
          // Postgres returns numbers as strings for safety sometimes,
          // but since we used correct types now, driver might handle it better.
          // If not, we can cast if it looks like a number.
          // For now, let's trust the driver + schema.
          nr[k] = r[k];
        }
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
    const { sample } = await this.prepareBulk(table, dataArray);
    const inserted: any[] = [];
    const count = await this._execute('bulkInsert', table, async () => {
      await this.ensureTable(table, sample);
      // Runs of consecutive rows with the same own columns share one INSERT (input order is kept).
      // An omitted column keeps its database default; an explicit undefined is NULL, except _id,
      // which is left out so SERIAL still generates it.
      const groups: { sig: string; keys: string[]; rows: any[] }[] = [];
      for (const r of dataArray) {
        const keys = Object.keys(r).filter(k => !(k === '_id' && r[k] == null));
        const sig = JSON.stringify(keys);
        const last = groups[groups.length - 1];
        if (last && last.sig === sig) last.rows.push(r);
        else groups.push({ sig, keys, rows: [r] });
      }
      // Inside a transaction the connection is already a client: a savepoint keeps the batch atomic
      const inTx = this._txHooks !== null;
      const conn: any = await this._connectionPromise;
      const client = inTx ? conn : await conn.connect();
      inserted.length = 0;
      try {
        await client.query(inTx ? 'SAVEPOINT dbweave_bulk' : 'BEGIN');
        for (const { keys, rows: group } of groups) {
          const cols = keys.map(k => `${qi(k)}`).join(',');
          // pg allows 65535 params per statement; rows with no columns go one by one (DEFAULT VALUES)
          const chunk = keys.length ? Math.floor(60000 / keys.length) : 1;
          for (let i = 0; i < group.length; i += chunk) {
            const rows = group.slice(i, i + chunk);
            const values: any[] = [];
            const tuples = rows.map(r => `(${keys.map(k => { values.push(this._serializeValue(ownValue(r, k))); return `$${values.length}`; }).join(',')})`);
            const res = await client.query(keys.length
              ? `INSERT INTO ${qi(table)} (${cols}) VALUES ${tuples.join(',')} RETURNING "_id"`
              : `INSERT INTO ${qi(table)} DEFAULT VALUES RETURNING "_id"`, values);
            // A trigger can skip rows; then ids cannot be paired with inputs, so fail and roll back
            if (res.rows.length !== rows.length) throw new Error(`bulkInsert into ${qi(table)}: ${rows.length} rows sent, ${res.rows.length} inserted`);
            res.rows.forEach((r: any, j: number) => inserted.push({ ...rows[j], _id: r._id }));
          }
        }
        await client.query(inTx ? 'RELEASE SAVEPOINT dbweave_bulk' : 'COMMIT');
      } catch (e) {
        await client.query(inTx ? 'ROLLBACK TO SAVEPOINT dbweave_bulk' : 'ROLLBACK');
        throw e;
      } finally {
        if (!inTx) client.release();
      }
      return dataArray.length;
    });
    await this.finishBulk(table, inserted);
    return count;
  }

  async increment(table: string, incs: Record<string, number>, where: any): Promise<number> {
    return this._execute('increment', table, async () => {
      await this.ensureTable(table, sampleOf(where));
      const incKeys = Object.keys(incs);
      // numeric value of any column type (TEXT included; non-numbers count as 0, as in memory), cast back on assignment
      const set = incKeys.map((f, i) => `${qi(f)} = COALESCE(${this._dialect.num!(qi(f))}, 0) + $${i + 1}::numeric`).join(',');
      const { whereClause, values } = this._buildWhereClause(where, incKeys.length);
      const sql = `UPDATE ${qi(table)} SET ${set} ${whereClause}`;
      const pool = await this._connectionPromise;
      const res = await pool.query(sql, [...Object.values(incs), ...values]);
      return res.rowCount ?? 0;
    });
  }

  async decrement(table: string, decs: Record<string, number>, where: any): Promise<number> {
    const incs: any = {};
    for (const k in decs) incs[k] = -decs[k];
    return this.increment(table, incs, where);
  }

  async close(): Promise<void> { if (this.pool) await this.pool.end(); }

  private _getColumnType(v: any): string {
    if (v === null || v === undefined) return 'TEXT';
    if (typeof v === 'boolean') return 'BOOLEAN';
    if (typeof v === 'number') return Number.isInteger(v) ? 'INTEGER' : 'DOUBLE PRECISION';
    if (v instanceof Date) return 'TIMESTAMP';
    if (typeof v === 'object') return 'JSONB';
    return 'TEXT';
  }

  private _serializeValue(v: any): any {
    if (v === undefined) return null;
    if (v instanceof Date) return v.toISOString();
    return (typeof v === 'object' && v !== null) ? JSON.stringify(v) : v;
  }

  // num: decimal text (as in memory) read as numeric, anything else NULL; numeric avoids double overflow
  private readonly _dialect: SqlDialect = {
    id: qi, param: n => `$${n}`, value: v => this._serializeValue(v), like: 'ILIKE', noLimit: 'ALL',
    num: c => `(CASE WHEN ${c}::text ~ '^[[:space:]]*[-+]?([0-9]+[.]?[0-9]*|[.][0-9]+)([eE][-+]?[0-9]+)?[[:space:]]*$' THEN ${c}::text::numeric END)`,
  };

  private _buildWhereClause(where: Record<string, any> | null, offset: number = 0): { whereClause: string; values: any[] } {
    const { clause, values } = toSql(where, this._dialect, offset);
    return { whereClause: clause, values };
  }

}

export default PostgreSQLDatabase;
