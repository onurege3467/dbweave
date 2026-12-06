import { IDatabase } from '../core/IDatabase';
import { createClient, RedisClientType } from 'redis';
import { RedisConfig } from '../core/types';

export class RedisDatabase extends IDatabase {
  private config: RedisConfig;
  private client: RedisClientType | null = null;
  private keyPrefix: string;
  private _queue: Array<{ operation: () => Promise<any>; resolve: (val: any) => void; reject: (err: any) => void }> = [];
  private _isReady: boolean = false;
  private _connectionPromise: Promise<void> | null = null;

  constructor(config: RedisConfig) {
    super();
    this.config = config;
    this.keyPrefix = config.keyPrefix || 'app:';
    this._ensureConnection();
  }

  private async _ensureConnection() {
    if (this._connectionPromise) return this._connectionPromise;
    this._connectionPromise = (async () => {
      try {
        this.client = createClient({
            url: this.config.url,
            socket: { 
                host: this.config.host || '127.0.0.1', 
                port: this.config.port || 6379,
                connectTimeout: 5000,
                reconnectStrategy: false 
            },
            password: this.config.password,
            database: Number(this.config.database) || 0,
        }) as RedisClientType;

        await this.client.connect();
        this._isReady = true;
        this._flushQueue();
      } catch (error) {
        this._flushQueueWithError(error);
      }
    })();
    return this._connectionPromise;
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
        const res = await fn();
        this.recordMetric(op, table, Date.now() - start);
        return res;
    };
    if (this._isReady) return operation();
    return new Promise((resolve, reject) => {
      this._queue.push({ operation, resolve, reject });
    });
  }

  private static readonly INCR_LUA = `
    local val = redis.call('get', KEYS[1])
    if not val then return 0 end
    local data = cjson.decode(val)
    for k, v in pairs(cjson.decode(ARGV[1])) do data[k] = (tonumber(data[k]) or 0) + v end
    redis.call('set', KEYS[1], cjson.encode(data))
    return 1`;

  private _getKey(table: string, id: string): string { return `${this.keyPrefix}${table}:${id}`; }
  /** Set of row ids per table: replaces KEYS scans (O(all keys), blocks Redis). */
  private _idxKey(table: string): string { return `${this.keyPrefix}__idx:${table}`; }
  private _rowId(row: any): string { return String(row._id ?? row.id); }

  private _matches(row: any, where: Record<string, any>): boolean {
    for (const k in where) if (String(row[k]) !== String(where[k])) return false;
    return true;
  }

  /** Loads matching rows; a where on `_id`/`id` reads one key instead of the whole table. */
  private async _find(table: string, where: Record<string, any> = {}): Promise<any[]> {
    const direct = where._id ?? where.id;
    const ids = direct !== undefined ? [String(direct)] : await this.client!.sMembers(this._idxKey(table));
    if (!ids.length) return [];
    const vals = await this.client!.mGet(ids.map(id => this._getKey(table, id)));
    const rows: any[] = [];
    for (const v of vals) {
      if (!v) continue;
      const row = JSON.parse(v);
      if (this._matches(row, where)) rows.push(row);
    }
    return rows;
  }

  private _prepare(data: Record<string, any>): Record<string, any> {
    const d = { ...data };
    if (d._id === undefined && d.id === undefined) d._id = Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
    return d;
  }

  async select<T = any>(table: string, where: Record<string, any> = {}): Promise<T[]> {
    return this._execute('select', table, () => this._find(table, where || {}));
  }

  async selectOne<T = any>(table: string, where: Record<string, any> = {}): Promise<T | null> {
    const res = await this.select<T>(table, where);
    return res[0] || null;
  }

  async insert(table: string, data: Record<string, any>): Promise<any> {
    await this.runHooks('beforeInsert', table, data);
    return this._execute('insert', table, async () => {
      const d = this._prepare(data);
      const id = this._rowId(d);
      await this.client!.multi().set(this._getKey(table, id), JSON.stringify(d)).sAdd(this._idxKey(table), id).exec();
      await this.runHooks('afterInsert', table, d);
      return d._id ?? d.id;
    });
  }

  async update(table: string, data: Record<string, any>, where: Record<string, any>): Promise<number> {
    await this.runHooks('beforeUpdate', table, { data, where });
    return this._execute('update', table, async () => {
      const rows = await this._find(table, where);
      if (!rows.length) return 0;
      const m = this.client!.multi();
      for (const row of rows) m.set(this._getKey(table, this._rowId(row)), JSON.stringify({ ...row, ...data }));
      await m.exec();
      return rows.length;
    });
  }

  async delete(table: string, where: Record<string, any>): Promise<number> {
    await this.runHooks('beforeDelete', table, where);
    return this._execute('delete', table, async () => {
      const rows = await this._find(table, where);
      if (!rows.length) return 0;
      const ids = rows.map(r => this._rowId(r));
      await this.client!.multi().del(ids.map(id => this._getKey(table, id))).sRem(this._idxKey(table), ids).exec();
      return rows.length;
    });
  }

  async set(table: string, data: Record<string, any>, where: Record<string, any>): Promise<any> {
    const ex = await this.selectOne(table, where);
    return ex ? this.update(table, data, where) : this.insert(table, { ...data, ...where });
  }

  async bulkInsert(table: string, dataArray: Record<string, any>[]): Promise<number> {
    if (!dataArray.length) return 0;
    return this._execute('bulkInsert', table, async () => {
      const m = this.client!.multi();
      const ids: string[] = [];
      for (const data of dataArray) {
        const d = this._prepare(data);
        const id = this._rowId(d);
        ids.push(id);
        m.set(this._getKey(table, id), JSON.stringify(d));
      }
      m.sAdd(this._idxKey(table), ids);
      await m.exec();
      return dataArray.length;
    });
  }

  /** Atomic per-row increment via Lua (rows are stored as JSON). */
  async increment(table: string, incs: Record<string, number>, where: Record<string, any> = {}): Promise<number> {
    return this._execute('increment', table, async () => {
      const rows = await this._find(table, where);
      const arg = JSON.stringify(incs);
      await Promise.all(rows.map(r => this.client!.eval(RedisDatabase.INCR_LUA, { keys: [this._getKey(table, this._rowId(r))], arguments: [arg] })));
      return rows.length;
    });
  }

  async decrement(table: string, decs: Record<string, number>, where: Record<string, any> = {}): Promise<number> {
    const incs: any = {};
    for (const k in decs) incs[k] = -decs[k];
    return this.increment(table, incs, where);
  }

  async close(): Promise<void> { 
      if (this.client) { 
          await this.client.quit(); 
          this.client = null; 
          this._isReady = false; 
          this._connectionPromise = null;
      } 
  }
}

export default RedisDatabase;
