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

/** A memory cache entry: the value and its description (see `describe`). */
interface Entry { v: any; w: string }

/** Rows a write may read to find the cached queries it affects; past this the table is cleared. */
const MAX_ROWS = 500;
/** Entries listed per table version in Redis before a full clear starts a fresh list. */
const MAX_INDEX = 10000;
/** Seconds a crashed writer's "write in progress" mark blocks cache fills. */
const WRITE_MARK_TTL = 60;
const REDIS_TIMEOUT = 1000;

/** Scan values, excluding field and operator names. */
const hasText = (value: any, matches: (text: string) => boolean): boolean =>
  typeof value === 'string' ? matches(value)
    : Array.isArray(value) ? value.some(item => hasText(item, matches))
    : isMap(value) && Object.values(value).some(item => hasText(item, matches));
const nonAscii = (text: string) => /[^\x00-\x7f]/.test(text);

/**
 * Text as loosely as the common SQL collations compare it: case-, accent- and trailing-space-
 * insensitive. The text 'null' also counts as null (SQLite reads it back as JSON null).
 */
const fold = (v: any): any => {
  if (typeof v === 'string') { const t = v.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trimEnd(); return t === 'null' ? null : t; }
  // any record, not only plain ones: adapters may return rows with other prototypes
  return Array.isArray(v) ? v.map(fold) : v !== null && typeof v === 'object' && !(v instanceof Date) && !Buffer.isBuffer(v)
    ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fold(x)])) : v;
};

/**
 * True for a where the local matcher cannot judge as the database would, so its entry is dropped
 * on every write: Dates (also matched as legacy text), dotted paths (nested fields in MongoDB), and
 * ordering on text (collations sort differently).
 */
const opaque = (w: any): boolean => w instanceof Date || (Array.isArray(w) ? w.some(opaque) : isMap(w) && Object.entries(w).some(([k, v]) =>
  k.includes('.') || (['$gt', '$gte', '$lt', '$lte'].includes(k) && typeof v === 'string') || opaque(v)));

/** How a cached query is recorded: its where and the ids of the rows it returned, or '*' (always dropped). */
function describe(where: Record<string, any> | null, value: any): string {
  try {
    if (opaque(where) || hasText(where, nonAscii)) return '*';
    const ids = (Array.isArray(value) ? value : value ? [value] : []).map((r: any) => r?._id).filter((x: any) => x != null).map(String);
    return JSON.stringify({ w: where ?? {}, ids });
  } catch { return '*'; } // bigint and the like
}

/** Field predicates of a where, through $and/$or/$nor and operator objects: [field, operator, operand values]. */
function fields(w: any, out: [string, string, any[]][] = []): [string, string, any[]][] {
  if (!isMap(w)) return out;
  for (const [k, v] of Object.entries(w)) {
    if (k === '$and' || k === '$or' || k === '$nor') { if (Array.isArray(v)) v.forEach(x => fields(x, out)); continue; }
    if (k.startsWith('$')) continue;
    const ops: [string, any][] = isMap(v) ? Object.entries(v as any) : [['$eq', v]];
    for (const [op, o] of ops) out.push([k, op, Array.isArray(o) ? o : [o]]);
  }
  return out;
}

/**
 * True when the local matcher cannot judge a row the way the database would: the row's field is
 * an array or record (MongoDB matches array elements), or number and text that compare equal
 * numerically (MySQL: '1a' = 1; a default may read back decoded, e.g. '1.0' as 1 or '"foo"' as foo).
 */
const uncertain = (w: any, r: any): boolean => fields(w).some(([k, op, ops]) => {
  const v = r?.[k];
  if (Array.isArray(v) || (v !== null && typeof v === 'object' && !(v instanceof Date) && !Buffer.isBuffer(v))) return true;
  // $like matches the stored text, which a decoded non-text value may not spell the same ('1.0' read back as 1)
  if (op === '$like') return v != null && typeof v !== 'string';
  // text read back decoded may have had another numeric prefix as stored: '"12a"' (0 to MySQL) reads as 12a
  return ops.some(o => (typeof o === 'number' && typeof v === 'string' && (numeric(v) === o || o === 0))
    || (typeof o === 'string' && typeof v === 'number' && numeric(o) === v) || decoded(o, v));
});

/** Text as MySQL compares it with a number: its leading numeric part ('1a' is 1, '1.0' is 1), else 0. */
const numeric = (t: string): number => {
  const m = /^\s*[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/i.exec(t);
  return m ? Number(m[0]) : 0;
};

/** A text operand that reads back decoded as the row's value (SQLite parses stored JSON text: '"foo"' as foo). */
const decoded = (o: any, v: any): boolean => {
  if (typeof o !== 'string' || v === undefined) return false;
  try { const p = JSON.parse(o); return p !== null && typeof p !== 'object' && p !== o && fold(String(p)) === fold(String(v)); }
  catch { return false; }
};

/**
 * Whether writing these rows (each before and after the write) can change a cached result: a row
 * it returned changed, or a row may now match its where (dbweave's matcher as is, or on folded
 * text). Errs towards yes; anything it cannot read is a hit.
 */
function hits(d: string, rows: any[]): boolean {
  if (d === '*') return true;
  try {
    const { w, ids } = JSON.parse(d), m = matcher(w), f = matcher(fold(w));
    return rows.some(r => (r?._id != null && ids.includes(String(r._id))) || m(r) || f(fold(r)) || uncertain(w, r)
      // An ASCII query can also match non-ASCII data (e.g. ss matches ß in some collations).
      || (hasText(w, () => true) && hasText(Object.values(r ?? {}), nonAscii)));
  } catch { return true; }
}

// Running writes are a sorted set of per-write tokens scored by lease expiry (ms): an expired
// owner (a crashed process) drops out by itself instead of pinning a shared count.
const PRUNE = `local now = redis.call('time') local ms = now[1] * 1000 + math.floor(now[2] / 1000)
redis.call('zremrangebyscore', KEYS[1], '-inf', ms)`;

/**
 * Stores an entry only if no write of the table is running or finished since the read began. A
 * read that began during a write (its stamp is still that write's BEGIN stamp, ':b') is never
 * stored: if that write's END is lost, only a later completed write makes the table fillable again.
 */
const STORE = `${PRUNE.replace('KEYS[1]', 'KEYS[3]')}
local s = redis.call('get', KEYS[4]) or ''
if redis.call('zcard', KEYS[3]) > 0 or s ~= ARGV[3] or string.sub(s, -2) == ':b' then return -1 end
redis.call('setex', KEYS[1], ARGV[1], ARGV[2])
redis.call('hset', KEYS[2], KEYS[1], ARGV[4])
redis.call('expire', KEYS[2], ARGV[1])
return redis.call('hlen', KEYS[2])`;

// Begin also moves the stamp, so no fill whose read started before the write is ever stored,
// even when the write's END never reaches Redis. Stamps are unique per write boundary (never a
// counter): a stamp key evicted and recreated cannot repeat a value a paused reader recorded.
const BEGIN = `${PRUNE}
redis.call('zadd', KEYS[1], ms + ARGV[1] * 1000, ARGV[2])
redis.call('pexpire', KEYS[1], ARGV[1] * 1000)
local s = ARGV[2] .. ':b'
redis.call('set', KEYS[2], s)
return { redis.call('zcard', KEYS[1]), s }`;

const RENEW = `${PRUNE}
if not redis.call('zscore', KEYS[1], ARGV[2]) then return 0 end
redis.call('zadd', KEYS[1], 'XX', ms + ARGV[1] * 1000, ARGV[2])
return redis.call('pexpire', KEYS[1], ARGV[1] * 1000)`;

/** Running writes, the stamp, and whether this write still holds its lease. */
const STATE = `${PRUNE}
return { redis.call('zcard', KEYS[1]), redis.call('get', KEYS[2]) or '', redis.call('zscore', KEYS[1], ARGV[1]) and 1 or 0 }`;

// A write whose lease lapsed before END (a stall past the TTL) may have let fills in after its
// invalidation: it ends with a fresh namespace, dropping them.
const END = `local held = redis.call('zrem', KEYS[1], ARGV[1])
if held == 0 and ARGV[2] == '1' then redis.call('set', KEYS[3], ARGV[3]) end
redis.call('set', KEYS[2], ARGV[1] .. ':e')
return held`;

interface WriteMark {
  epoch: number;
  key: string;
  stamp?: string;
  overlapped: boolean;
  renewal?: ReturnType<typeof setInterval>;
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
  /** Per table, bumped by every write and clear: a fill whose read overlapped one is not stored. */
  private epochs = new Map<string, number>();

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
      disableOfflineQueue: true,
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

  /** Redis key names of a table: namespace version, entry index, running writes, finished-write stamp. */
  private _names(table: string, ver = '') {
    const t = encodeURIComponent(table), p = this.keyPrefix;
    // 'v2': 1.1 entries had no index and must never be read again
    return { t, ver: `${p}v2:${t}`, index: `${p}q:${t}:${ver}`, active: `${p}aw:${t}`, stamp: `${p}w:${t}` };
  }

  /**
   * `table:version:kind:where[:options]`. See stableKey for which keys are sorted; options keep
   * their order (orderBy priority). Table names are encoded (no raw ':'). `stamp`: the table's write
   * state when the read began; a fill is stored only if it is unchanged.
   */
  private async _key(table: string, kind: 'all' | 'one', where: Record<string, any> | null, options?: SelectOptions) {
    const n = this._names(table);
    let ver = '0', stamp = String(this.epochs.get(table) ?? 0);
    if (this._usesRedis()) ({ ver, stamp } = await this._ns(table));
    const key = `${n.t}:${ver}:${kind}:${stableKey(where ?? {})}${options ? ':' + stableKey(options, 'lit') : ''}`;
    return this._usesRedis() ? { key: `${this.keyPrefix}${key}`, index: this._names(table, ver).index, stamp } : { key, index: '', stamp };
  }

  private static _fresh(): string { return `${Date.now().toString(36)}.${process.pid}.${Math.random().toString(36).slice(2)}`; }

  private _usesRedis(): boolean { return this.cacheType === 'redis' && this.redisAvailable && !!this.redisClient; }

  /** Bound commands even if sent just before Redis stopped responding. */
  private async _redisCall<T>(call: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([call(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Redis cache command timed out')), REDIS_TIMEOUT);
      })]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The table's namespace version (a full clear replaces it; no key scan) and finished-write stamp. */
  private async _ns(table: string, strict = false): Promise<{ ver: string; stamp: string }> {
    const n = this._names(table);
    try {
      let [ver, stamp] = await this._redisCall(() => this.redisClient!.mGet([n.ver, n.stamp]));
      if (ver === null) {
        // missing (first use, or evicted): a new unique namespace, so earlier entries are never read again
        await this._redisCall(() => this.redisClient!.set(n.ver, CacheWrapper._fresh(), { NX: true }));
        ver = (await this._redisCall(() => this.redisClient!.get(n.ver))) ?? '0';
      }
      return { ver, stamp: stamp ?? '' };
    } catch (e) {
      this.redisAvailable = false;
      if (strict) throw e; // invalidation must not scan the 'mem' fallback's (empty) index
      return { ver: 'mem', stamp: String(this.epochs.get(table) ?? 0) };
    }
  }

  private async _getCacheValue(cache: any, key: string, index: string): Promise<any> {
    if (this.cacheType === 'redis' && this.redisAvailable && this.redisClient) {
      try {
        // an entry missing from the index (evicted on its own) can no longer be invalidated: a miss
        const [value, listed] = await this.redisClient.multi().get(key).hExists(index, key).exec() as any[];
        if (value && listed) {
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

  /** Stores a fill, unless a write of the table ran or is running since the read began (`stamp`). */
  private async _setCacheValue(cache: any, k: { key: string; index: string; stamp: string }, value: any, table: string, where: Record<string, any> | null): Promise<void> {
    const d = describe(where, value);
    if (cache instanceof LRUCache) {
      if ((this.writing.get(table) ?? 0) === 0 && k.stamp === String(this.epochs.get(table) ?? 0)) cache.set(k.key, { v: value, w: d });
      return;
    }
    if (!this._usesRedis()) return; // Redis went away mid-read: skip
    const n = this._names(table);
    try {
      const size = Number(await this.redisClient!.eval(STORE, {
        keys: [k.key, k.index, n.active, n.stamp],
        arguments: [String(Math.floor(this.ttl)), JSON.stringify(value), k.stamp, d],
      }));
      // the index keeps fields of expired entries until a write drops them: cap it with a full clear
      if (size > MAX_INDEX) await this._clearCache(table);
    } catch {
      this.redisAvailable = false;
    }
  }

  /** Drops every cached query of the table (a new Redis namespace; O(1), no key scan). */
  private async _clearCache(table: string): Promise<void> {
    this.epochs.set(table, (this.epochs.get(table) ?? 0) + 1);
    if (this.redisClient && this.cacheType === 'redis') {
      // attempted even after a failed command: other processes must stop reading this namespace.
      // Unique rather than incremented, so an evicted and recreated key never reuses one.
      try { await this._redisCall(() => this.redisClient!.set(this._names(table).ver, CacheWrapper._fresh())); }
      catch { this.redisAvailable = false; }
    }
    if (this.tableCaches[table]) this.tableCaches[table].clear();
  }

  /** Writes running per table in this process; no fill is stored while one runs. */
  private writing = new Map<string, number>();

  /** Marks a write as running: here, and for every process sharing the Redis cache. */
  private async _begin(table: string): Promise<WriteMark> {
    const running = this.writing.get(table) ?? 0;
    const epoch = (this.epochs.get(table) ?? 0) + 1;
    this.writing.set(table, running + 1);
    this.epochs.set(table, epoch);
    const n = this._names(table);
    const mark: WriteMark = { epoch, key: CacheWrapper._fresh(), overlapped: running > 0 };
    if (this._usesRedis()) {
      try {
        const [active, stamp] = await this._redisCall(() => this.redisClient!.eval(BEGIN, {
          keys: [n.active, n.stamp], arguments: [String(WRITE_MARK_TTL), mark.key],
        })) as [number, string];
        mark.stamp = stamp;
        mark.overlapped ||= active > 1;
        mark.renewal = setInterval(async () => {
          try {
            const renewed = await this._redisCall(() => this.redisClient!.eval(RENEW, {
              keys: [n.active], arguments: [String(WRITE_MARK_TTL), mark.key],
            }));
            if (!renewed) mark.overlapped = true;
          } catch { mark.overlapped = true; }
        }, WRITE_MARK_TTL * 1000 / 3);
        mark.renewal.unref();
      } catch { this.redisAvailable = false; }
    }
    return mark;
  }

  /** A concurrent write may make the before image unsuitable for predicting the stored row. */
  private async _overlapped(table: string, mark: WriteMark): Promise<boolean> {
    if (mark.overlapped || this.epochs.get(table) !== mark.epoch) return true;
    if (this.cacheType !== 'redis') return false;
    if (mark.stamp === undefined || !this._usesRedis()) return true;
    const n = this._names(table);
    try {
      const [active, stamp, held] = await this._redisCall(() => this.redisClient!.eval(STATE, {
        keys: [n.active, n.stamp], arguments: [mark.key],
      })) as [number, string, number];
      return mark.overlapped || Number(active) !== 1 || stamp !== mark.stamp || !held || this.epochs.get(table) !== mark.epoch;
    } catch { return true; }
  }

  /** Ends a write: fills that overlapped it are refused (the stamp changes). */
  private async _end(table: string, mark: WriteMark): Promise<void> {
    clearInterval(mark.renewal);
    this.writing.set(table, Math.max(0, (this.writing.get(table) ?? 1) - 1));
    this.epochs.set(table, (this.epochs.get(table) ?? 0) + 1);
    if (this.redisClient && this.cacheType === 'redis') {
      const n = this._names(table);
      // retried: until END runs, a fill that read during the write could still be stored once the lease lapses
      for (let i = 0; ; i++) {
        try {
          await this._redisCall(() => this.redisClient!.eval(END, {
            keys: [n.active, n.stamp, n.ver], arguments: [mark.key, mark.stamp === undefined ? '0' : '1', CacheWrapper._fresh()],
          }));
          break;
        } catch {
          if (i >= 2) { this.redisAvailable = false; break; }
          await new Promise(r => setTimeout(r, 50 * (i + 1)));
        }
      }
    }
  }

  /** True when the table has cached queries (else a write needs no affected-row read). */
  private async _hasEntries(table: string): Promise<boolean> {
    if (this._usesRedis()) {
      try {
        const index = this._names(table, (await this._ns(table)).ver).index;
        return (await this._redisCall(() => this.redisClient!.hLen(index))) > 0;
      } catch { return true; }
    }
    return (this.tableCaches[table]?.size ?? 0) > 0;
  }

  /**
   * The rows a write with this `where` touches, read before it runs; null when there are more than
   * MAX_ROWS (or the read fails), and the whole table is cleared instead.
   */
  private async _affected(table: string, where: Record<string, any> | null): Promise<any[] | null> {
    if (!(await this._hasEntries(table))) return [];
    try {
      const rows = await this.db.select(table, where, { limit: MAX_ROWS + 1 });
      return rows.length > MAX_ROWS ? null : rows;
    } catch { return null; }
  }

  /** Drops only the cached queries one of `rows` can affect (see `hits`); null clears the table. */
  private async _invalidate(table: string, rows: any[] | null): Promise<void> {
    if (rows === null) return this._clearCache(table);
    if (!rows.length) return;
    if (this._usesRedis()) {
      try {
        const index = this._names(table, (await this._ns(table, true)).ver).index;
        const all = await this._redisCall(() => this.redisClient!.hGetAll(index));
        const drop = Object.keys(all).filter(k => hits(all[k], rows));
        if (drop.length) await this._redisCall(() => this.redisClient!.multi().del(drop).hDel(index, drop).exec());
      } catch { await this._clearCache(table); this.redisAvailable = false; }
    }
    const cache = this.tableCaches[table];
    if (cache) for (const [k, e] of [...cache.entries()]) if (hits((e as Entry).w, rows)) cache.delete(k);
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
    const k = await this._key(table, 'all', where, options);
    let data = await this._getCacheValue(cache, k.key, k.index);
    if (data !== null && data !== undefined) return data;

    const start = Date.now();
    data = await this.db.select(table, where, options);
    (this.db as any).recordMetric?.('select', table, Date.now() - start);

    if (data !== null && data !== undefined) await this._setCacheValue(cache, k, data, table, where);
    return data;
  }

  async selectOne<T = any>(table: string, where: Record<string, any> | null = null, options?: SelectOptions): Promise<T | null> {
    const cache = this._getCache(table);
    const k = await this._key(table, 'one', where, options);
    let data = await this._getCacheValue(cache, k.key, k.index);
    if (data !== null && data !== undefined) return data;

    const start = Date.now();
    data = await this.db.selectOne(table, where, options);
    (this.db as any).recordMetric?.('selectOne', table, Date.now() - start);

    if (data !== null && data !== undefined) await this._setCacheValue(cache, k, data, table, where);
    return data;
  }
  async count(table: string, where: Record<string, any> | null = null): Promise<number> {
    return this.db.count(table, where);
  }

  /**
   * Runs a write and drops the cached queries it can change. `rows` turns the rows it touched (read
   * before it; null: unknown) and its result into every row version it wrote; null clears the
   * table. Also when the call rejects: a throwing after* hook runs after the write is saved.
   */
  private async _write<R>(table: string, op: string, where: Record<string, any> | null, run: () => Promise<R>,
    rows: (old: any[] | null, result: R | undefined) => Promise<any[] | null> | any[] | null): Promise<R> {
    const mark = await this._begin(table);
    let result: R | undefined;
    try {
      const before = where && stableKey(where);
      const old = where === null ? [] : await this._affected(table, where);
      try {
        const start = Date.now();
        result = await run();
        (this.db as any).recordMetric?.(op, table, Date.now() - start);
        return result;
      } finally {
        let r: any[] | null = null;
        try { r = await rows(old, result); } catch { r = null; }
        if (where) {
          // a before* hook that rewrote the where in place wrote other rows than the ones read
          if (stableKey(where) !== before) r = null;
          // rows another client already changed match nothing now: the where's plain values cover
          // entries for them, operators cannot, so such a write clears the table
          else if (r && old && !old.length && Object.keys(where).some(f => where[f] !== undefined && plainEq(where, f) === undefined)) r = null;
          else if (r) r = [...r, plainRow(where)];
        }
        await this._invalidate(table, r && !(await this._overlapped(table, mark)) ? r : null);
      }
    } finally {
      await this._end(table, mark);
    }
  }

  async insert(table: string, data: Record<string, any>): Promise<any> {
    // the row as stored (database defaults, before* hook changes), read back by its id
    const input = { ...data };
    return this._write(table, 'insert', null, () => this.db.insert(table, data), async (_, id) => {
      if (id === undefined || id === null) return null;
      const row = await this.db.selectOne(table, { _id: id });
      return row ? [row, { ...row, ...input }] : null;
    });
  }

  async update(table: string, data: Record<string, any>, where: Record<string, any>): Promise<number> {
    return this._write(table, 'update', where, () => this.db.update(table, data, where),
      old => old && [...old, ...old.map(r => ({ ...r, ...data }))]);
  }

  async set(table: string, data: Record<string, any>, where: Record<string, any>): Promise<any> {
    // an upsert: the matching rows change, or a row is inserted; that one is read back as stored
    const input = { ...plainRow(where), ...data };
    return this._write(table, 'set', where, () => this.db.set(table, data, where), async old => {
      if (!old) return null;
      if (old.length) return [...old, ...old.map(r => ({ ...r, ...data }))];
      const now = await this.db.select(table, where, { limit: MAX_ROWS + 1 });
      return now.length && now.length <= MAX_ROWS ? [...now, ...now.map(row => ({ ...row, ...input }))] : null;
    });
  }

  async delete(table: string, where: Record<string, any>): Promise<number> {
    return this._write(table, 'delete', where, () => this.db.delete(table, where), old => old);
  }

  async bulkInsert(table: string, dataArray: Record<string, any>[]): Promise<number> {
    // the stored rows (ids, defaults) are not returned: the table is cleared
    return this._write(table, 'bulkInsert', null, () => this.db.bulkInsert(table, dataArray), () => null);
  }

  /** Rows after an arithmetic write, as stored (SQLite may compute other values than Number()), read back by id. */
  private async _readBack(table: string, old: any[] | null): Promise<any[] | null> {
    if (!old || !old.length) return old;
    if (old.some(r => r?._id == null)) return null;
    const now = await this.db.select(table, { _id: { $in: old.map(r => r._id) } }, { limit: MAX_ROWS + 1 });
    return [...old, ...now];
  }

  async increment(table: string, increments: Record<string, number>, where: Record<string, any> = {}): Promise<number> {
    return this._write(table, 'increment', where, () => this.db.increment(table, increments, where), old => this._readBack(table, old));
  }

  async decrement(table: string, decrements: Record<string, number>, where: Record<string, any> = {}): Promise<number> {
    return this._write(table, 'decrement', where, () => this.db.decrement(table, decrements, where), old => this._readBack(table, old));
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
