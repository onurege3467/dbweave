import { IDatabase, HookType, HookFunction } from './IDatabase';
import { LRUCache } from 'lru-cache';
import type { RedisClientType } from 'redis';
import { telemetry } from './telemetry';
import type { SelectOptions } from './query';

/** JSON with object keys sorted at every depth (Dates as ISO text); undefined members are left out. */
export function stableKey(v: any): string {
  if (v instanceof Date) return JSON.stringify(v.toISOString());
  if (Array.isArray(v)) return '[' + v.map(x => (x === undefined ? 'null' : stableKey(x))).join(',') + ']';
  if (v !== null && typeof v === 'object') {
    return '{' + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + stableKey(v[k])).join(',') + '}';
  }
  return typeof v === 'bigint' ? `"${v}n"` : JSON.stringify(v) ?? 'null';
}

export class CacheWrapper extends IDatabase {
  public db: IDatabase;
  private cacheType: 'memory' | 'redis';
  private tableCaches: Record<string, LRUCache<string, any>> = {};
  private redisClient: RedisClientType | null = null;
  private redisAvailable: boolean = false;
  private ttl: number = 300;
  private keyPrefix: string = 'db_cache:';
  private cache: LRUCache<string, any> | null = null;
  /** Bumped on every clear: a read that started before one must not cache its (maybe stale) result. */
  private epoch = 0;

  constructor(databaseInstance: IDatabase, options: any = {}) {
    super();
    this.db = databaseInstance;
    this.cacheType = options.type || 'memory';
    if (this.cacheType === 'redis') {
      this._initRedisCache(options);
    } else {
      this._initMemoryCache(options);
    }
  }

  /**
   * Redirect hooks registration to the underlying database instance.
   */
  public override on(hook: HookType, fn: HookFunction): void {
    this.db.on(hook, fn);
  }

  private _initMemoryCache(options: any): void {
    this.cache = new LRUCache({
      max: options.max || 500,
      ttl: options.ttl || 1000 * 60 * 5,
    });
    this.redisAvailable = false;
  }

  private async _initRedisCache(options: any): Promise<void> {
    const redisConfig = {
      socket: {
        host: options.host || '127.0.0.1',
        port: options.port || 6379,
        connectTimeout: options.connectTimeout || 5000,
      },
      password: options.password,
      database: options.db || 0,
    };

    const { createClient } = require('redis');
    this.redisClient = createClient(redisConfig) as RedisClientType;
    this.ttl = (options.ttl || 300000) / 1000;
    this.keyPrefix = options.keyPrefix || 'db_cache:';

    this.redisClient.on('error', () => {
      this.redisAvailable = false;
    });

    this.redisClient.on('ready', () => {
      this.redisAvailable = true;
    });

    try {
      await this.redisClient.connect();
      this.redisAvailable = true;
    } catch (error) {
      this._initMemoryCache(options);
    }
  }

  private _getCache(table: string): any {
    if (this.cacheType === 'redis' && this.redisAvailable && this.redisClient) return this.redisClient;
    if (!this.tableCaches[table]) {
      this.tableCaches[table] = new LRUCache({
        max: this.cache?.max || 500,
        ttl: this.cache?.ttl || 300000,
      });
    }
    return this.tableCaches[table];
  }

  /**
   * `table:version:kind:where[:options]`. Objects are serialized with sorted keys at every depth,
   * so equivalent queries share one entry. Table names are encoded (no raw ':').
   */
  private async _key(table: string, kind: 'all' | 'one', where: Record<string, any> | null, options?: SelectOptions): Promise<string> {
    const t = encodeURIComponent(table);
    const ver = this._usesRedis() ? await this._version(t) : '0';
    const key = `${t}:${ver}:${kind}:${stableKey(where ?? {})}${options ? ':' + stableKey(options) : ''}`;
    return this._usesRedis() ? `${this.keyPrefix}${key}` : key;
  }

  private _usesRedis(): boolean { return this.cacheType === 'redis' && this.redisAvailable && !!this.redisClient; }

  /** The table's namespace version in Redis; clearing bumps it, so no key scan is needed. */
  private async _version(t: string): Promise<string> {
    try { return (await this.redisClient!.get(`${this.keyPrefix}v:${t}`)) ?? '0'; }
    catch { this.redisAvailable = false; return '0'; }
  }

  private async _getCacheValue(cache: any, key: string, table: string): Promise<any> {
    if (this.cacheType === 'redis' && this.redisAvailable && this.redisClient) {
      try {
        const value = await cache.get(key);
        if (value) {
          telemetry.recordCacheHit();
          return JSON.parse(value);
        }
      } catch {
        this.redisAvailable = false;
      }
    } else if (cache instanceof LRUCache) {
      const value = cache.get(key);
      if (value) {
        telemetry.recordCacheHit();
        return value;
      }
    }
    telemetry.recordCacheMiss();
    return null;
  }

  private async _setCacheValue(cache: any, key: string, value: any, table: string): Promise<void> {
    if (this.cacheType === 'redis' && this.redisAvailable && this.redisClient) {
      try {
        await cache.setEx(key, Math.floor(this.ttl), JSON.stringify(value));
      } catch {
        this.redisAvailable = false;
        this._getCache(table).set(key, value);
      }
    } else {
      cache.set(key, value);
    }
  }

  private async _clearCache(table: string): Promise<void> {
    this.epoch++;
    if (this._usesRedis()) {
      // O(1): old entries become unreachable and expire with their TTL (no KEYS scan)
      try { await this.redisClient!.incr(`${this.keyPrefix}v:${encodeURIComponent(table)}`); }
      catch { this.redisAvailable = false; }
    }
    if (this.tableCaches[table]) this.tableCaches[table].clear();
  }

  /** Runs on the wrapped adapter (reads inside bypass the cache); tables written to are cleared after commit. */
  async transaction<R>(fn: (tx: IDatabase) => Promise<R>): Promise<R> {
    const touched = new Set<string>();
    const writes = new Set(['insert', 'update', 'set', 'delete', 'bulkInsert', 'increment', 'decrement']);
    // Tracks the tables a transaction view writes to, nested transactions included
    const track = (tx: IDatabase): IDatabase => new Proxy(tx, {
      get: (t, k, r) => {
        const v = Reflect.get(t, k, r);
        if (k === 'transaction') return (f: (tx: IDatabase) => Promise<any>) => v.call(t, (inner: IDatabase) => f(track(inner)));
        return typeof k === 'string' && writes.has(k) ? (table: string, ...a: any[]) => (touched.add(table), v.call(t, table, ...a)) : v;
      },
    });
    const clear = async () => { for (const t of touched) await this._clearCache(t); };
    try {
      // cleared once committed, before the adapter runs the held after* hooks
      return await this.db.transaction(tx => { (tx as any)._onCommit?.push(clear); return fn(track(tx)); });
    } finally {
      await clear(); // also after a rollback or a failing after* hook (the writes may already be committed)
    }
  }

  async select<T = any>(table: string, where: Record<string, any> | null = null, options?: SelectOptions): Promise<T[]> {
    const cache = this._getCache(table);
    const key = await this._key(table, 'all', where, options);
    let data = await this._getCacheValue(cache, key, table);
    if (data !== null && data !== undefined) return data;

    const start = Date.now(), epoch = this.epoch;
    data = await this.db.select(table, where, options);
    (this.db as any).recordMetric?.('select', table, Date.now() - start);

    if (data !== null && data !== undefined && epoch === this.epoch) await this._setCacheValue(cache, key, data, table);
    return data;
  }

  async selectOne<T = any>(table: string, where: Record<string, any> | null = null, options?: SelectOptions): Promise<T | null> {
    const cache = this._getCache(table);
    const key = await this._key(table, 'one', where, options);
    let data = await this._getCacheValue(cache, key, table);
    if (data !== null && data !== undefined) return data;

    const start = Date.now(), epoch = this.epoch;
    data = await this.db.selectOne(table, where, options);
    (this.db as any).recordMetric?.('selectOne', table, Date.now() - start);

    if (data !== null && data !== undefined && epoch === this.epoch) await this._setCacheValue(cache, key, data, table);
    return data;
  }
  async count(table: string, where: Record<string, any> | null = null): Promise<number> {
    return this.db.count(table, where);
  }


  async insert(table: string, data: Record<string, any>): Promise<any> {
    const start = Date.now();
    const result = await this.db.insert(table, data);
    (this.db as any).recordMetric?.('insert', table, Date.now() - start);
    await this._clearCache(table);
    return result;
  }

  async update(table: string, data: Record<string, any>, where: Record<string, any>): Promise<number> {
    const start = Date.now();
    const result = await this.db.update(table, data, where);
    (this.db as any).recordMetric?.('update', table, Date.now() - start);
    // Clear even on 0: another client may have deleted the rows this cache still holds
    await this._clearCache(table);
    return result;
  }

  async set(table: string, data: Record<string, any>, where: Record<string, any>): Promise<any> {
    const result = await this.db.set(table, data, where);
    await this._clearCache(table);
    return result;
  }

  async delete(table: string, where: Record<string, any>): Promise<number> {
    const start = Date.now();
    const result = await this.db.delete(table, where);
    (this.db as any).recordMetric?.('delete', table, Date.now() - start);
    // Clear even on 0: another client may have deleted the rows this cache still holds
    await this._clearCache(table);
    return result;
  }

  async bulkInsert(table: string, dataArray: Record<string, any>[]): Promise<number> {
    const result = await this.db.bulkInsert(table, dataArray);
    await this._clearCache(table);
    return result;
  }

  async increment(table: string, increments: Record<string, number>, where: Record<string, any> = {}): Promise<number> {
    const result = await this.db.increment(table, increments, where);
    await this._clearCache(table);
    return result;
  }

  async decrement(table: string, decrements: Record<string, number>, where: Record<string, any> = {}): Promise<number> {
    const result = await this.db.decrement(table, decrements, where);
    await this._clearCache(table);
    return result;
  }

  async close(): Promise<void> {
    if (this.redisClient) {
      await this.redisClient.quit();
      this.redisClient = null;
    }
    await this.db.close();
  }
}

export default CacheWrapper;
