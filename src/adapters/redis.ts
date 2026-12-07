import { IDatabase } from '../core/IDatabase';
import { createClient, RedisClientType, WatchError } from 'redis';
import { RedisConfig } from '../core/types';
import { matcher, plainEq, applyOptions, SelectOptions } from '../core/query';

/** Key segment for a table or field name: no raw ':' (simple names stay as they are). */
const enc = (name: string) => encodeURIComponent(name);

export class RedisDatabase extends IDatabase {
  private config: RedisConfig;
  private client: RedisClientType | null = null;
  private keyPrefix: string;
  private _isReady: boolean = false;
  private _connectionPromise: Promise<void> | null = null;
  private indexes: Record<string, string[]>;

  constructor(config: RedisConfig) {
    super();
    this.config = config;
    this.keyPrefix = config.keyPrefix || 'app:';
    this.indexes = config.indexes || {};
    this._ensureConnection();
  }

  /** Connects once; a failed connect rejects every operation instead of queueing forever. */
  private _ensureConnection(): Promise<void> {
    if (this._connectionPromise) return this._connectionPromise;
    this.client = createClient({
      url: this.config.url || this.config.uri,
      socket: {
        // a URL names the whole endpoint: host/port are not mixed into it (a URL without a port means 6379)
        ...(!(this.config.url || this.config.uri) && { host: this.config.host || '127.0.0.1', port: this.config.port || 6379 }),
        connectTimeout: 5000,
        reconnectStrategy: false,
        ...(this.config.ssl && { tls: true, ...(typeof this.config.ssl === 'object' && this.config.ssl) }),
      } as any,
      // a URL carries its own credentials: never send another endpoint's to it
      ...(!(this.config.url || this.config.uri) && { username: this.config.username, password: this.config.password }),
      database: Number(this.config.database) || 0,
    }) as RedisClientType;
    this._connectionPromise = this.client.connect().then(() => { this._isReady = true; });
    this._connectionPromise.catch(() => {});
    return this._connectionPromise;
  }

  private async _execute<T>(op: string, table: string, fn: () => Promise<T>): Promise<T> {
    await this._ensureConnection();
    const start = Date.now();
    const res = await fn();
    this.recordMetric(op, table, Date.now() - start);
    return res;
  }

  /** Removes ARGV[1] from index set KEYS[2] unless row KEYS[1] still has value ARGV[2] in field ARGV[3]. */
  private static readonly STALE_LUA = `
    -- A value's index form, as JavaScript's String(v) writes it (numbers: shortest round-trip digits)
    local function jsnum(x)
      if x ~= x then return 'NaN' end
      if x == math.huge then return 'Infinity' elseif x == -math.huge then return '-Infinity' end
      if x == 0 then return '0' end
      local s
      for p = 0, 16 do s = string.format('%.' .. p .. 'e', x); if tonumber(s) == x then break end end
      local sign, int, frac, exp = string.match(s, '^(-?)(%d)%.?(%d*)e([-+]%d+)$')
      local digits = string.gsub(int .. frac, '0+$', '')
      if digits == '' then digits = '0' end
      local e, n = tonumber(exp), #digits
      if e >= 21 or e <= -7 then
        local m = string.sub(digits, 1, 1)
        if n > 1 then m = m .. '.' .. string.sub(digits, 2) end
        return sign .. m .. 'e' .. (e >= 0 and '+' or '-') .. math.abs(e)
      elseif e >= n - 1 then return sign .. digits .. string.rep('0', e - n + 1)
      elseif e >= 0 then return sign .. string.sub(digits, 1, e + 1) .. '.' .. string.sub(digits, e + 2)
      else return sign .. '0.' .. string.rep('0', -e - 1) .. digits end
    end
    -- nil for values whose form Lua cannot reproduce (tables) or that are not indexed (null)
    local function ixform(v)
      local t = type(v)
      if t == 'number' then return jsnum(v) end
      if t == 'string' then return v end
      if t == 'boolean' then return tostring(v) end
      return nil
    end
    local val = redis.call('get', KEYS[1])
    if val then
      local f = cjson.decode(val)[ARGV[3]]
      if type(f) == 'table' then return 0 end
      if ixform(f) == ARGV[2] then return 0 end
    end
    return redis.call('srem', KEYS[2], ARGV[1])`;

  // Rows and indexes live in separate namespaces so no table name can collide with an index.
  // Table and field names are encoded (no raw ':'), so "a" + "b:c" and "a:b" + "c" stay distinct.
  private _getKey(table: string, id: string): string { return `${this.keyPrefix}r:${enc(table)}:${id}`; }
  /** Set of row ids per table: replaces KEYS scans (O(all keys), blocks Redis). */
  private _idxKey(table: string): string { return `${this.keyPrefix}i:${enc(table)}`; }
  /** Set of row ids whose `field` has a given value; the value is appended (see _ixVal). */
  private _ixPrefix(table: string, field: string): string { return `${this.keyPrefix}x:${enc(table)}:${enc(field)}:`; }
  /**
   * Index form of a value: String(v), the same loose equality queries use (arrays and objects
   * included), Dates as ISO text; null = not indexed.
   */
  private _ixVal(v: any): string | null {
    if (v instanceof Date) return v.toISOString();
    // a stored value as readers get it back (Dates inside arrays become ISO text, NaN null)
    if (v !== null && typeof v === 'object') v = JSON.parse(JSON.stringify(v));
    return v == null ? null : String(v);
  }
  /** Index key for a query operand: the form the matcher's loose equality compares. */
  private _ixKey(v: any): string | null {
    if (v instanceof Date) return v.toISOString();
    return v == null ? null : String(v);
  }
  /** Indexed fields of a table (own config entries only: a table named `constructor` has none). */
  private _ixFields(table: string): string[] {
    return Object.prototype.hasOwnProperty.call(this.indexes, table) ? this.indexes[table] : [];
  }
  /** Queues index writes for one row onto a MULTI. */
  private _ixWrite(m: any, table: string, row: any, id: string, op: 'sAdd' | 'sRem'): void {
    for (const f of this._ixFields(table)) {
      const v = this._ixVal(row[f]);
      if (v !== null) m[op](this._ixPrefix(table, f) + v, id);
    }
  }
  /** Candidate ids from a secondary index for a plain / `$eq` / `$in` condition, or null when none applies. */
  private async _ixLookup(table: string, where: Record<string, any>): Promise<string[] | null> {
    for (const f of this._ixFields(table)) {
      if (!Object.prototype.hasOwnProperty.call(where, f)) continue; // only own conditions
      const c = where[f];
      if (c === undefined) continue;
      let vals: any[];
      if (c !== null && typeof c === 'object' && !(c instanceof Date) && !Array.isArray(c)) {
        if ('$eq' in c) vals = [c.$eq];
        else if (Array.isArray(c.$in)) vals = c.$in;
        else continue;
      } else vals = [c];
      const keys = vals.map(v => this._ixKey(v));
      if (keys.some(k => k === null)) continue; // null/missing rows are not indexed
      if (!keys.length) return [];
      const full = keys.map(k => this._ixPrefix(table, f) + k);
      return full.length === 1 ? this.client!.sMembers(full[0]) : this.client!.sUnion(full);
    }
    return null;
  }

  /** Storage id: `_id`, else `id` (null counts as missing). */
  private _rowId(row: any): string { return String(row._id ?? row.id); }

  private async _load(table: string, ids: string[], where: Record<string, any>): Promise<any[]> {
    if (!ids.length) return [];
    const vals = await this.client!.mGet(ids.map(id => this._getKey(table, id)));
    const rows: any[] = [];
    const m = matcher(where);
    for (const v of vals) {
      if (!v) continue;
      const row = JSON.parse(v);
      if (m(row)) rows.push(row);
    }
    return rows;
  }

  /**
   * Loads matching rows. A where on `_id` reads one key (ids are unique per table).
   * Anything else, `id` included, scans the table's index since it may match many rows.
   */
  private async _find(table: string, where: Record<string, any> = {}): Promise<any[]> {
    const id = plainEq(where, '_id');
    if (id != null) return this._load(table, [String(id)], where);
    const ids = await this._ixLookup(table, where);
    return this._load(table, ids ?? await this.client!.sMembers(this._idxKey(table)), where);
  }

  /** The field whose value is the row's storage key. */
  private _idField(row: any): '_id' | 'id' { return row._id != null ? '_id' : 'id'; }

  private _prepare(data: Record<string, any>): Record<string, any> {
    const d = { ...data };
    if (d._id == null && d.id == null) d._id = Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
    return d;
  }

  async select<T = any>(table: string, where: Record<string, any> | null = {}, options?: SelectOptions): Promise<T[]> {
    return this._execute('select', table, async () => applyOptions(await this._find(table, where || {}), options));
  }

  async selectOne<T = any>(table: string, where: Record<string, any> | null = {}, options?: SelectOptions): Promise<T | null> {
    const res = await this.select<T>(table, where, { ...options, limit: 1 });
    return res[0] || null;
  }

  async insert(table: string, data: Record<string, any>): Promise<any> {
    await this.runHooks('beforeInsert', table, data);
    return this._execute('insert', table, async () => {
      const d = this._prepare(data);
      const id = this._rowId(d);
      const m = this.client!.multi().set(this._getKey(table, id), JSON.stringify(d)).sAdd(this._idxKey(table), id);
      this._ixWrite(m, table, d, id, 'sAdd');
      await m.exec();
      await this.runHooks('afterInsert', table, d);
      return d._id ?? d.id;
    });
  }

  async update(table: string, data: Record<string, any>, where: Record<string, any>): Promise<number> {
    await this.runHooks('beforeUpdate', table, { data, where });
    const affected = await this._execute('update', table, async () => {
      const rows = await this._find(table, where);
      if (!rows.length) return 0;
      const idx = this._idxKey(table);
      const plan = rows.map(row => {
        const next = { ...row, ...data };
        return { row, next, oldId: this._rowId(row), newId: this._rowId(next) };
      });
      const moves = plan.filter(p => p.newId !== p.oldId);
      const write = (m: any) => {
        // All source removals first, so a later removal cannot delete an earlier move's destination (a->b, b->c)
        for (const p of plan) if (p.newId !== p.oldId) m.del(this._getKey(table, p.oldId)).sRem(idx, p.oldId);
        for (const p of plan) this._ixWrite(m, table, p.row, p.oldId, 'sRem');
        for (const p of plan) {
          m.set(this._getKey(table, p.newId), JSON.stringify(p.next)).sAdd(idx, p.newId);
          this._ixWrite(m, table, p.next, p.newId, 'sAdd');
        }
        return m.exec();
      };
      if (!moves.length) { await write(this.client!.multi()); return rows.length; }

      // An id change must not overwrite another row: check targets under WATCH, then write atomically.
      const targets = moves.map(p => p.newId);
      if (new Set(plan.map(p => p.newId)).size !== plan.length) throw new Error(`update would give several rows the same id in "${table}"`);
      const sources = new Set(plan.map(p => p.oldId));
      await this.client!.executeIsolated(async iso => {
        const keys = targets.map(id => this._getKey(table, id));
        await iso.watch(keys);
        const exists = await iso.exists(keys.filter((_, i) => !sources.has(targets[i])));
        if (exists) { await iso.unwatch(); throw new Error(`update would overwrite an existing row id in "${table}"`); }
        await write(iso.multi());
      });
      return rows.length;
    });
    await this.runHooks('afterUpdate', table, { affected });
    return affected;
  }

  async delete(table: string, where: Record<string, any>): Promise<number> {
    await this.runHooks('beforeDelete', table, where);
    const affected = await this._execute('delete', table, async () => {
      const rows = await this._find(table, where);
      if (!rows.length) return 0;
      const ids = rows.map(r => this._rowId(r));
      const m = this.client!.multi().del(ids.map(id => this._getKey(table, id))).sRem(this._idxKey(table), ids);
      rows.forEach((r, i) => this._ixWrite(m, table, r, ids[i], 'sRem'));
      const [removed] = await m.exec();
      return Number(removed); // rows a concurrent write already moved or deleted are not counted
    });
    await this.runHooks('afterDelete', table, { affected });
    return affected;
  }

  /** Without a condition: the size of the table's id set, no rows loaded. */
  async count(table: string, where: Record<string, any> | null = null): Promise<number> {
    return this._execute('count', table, async () => {
      if (!where || !Object.keys(where).some(k => where[k] !== undefined)) return this.client!.sCard(this._idxKey(table));
      return (await this._find(table, where)).length;
    });
  }

  async set(table: string, data: Record<string, any>, where: Record<string, any>): Promise<any> {
    const ex = await this.selectOne(table, where);
    return ex ? this.update(table, data, where) : this.insert(table, { ...data, ...where });
  }

  async bulkInsert(table: string, dataArray: Record<string, any>[]): Promise<number> {
    if (!dataArray.length) return 0;
    for (const data of dataArray) await this.runHooks('beforeInsert', table, data);
    const rows = dataArray.map(d => this._prepare(d));
    await this._execute('bulkInsert', table, async () => {
      const m = this.client!.multi();
      for (const d of rows) {
        const id = this._rowId(d);
        m.set(this._getKey(table, id), JSON.stringify(d));
        this._ixWrite(m, table, d, id, 'sAdd');
      }
      m.sAdd(this._idxKey(table), rows.map(d => this._rowId(d)));
      await m.exec();
    });
    await this.finishBulk(table, rows);
    return rows.length;
  }

  /**
   * Atomic per-row increment: read, change and write under WATCH, retried if the row changed meanwhile.
   * Other fields are written back exactly as stored, and indexes follow the stored values.
   */
  async increment(table: string, incs: Record<string, number>, where: Record<string, any> = {}): Promise<number> {
    return this._execute('increment', table, async () => {
      const rows = await this._find(table, where);
      for (const r of rows) {
        const f = this._idField(r);
        if ('_id' in incs || f in incs) throw new Error(`Cannot increment "${'_id' in incs ? '_id' : f}": it is the row's storage id in "${table}"`);
      }
      const done = await Promise.all(rows.map(r => this._incrRow(table, this._rowId(r), incs)));
      return done.filter(Boolean).length; // rows deleted meanwhile are not counted
    });
  }

  /** False when the row no longer exists. */
  private async _incrRow(table: string, id: string, incs: Record<string, number>): Promise<boolean> {
    const key = this._getKey(table, id);
    for (;;) {
      try {
        return await this.client!.executeIsolated(async iso => {
          await iso.watch(key);
          const raw = await iso.get(key);
          if (!raw) { await iso.unwatch(); return false; }
          // null prototype: a field named __proto__ is stored as a field
          const row = JSON.parse(raw), next = Object.assign(Object.create(null), row);
          for (const f of Object.keys(incs)) {
            const v = (Number(row[f]) || 0) + incs[f];
            if (!Number.isFinite(v)) { await iso.unwatch(); throw new Error(`increment of "${f}" in "${table}" is not a finite number`); }
            next[f] = v;
          }
          const m = iso.multi();
          this._ixWrite(m, table, row, id, 'sRem');
          m.set(key, JSON.stringify(next));
          this._ixWrite(m, table, next, id, 'sAdd');
          await m.exec();
          return true;
        });
      } catch (e) { if (!(e instanceof WatchError)) throw e; }
    }
  }

  async decrement(table: string, decs: Record<string, number>, where: Record<string, any> = {}): Promise<number> {
    const incs: any = {};
    for (const k in decs) incs[k] = -decs[k];
    return this.increment(table, incs, where);
  }

  /** Redis cannot roll back, so there are no multi-operation transactions; each single operation is atomic. */
  async transaction<R>(_fn: (tx: IDatabase) => Promise<R>): Promise<R> {
    throw new Error('Redis adapter does not support transactions: Redis has no rollback. Each single operation is already atomic.');
  }

  /** Rebuilds a table's secondary indexes, e.g. after adding one to the config for existing rows. */
  async reindex(table: string): Promise<number> {
    // Adds missing entries first, then removes stale ones after re-checking each row, so the index
    // never misses a row while this runs, and a concurrent write's fresh entry is never removed.
    return this._execute('reindex', table, async () => {
      const rows = await this._load(table, await this.client!.sMembers(this._idxKey(table)), {});
      const m = this.client!.multi();
      for (const r of rows) this._ixWrite(m, table, r, this._rowId(r), 'sAdd');
      await m.exec();
      for (const f of this._ixFields(table)) {
        const prefix = this._ixPrefix(table, f);
        const want = new Map<string, Set<string>>();
        for (const r of rows) {
          const v = this._ixVal(r[f]);
          if (v !== null) (want.get(v) ?? want.set(v, new Set()).get(v)!).add(this._rowId(r));
        }
        for await (const batch of this.client!.scanIterator({ MATCH: prefix.replace(/[*?[\]\\]/g, '\\$&') + '*', COUNT: 500 })) {
          for (const key of Array.isArray(batch) ? batch : [batch]) {
            const v = key.slice(prefix.length), keep = want.get(v);
            for (const id of await this.client!.sMembers(key)) {
              if (keep?.has(id)) continue;
              await this.client!.eval(RedisDatabase.STALE_LUA, { keys: [this._getKey(table, id), key], arguments: [id, v, f] });
            }
          }
        }
      }
      return rows.length;
    });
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
