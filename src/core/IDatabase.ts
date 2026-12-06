import { telemetry } from './telemetry';
import type { SelectOptions } from './query';
import { Table } from './table';

/** A row's own value for `key`; missing, inherited or undefined values become null. */
export const ownValue = (row: Record<string, any>, key: string): any =>
  Object.prototype.hasOwnProperty.call(row, key) && row[key] !== undefined ? row[key] : null;

export type HookType = 'beforeInsert' | 'afterInsert' | 'beforeUpdate' | 'afterUpdate' | 'beforeDelete' | 'afterDelete';
export type HookFunction = (table: string, data: any) => Promise<void> | void;

/**
 * Defines the common interface that all database adapters must implement.
 */
export abstract class IDatabase {
  protected hooks: Record<HookType, HookFunction[]> = {
    beforeInsert: [],
    afterInsert: [],
    beforeUpdate: [],
    afterUpdate: [],
    beforeDelete: [],
    afterDelete: [],
  };

  /**
   * Registers a lifecycle hook.
   */
  public on(hook: HookType, fn: HookFunction): void {
    if (this.hooks[hook]) {
      this.hooks[hook].push(fn);
    }
  }

  /** Inside a transaction: after* hook calls held until commit (null outside one). */
  protected _txHooks: Array<[HookType, string, any]> | null = null;

  protected async runHooks(hook: HookType, table: string, data: any): Promise<void> {
    if (this._txHooks && hook.startsWith('after')) { this._txHooks.push([hook, table, data]); return; }
    for (const fn of this.hooks[hook]) {
      await fn(table, data);
    }
  }

  /**
   * Runs `fn` atomically: everything done through `tx` commits together, or rolls back if `fn` throws.
   * after* hooks run only once the transaction commits. Adapters without support throw.
   */
  async transaction<R>(fn: (tx: IDatabase) => Promise<R>): Promise<R> {
    throw new Error(`${this.constructor.name} does not support transactions`);
  }

  /**
   * The adapter as seen by one transaction: `overrides` replace fields for reads (its connection, its gate),
   * every other field read or written is the adapter's own. A nested transaction joins this one.
   */
  protected txView(overrides: Record<string, any> = {}): this {
    const o: Record<PropertyKey, any> = { ...overrides, _txHooks: [], _onCommit: [] };
    const tx: this = new Proxy(this, {
      get: (t, k, r) => (k in o ? o[k] : Reflect.get(t, k, r)),
      set: (t, k, v) => (k in o ? ((o[k] = v), true) : Reflect.set(t, k, v)),
    });
    o.transaction = (fn: (tx: IDatabase) => Promise<any>) => fn(tx);
    return tx;
  }

  /**
   * Runs `fn` on `tx`, then commits, or rolls back and rethrows. A failed commit also rolls back,
   * so the connection never stays inside an open transaction. Call `afterCommit(tx)` once the
   * transaction's connection or gate is released.
   */
  protected async runTx<R>(tx: this, fn: (tx: IDatabase) => Promise<R>, commit: () => Promise<unknown>, rollback: () => Promise<unknown>): Promise<R> {
    let res: R;
    try {
      res = await fn(tx);
      await commit();
    } catch (e) {
      await rollback();
      throw e;
    }
    return res;
  }

  /**
   * Fires the after* hooks a committed transaction held. Runs after the transaction's gate is released,
   * so a hook may use the database again without waiting on the transaction it belongs to.
   */
  protected async afterCommit(tx: this): Promise<void> {
    // commit-stage callbacks first (e.g. cache invalidation), so hooks never read stale state
    for (const f of (tx as any)._onCommit as Array<() => Promise<void>>) await f();
    for (const [h, t, d] of (tx as any)._txHooks as Array<[HookType, string, any]>) await this.runHooks(h, t, d);
  }

  /**
   * For adapters on one connection or in memory: `field` is the promise every operation awaits.
   * It stays pending until `body` settles, so operations outside the transaction (and other
   * transactions) wait instead of mixing in. `body` gets the field's earlier value to use inside.
   */
  protected async exclusive<R>(field: string, body: (open: Promise<any>) => Promise<R>): Promise<R> {
    const self = this as any, prev: Promise<any> = Promise.resolve(self[field]);
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const next = prev.then(() => gate);
    next.catch(() => {}); // a failed connection is reported by the operations themselves
    self[field] = next;
    try { await prev; return await body(prev); } finally { release(); }
  }

  /**
   * Runs beforeInsert on every row and returns the union of their columns,
   * with the first non-null value per column as a type sample.
   */
  protected async prepareBulk(table: string, rows: Record<string, any>[]): Promise<{ keys: string[]; sample: Record<string, any> }> {
    // null prototype: a column named e.g. `constructor` must not look already-set
    const sample: Record<string, any> = Object.create(null);
    for (const row of rows) {
      await this.runHooks('beforeInsert', table, row);
      for (const k of Object.keys(row)) if (sample[k] === undefined || sample[k] === null) sample[k] = row[k];
    }
    return { keys: Object.keys(sample), sample };
  }

  /** Runs afterInsert for every row once the bulk write is committed. */
  protected async finishBulk(table: string, rows: Record<string, any>[]): Promise<void> {
    if (!this.hooks.afterInsert.length) return;
    for (const row of rows) await this.runHooks('afterInsert', table, row);
  }

  /**
   * Returns performance metrics for the database and cache.
   */
  public getMetrics() {
    return telemetry.getMetrics();
  }

  protected recordMetric(operation: string, table: string, duration: number) {
    telemetry.recordDb({
      operation,
      table,
      duration,
      timestamp: Date.now()
    });
  }

  /**
   * Selects multiple records based on the specified conditions.
   */
  abstract select<T = any>(table: string, where?: Record<string, any> | null, options?: SelectOptions): Promise<T[]>;

  /**
   * Selects a single record based on the specified conditions.
   */
  abstract selectOne<T = any>(table: string, where?: Record<string, any> | null, options?: SelectOptions): Promise<T | null>;

  /** A typed view of one table: `db.table<User>('users').select({ age: { $gt: 18 } })`. */
  table<T extends object = Record<string, any>>(name: string): Table<T> {
    return new Table<T>(this, name);
  }

  /** Number of matching records. Adapters with a query engine override this. */
  async count(table: string, where?: Record<string, any> | null): Promise<number> {
    return (await this.select(table, where)).length;
  }

  /** Whether at least one record matches. */
  async exists(table: string, where?: Record<string, any> | null): Promise<boolean> {
    return (await this.selectOne(table, where)) !== null;
  }

  /**
   * Inserts a new record.
   */
  abstract insert(table: string, data: Record<string, any>): Promise<number | string | any>;

  /**
   * Updates records matching the specified conditions.
   */
  abstract update(table: string, data: Record<string, any>, where: Record<string, any>): Promise<number>;

  /**
   * Updates a record or inserts it as a new record if it doesn't exist (Upsert).
   */
  abstract set(table: string, data: Record<string, any>, where: Record<string, any>): Promise<any>;

  /**
   * Deletes records matching the specified conditions.
   */
  abstract delete(table: string, where: Record<string, any>): Promise<number>;

  /**
   * Inserts multiple records in bulk.
   */
  abstract bulkInsert(table: string, dataArray: Record<string, any>[]): Promise<number>;

  /**
   * Increments numeric fields.
   */
  abstract increment(table: string, increments: Record<string, number>, where: Record<string, any>): Promise<number>;

  /**
   * Decrements numeric fields.
   */
  abstract decrement(table: string, decrements: Record<string, number>, where: Record<string, any>): Promise<number>;

  /**
   * Safely closes the database connection.
   */
  abstract close(): Promise<void>;
}

export default IDatabase;
