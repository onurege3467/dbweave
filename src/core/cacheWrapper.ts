import { IDatabase, HookType, HookFunction } from './IDatabase';
import { LRUCache } from 'lru-cache';
import type { RedisClientType } from 'redis';
import { telemetry } from './telemetry';
import type { SelectOptions } from './query';

type KeyCtx = 'where' | 'ops' | 'lit';
/** Plain records only; class instances (URL, boxed primitives, ...) serialize through JSON.stringify. */
const isMap = (v: any) => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
};

/**
 * Cache key of a `where` (`ctx` 'where') or of literal data (`ctx` 'lit', e.g. options).
 * Field names in a where and operator names in an operator map are sorted: their order never
 * changes the result. Literal values, operator operands included, keep their key order (MongoDB
 * compares embedded documents in order, and orderBy priority is key order). `$and` / `$or` / `$nor`
 * members are where-objects again. Undefined members are left out.
 */
export function stableKey(v: any, ctx: KeyCtx | boolean = 'where'): string {
  const c: KeyCtx = ctx === true ? 'where' : ctx === false ? 'lit' : ctx;
  if (v instanceof Date) return JSON.stringify(v.toISOString());
  if (Array.isArray(v)) return '[' + v.map(x => (x === undefined ? 'null' : stableKey(x, c === 'where' ? 'where' : 'lit'))).join(',') + ']';
  if (isMap(v)) {
    let keys = Object.keys(v).filter(k => v[k] !== undefined);
    if (c !== 'lit') keys = keys.sort();
    return '{' + keys.map(k => {
      let inner: KeyCtx = 'lit';
      if (c === 'where') {
        // a field's value is an operator map when every key is an operator, else a literal
        inner = k === '$and' || k === '$or' || k === '$nor' ? 'where'
          : isMap(v[k]) && Object.keys(v[k]).length > 0 && Object.keys(v[k]).every(x => x.startsWith('$')) ? 'ops' : 'lit';
      }
      return JSON.stringify(k) + ':' + stableKey(v[k], inner);
    }).join(',') + '}';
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
      url: options.url || options.uri,
      socket: {
        // a URL names the whole endpoint: host/port are not mixed into it (a URL without a port means 6379)
        ...(!(options.url || options.uri) && { host: options.host || '127.0.0.1', port: options.port || 6379 }),
        connectTimeout: options.connectTimeout || 5000,
        ...(options.ssl && { tls: true, ...(typeof options.ssl === 'object' && options.ssl) }),
      },
      // a URL carries its own credentials: never send another endpoint's to it
      ...(!(options.url || options.uri) && { username: options.username, password: options.password }),
      database: options.db || 0,
    };

    this.ttl = (options.ttl || 300000) / 1000;
    this.keyPrefix = options.keyPrefix || 'db_cache:';

    try {
      // inside the try: a malformed URL throws here, and the cache falls back to memory
      const { createClient } = require('redis');
      this.redisClient = createClient(redisConfig) as RedisClientType;
      this.redisClient.on('error', () => {
        this.redisAvailable = false;
      });
      this.redisClient.on('ready', () => {
        this.redisAvailable = true;
      });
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
   * `table:version:kind:where[:options]`. See stableKey for which keys are sorted; options keep
   * their order (orderBy priority). Table names are encoded (no raw ':').
   */
  private async _key(table: string, kind: 'all' | 'one', where: Record<string, any> | null, options?: SelectOptions): Promise<string> {
    const t = encodeURIComponent(table);
    const ver = this._usesRedis() ? await this._version(t) : '0';
    const key = `${t}:${ver}:${kind}:${stableKey(where ?? {})}${options ? ':' + stableKey(options, 'lit') : ''}`;
    return this._usesRedis() ? `${this.keyPrefix}${key}` : key;
  }

  private static _fresh(): string { return `${Date.now().toString(36)}.${process.pid}.${Math.random().toString(36).slice(2)}`; }

  private _usesRedis(): boolean { return this.cacheType === 'redis' && this.redisAvailable && !!this.redisClient; }

  /** The table's namespace version in Redis; clearing bumps it, so no key scan is needed. */
  private async _version(t: string): Promise<string> {
    const k = `${this.keyPrefix}v:${t}`;
    try {
      const v = await this.redisClient!.get(k);
      if (v !== null) return v;
      // missing (first use, or evicted under memory pressure): a new unique namespace, so entries
      // cached under an earlier version are never read again
      await this.redisClient!.set(k, CacheWrapper._fresh(), { NX: true });
      return (await this.redisClient!.get(k)) ?? '0';
    } catch { this.redisAvailable = false; return 'mem'; }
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
    if (!(cache instanceof LRUCache) && !this._usesRedis()) return; // Redis went away mid-read: skip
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
      // O(1): a new unique namespace; old entries become unreachable and expire with their TTL (no KEYS
      // scan). Unique rather than incremented, so an evicted and recreated key never reuses one.
      try { await this.redisClient!.set(`${this.keyPrefix}v:${encodeURIComponent(table)}`, CacheWrapper._fresh()); }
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
    try {
      const start = Date.now();
      const result = await this.db.insert(table, data);
      (this.db as any).recordMetric?.('insert', table, Date.now() - start);
      return result;
    } finally {
      // also when the call rejects: a throwing after* hook runs after the write is saved
      await this._clearCache(table);
    }
  }

  async update(table: string, data: Record<string, any>, where: Record<string, any>): Promise<number> {
    try {
      const start = Date.now();
      const result = await this.db.update(table, data, where);
      (this.db as any).recordMetric?.('update', table, Date.now() - start);
      return result;
    } finally {
      // also when the call rejects: a throwing after* hook runs after the write is saved
      await this._clearCache(table);
    }
  }

  async set(table: string, data: Record<string, any>, where: Record<string, any>): Promise<any> {
    try {
      const result = await this.db.set(table, data, where);
      return result;
    } finally {
      // also when the call rejects: a throwing after* hook runs after the write is saved
      await this._clearCache(table);
    }
  }

  async delete(table: string, where: Record<string, any>): Promise<number> {
    try {
      const start = Date.now();
      const result = await this.db.delete(table, where);
      (this.db as any).recordMetric?.('delete', table, Date.now() - start);
      return result;
    } finally {
      // also when the call rejects: a throwing after* hook runs after the write is saved
      await this._clearCache(table);
    }
  }

  async bulkInsert(table: string, dataArray: Record<string, any>[]): Promise<number> {
    try {
      const result = await this.db.bulkInsert(table, dataArray);
      return result;
    } finally {
      // also when the call rejects: a throwing after* hook runs after the write is saved
      await this._clearCache(table);
    }
  }

  async increment(table: string, increments: Record<string, number>, where: Record<string, any> = {}): Promise<number> {
    try {
      const result = await this.db.increment(table, increments, where);
      return result;
    } finally {
      // also when the call rejects: a throwing after* hook runs after the write is saved
      await this._clearCache(table);
    }
  }

  async decrement(table: string, decrements: Record<string, number>, where: Record<string, any> = {}): Promise<number> {
    try {
      const result = await this.db.decrement(table, decrements, where);
      return result;
    } finally {
      // also when the call rejects: a throwing after* hook runs after the write is saved
      await this._clearCache(table);
    }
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
