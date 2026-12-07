import { IDatabase, HookType, HookFunction } from './IDatabase';
import { LRUCache } from 'lru-cache';
import type { RedisClientType } from 'redis';
import { telemetry } from './telemetry';
import { matcher, plainEq, type SelectOptions } from './query';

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

/** The plain field values of a where (operators left out). */
const plainRow = (where: Record<string, any> | null): Record<string, any> =>
  Object.fromEntries(Object.keys(where ?? {}).filter(k => plainEq(where, k) !== undefined).map(k => [k, where![k]]));

/** A memory cache entry: the value and the description of its where (see `describe`). */
interface Entry { v: any; w: string }

/** Rows a write may read to find the cached queries it affects; past this the table is cleared. */
const MAX_ROWS = 500;
/** Entries listed per table version in Redis before a full clear starts a fresh list. */
const MAX_INDEX = 10000;

/** Lower-cased, end-trimmed strings: MySQL's default collation ignores case and trailing spaces. */
const fold = (v: any): any => typeof v === 'string' ? v.toLowerCase().trimEnd()
  : Array.isArray(v) ? v.map(fold) : isMap(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fold(x)])) : v;

/** True when the where orders text ($gt/$lt on strings): collations sort differently, so never trust a local check. */
const textRange = (w: any): boolean => Array.isArray(w) ? w.some(textRange) : isMap(w) && Object.entries(w).some(([k, v]) =>
  k.startsWith('$') && ['$gt', '$gte', '$lt', '$lte'].includes(k) ? typeof v === 'string' || v instanceof Date : textRange(v));

/** How a cached query is recorded for invalidation: its where as JSON, or '*' when it is always dropped. */
function describe(where: Record<string, any> | null): string {
  try { return textRange(where) ? '*' : JSON.stringify(where ?? {}); } catch { return '*'; } // bigint and the like
}

/**
 * Whether a write of these rows can change the cached result of a query described by `w`. It errs
 * towards yes: the dbweave matcher either as is or with folded text (case/space-insensitive
 * collations), and anything it cannot read is a hit. `insert`: rows have no `_id` yet.
 */
function hits(w: string, rows: any[], insert: boolean): boolean {
  if (w === '*' || (insert && w.includes('"_id"'))) return true;
  try {
    const where = JSON.parse(w), m = matcher(where), f = matcher(fold(where));
    return rows.some(r => m(r) || f(fold(r)));
  } catch { return true; }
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
   * their order (orderBy priority). Table names are encoded (no raw ':'). `index` is the Redis hash
   * that lists this version's entries with their where, for row-level invalidation.
   */
  private async _key(table: string, kind: 'all' | 'one', where: Record<string, any> | null, options?: SelectOptions): Promise<{ key: string; index: string }> {
    const t = encodeURIComponent(table);
    const ver = this._usesRedis() ? await this._version(t) : '0';
    const key = `${t}:${ver}:${kind}:${stableKey(where ?? {})}${options ? ':' + stableKey(options, 'lit') : ''}`;
    return this._usesRedis() ? { key: `${this.keyPrefix}${key}`, index: `${this.keyPrefix}q:${t}:${ver}` } : { key, index: '' };
  }

  private static _fresh(): string { return `${Date.now().toString(36)}.${process.pid}.${Math.random().toString(36).slice(2)}`; }

  private _usesRedis(): boolean { return this.cacheType === 'redis' && this.redisAvailable && !!this.redisClient; }

  /** The table's namespace version in Redis; a full clear bumps it, so no key scan is needed. */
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
      const entry = cache.get(key) as Entry | undefined;
      if (entry) {
        telemetry.recordCacheHit();
        return entry.v;
      }
    }
    telemetry.recordCacheMiss();
    return null;
  }

  private async _setCacheValue(cache: any, key: string, index: string, value: any, table: string, where: Record<string, any> | null): Promise<void> {
    if (!(cache instanceof LRUCache) && !this._usesRedis()) return; // Redis went away mid-read: skip
    const w = describe(where);
    if (this.cacheType === 'redis' && this.redisAvailable && this.redisClient) {
      try {
        const ttl = Math.floor(this.ttl);
        const [, , , size] = await this.redisClient.multi()
          .setEx(key, ttl, JSON.stringify(value)).hSet(index, key, w).expire(index, ttl).hLen(index).exec() as any[];
        // the index keeps fields of expired entries until a write drops them: cap it with a full clear
        if (Number(size) > MAX_INDEX) await this._clearCache(table);
      } catch {
        this.redisAvailable = false;
        this._getCache(table).set(key, { v: value, w });
      }
    } else {
      cache.set(key, { v: value, w });
    }
  }

  /** Drops every cached query of the table (a new Redis namespace; O(1), no key scan). */
  private async _clearCache(table: string): Promise<void> {
    this.epoch++;
    if (this._usesRedis()) {
      // Unique rather than incremented, so an evicted and recreated key never reuses one.
      try { await this.redisClient!.set(`${this.keyPrefix}v:${encodeURIComponent(table)}`, CacheWrapper._fresh()); }
      catch { this.redisAvailable = false; }
    }
    if (this.tableCaches[table]) this.tableCaches[table].clear();
  }

  /** True when the table has cached queries (else a write needs no affected-row read). */
  private async _hasEntries(table: string): Promise<boolean> {
    if (this._usesRedis()) {
      try {
        const t = encodeURIComponent(table);
        return (await this.redisClient!.hLen(`${this.keyPrefix}q:${t}:${await this._version(t)}`)) > 0;
      } catch { return true; }
    }
    return (this.tableCaches[table]?.size ?? 0) > 0;
  }

  /**
   * The rows a write with this `where` touches, read before it runs; null when there are too many
   * (or the read fails), and the whole table is cleared instead.
   */
  private async _affected(table: string, where: Record<string, any> | null): Promise<any[] | null> {
    if (!(await this._hasEntries(table))) return [];
    try {
      const rows = await this.db.select(table, where, { limit: MAX_ROWS + 1 });
      return rows.length > MAX_ROWS ? null : rows;
    } catch { return null; }
  }

  /**
   * Drops only the cached queries whose where can match one of `rows` (each written row, before
   * and after the write); null clears the table. `insert`: the rows have no `_id` yet.
   */
  private async _invalidate(table: string, rows: any[] | null, insert = false): Promise<void> {
    this.epoch++; // reads that overlapped the write never cache their result
    if (rows === null || rows.length > MAX_ROWS) return this._clearCache(table);
    if (!rows.length) return;
    if (this._usesRedis()) {
      try {
        const t = encodeURIComponent(table);
        const index = `${this.keyPrefix}q:${t}:${await this._version(t)}`;
        const all = await this.redisClient!.hGetAll(index);
        const drop = Object.keys(all).filter(k => hits(all[k], rows, insert));
        if (drop.length) await this.redisClient!.multi().del(drop).hDel(index, drop).exec();
      } catch { this.redisAvailable = false; await this._clearCache(table); }
    }
    const cache = this.tableCaches[table];
    if (cache) for (const [k, e] of [...cache.entries()]) if (hits((e as Entry).w, rows, insert)) cache.delete(k);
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
    const { key, index } = await this._key(table, 'all', where, options);
    let data = await this._getCacheValue(cache, key, table);
    if (data !== null && data !== undefined) return data;

    const start = Date.now(), epoch = this.epoch;
    data = await this.db.select(table, where, options);
    (this.db as any).recordMetric?.('select', table, Date.now() - start);

    if (data !== null && data !== undefined && epoch === this.epoch) await this._setCacheValue(cache, key, index, data, table, where);
    return data;
  }

  async selectOne<T = any>(table: string, where: Record<string, any> | null = null, options?: SelectOptions): Promise<T | null> {
    const cache = this._getCache(table);
    const { key, index } = await this._key(table, 'one', where, options);
    let data = await this._getCacheValue(cache, key, table);
    if (data !== null && data !== undefined) return data;

    const start = Date.now(), epoch = this.epoch;
    data = await this.db.selectOne(table, where, options);
    (this.db as any).recordMetric?.('selectOne', table, Date.now() - start);

    if (data !== null && data !== undefined && epoch === this.epoch) await this._setCacheValue(cache, key, index, data, table, where);
    return data;
  }
  async count(table: string, where: Record<string, any> | null = null): Promise<number> {
    return this.db.count(table, where);
  }

  /**
   * Runs a write, then drops the cached queries it can affect: `rows` turns the affected rows read
   * before it (null: unknown) into every row version it writes. Also when the call rejects: a
   * throwing after* hook runs after the write is saved.
   */
  private async _write<R>(table: string, op: string, where: Record<string, any> | null, run: () => Promise<R>,
    rows: (old: any[] | null) => any[] | null, insert = false): Promise<R> {
    // the where's own plain values count as a written row: entries for rows another client already
    // changed (so this write matches none) are dropped too
    this.epoch++;
    const old = where === null ? [] : await this._affected(table, where);
    try {
      const start = Date.now();
      const result = await run();
      (this.db as any).recordMetric?.(op, table, Date.now() - start);
      return result;
    } finally {
      const r = rows(old);
      await this._invalidate(table, r && where ? [...r, plainRow(where)] : r, insert);
    }
  }

  async insert(table: string, data: Record<string, any>): Promise<any> {
    return this._write(table, 'insert', null, () => this.db.insert(table, data), () => [data], true);
  }

  async update(table: string, data: Record<string, any>, where: Record<string, any>): Promise<number> {
    return this._write(table, 'update', where, () => this.db.update(table, data, where),
      old => old && [...old, ...old.map(r => ({ ...r, ...data }))]);
  }

  async set(table: string, data: Record<string, any>, where: Record<string, any>): Promise<any> {
    // an upsert: the matching rows change, or a new row with the where's plain values is inserted
    const created = { ...plainRow(where), ...data };
    // insert: a created row has no _id yet (queries on _id are dropped; harmless for an update)
    return this._write(table, 'set', where, () => this.db.set(table, data, where),
      old => old && (old.length ? [...old, ...old.map(r => ({ ...r, ...data }))] : [created]), true);
  }

  async delete(table: string, where: Record<string, any>): Promise<number> {
    return this._write(table, 'delete', where, () => this.db.delete(table, where), old => old);
  }

  async bulkInsert(table: string, dataArray: Record<string, any>[]): Promise<number> {
    return this._write(table, 'bulkInsert', null, () => this.db.bulkInsert(table, dataArray), () => dataArray, true);
  }

  async increment(table: string, increments: Record<string, number>, where: Record<string, any> = {}): Promise<number> {
    return this._write(table, 'increment', where, () => this.db.increment(table, increments, where), old => old && [...old, ...old.map(r => {
      const n = { ...r };
      for (const [f, v] of Object.entries(increments)) n[f] = (Number(n[f]) || 0) + Number(v);
      return n;
    })]);
  }

  async decrement(table: string, decrements: Record<string, number>, where: Record<string, any> = {}): Promise<number> {
    const incs: Record<string, number> = {};
    for (const [f, v] of Object.entries(decrements)) incs[f] = -Number(v);
    return this._write(table, 'decrement', where, () => this.db.decrement(table, decrements, where), old => old && [...old, ...old.map(r => {
      const n = { ...r };
      for (const [f, v] of Object.entries(incs)) n[f] = (Number(n[f]) || 0) + v;
      return n;
    })]);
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
