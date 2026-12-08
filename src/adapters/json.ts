import { IDatabase } from '../core/IDatabase';
import fs from 'fs/promises';
import { writeFileAtomic, writeFileAtomicSync } from '../core/fsutil';
import path from 'path';
import { JsonConfig } from '../core/types';
import { matcher, applyOptions, SelectOptions } from '../core/query';

export class JsonDatabase extends IDatabase {
  private filePath: string;
  private db: Record<string, any[]> = {};
  private isDirty: boolean = false;
  private isWriting: boolean = false;
  private writeQueue: Array<{ operation: () => any; resolve: (val: any) => void; reject: (err: any) => void }> = [];
  private saveDebounceTimeout: NodeJS.Timeout | null = null;
  private saveInterval: number;
  private initPromise: Promise<void>;
  private maxIds = new Map<string, number>();
  private pretty: boolean;
  /** Set while a transaction runs: uncommitted data is never saved. */
  private txActive = false;
  /** The committed data while a transaction runs. */
  private txSnap: Record<string, any[]> | null = null;

  constructor(config: JsonConfig) {
    super();
    if (!config || !config.path) throw new Error('JsonDB: "path" gereklidir.');
    this.filePath = config.path;
    this.saveInterval = config.saveInterval || 500;
    this.pretty = config.pretty ?? false;
    process.on('exit', this._onExit);
    this.initPromise = this._load();
    this.initPromise.catch(() => {}); // reported by every operation instead
  }

  private async _execute<T>(op: string, table: string, fn: () => T): Promise<T> {
    const start = Date.now();
    const res = await fn();
    this.recordMetric(op, table, Date.now() - start);
    return res;
  }

  private readonly _onExit = () => this.flushSync();
  /** Set when the file could not be read: nothing is ever written over it. */
  private _loadError: Error | null = null;

  /**
   * Only a missing file starts an empty database. An unreadable or corrupt file is an error for
   * every operation, and the file is never overwritten.
   */
  private async _load(): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    let text: string;
    try { text = await fs.readFile(this.filePath, 'utf-8'); }
    catch (error: any) {
      if (error.code === 'ENOENT') { this.db = {}; return; }
      throw this._fail(`cannot read ${this.filePath}: ${error.message}`);
    }
    if (text.trim() === '') { this.db = {}; return; } // an empty file is an empty database
    let data: any;
    try { data = JSON.parse(text); } catch (error: any) { throw this._fail(`${this.filePath} is not valid JSON (${error.message})`); }
    if (data === null || typeof data !== 'object' || Array.isArray(data) || Object.values(data).some(t => !Array.isArray(t)))
      throw this._fail(`${this.filePath} is not a dbweave JSON database (expected { table: [rows] })`);
    this.db = data;
  }

  private _fail(msg: string): Error {
    this._loadError = new Error(`JsonDB: ${msg}. The file was left untouched.`);
    return this._loadError;
  }

  /** Numeric value of an id ("7" counts as 7, so generated ids never collide with it). */
  private static _num(id: any): number {
    const n = typeof id === 'number' ? id : typeof id === 'string' && id.trim() !== '' ? Number(id) : NaN;
    return Number.isSafeInteger(n) ? n : 0; // ids outside the safe range never seed the counter
  }

  private _maxId(table: string): number {
    let max = this.maxIds.get(table) ?? -1;
    if (max < 0) {
      max = 0;
      for (const row of this.db[table]) { const n = JsonDatabase._num(row._id); if (n > max) max = n; }
      this.maxIds.set(table, max);
    }
    return max;
  }

  /** Keeps the counter ahead of explicitly supplied numeric ids. */
  private _seenId(table: string, id: any): void {
    const n = JsonDatabase._num(id);
    if (n > this._maxId(table)) this.maxIds.set(table, n);
  }

  private _nextId(table: string): number {
    const next = this._maxId(table) + 1;
    if (!Number.isSafeInteger(next)) throw new Error(`JsonDB: next _id for "${table}" exceeds Number.MAX_SAFE_INTEGER`);
    this.maxIds.set(table, next);
    return next;
  }

  private _serialize(data: Record<string, any[]> = this.db): string {
    return this.pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
  }

  private _queueRequest<T>(operation: () => T): Promise<T> {
    // A call that passed the gate just before a transaction opened must not write into it
    if (this.txActive && this._txHooks === null) return this._gate().then(() => this._queueRequest(operation));
    return new Promise((resolve, reject) => {
      this.writeQueue.push({ operation, resolve, reject });
      this._processQueue();
    });
  }

  private async _processQueue(): Promise<void> {
    if (this.isWriting || this.writeQueue.length === 0) return;
    this.isWriting = true;
    const item = this.writeQueue.shift();
    if (item) {
      try {
        const result = item.operation();
        this.isDirty = true; this._scheduleSave();
        item.resolve(result);
      } catch (error) { item.reject(error); }
      finally { this.isWriting = false; this._processQueue(); }
    }
  }

  private _scheduleSave(): void {
    if (this.saveDebounceTimeout) clearTimeout(this.saveDebounceTimeout);
    this.saveDebounceTimeout = setTimeout(() => this._saveNow(), this.saveInterval);
  }

  /** Data handed to a write that has not finished yet (flushed synchronously on exit). */
  private _pending: string | null = null;
  /** Writes run one after another, so an older snapshot never lands after a newer one. */
  private _saving: Promise<void> = Promise.resolve();

  private _saveNow(): Promise<void> {
    if (!this.isDirty || this.txActive || this._loadError) return this._saving;
    if (this.saveDebounceTimeout) clearTimeout(this.saveDebounceTimeout);
    this.saveDebounceTimeout = null;
    let data: string;
    try { data = this._serialize(); } catch (error) { console.error("JsonDB save error:", error); return this._saving; }
    // later writes mark it dirty again, so a change made while writing is never lost
    this.isDirty = false;
    this._pending = data;
    this._saving = this._saving
      .then(() => writeFileAtomic(this.filePath, data))
      .then(() => { this._saveFailed = false; })
      .catch(error => { this.isDirty = true; this._saveFailed = true; console.error("JsonDB save error:", error); })
      .finally(() => { if (this._pending === data) this._pending = null; });
    return this._saving;
  }

  private flushSync(): void {
    // During a transaction only the committed snapshot may reach disk
    if (this._loadError) return;
    const live = !this.txSnap && (this.isDirty || this._pending !== null);
    try {
      const data = this.txSnap ? this._serialize(this.txSnap) : live ? (this.isDirty ? this._serialize() : this._pending) : null;
      if (data !== null) writeFileAtomicSync(this.filePath, data);
      if (live) { this.isDirty = false; this._pending = null; }
    } catch (error) { }
  }

  /**
   * Snapshot / restore over the in-memory data. Other operations wait until the transaction ends,
   * and nothing uncommitted reaches disk (an exit during it writes the last committed state).
   * Use `tx` inside, never `db`.
   */
  async transaction<R>(fn: (tx: IDatabase) => Promise<R>): Promise<R> {
    let tx!: this;
    const res = await this.exclusive('initPromise', async open => {
      const snap = structuredClone(this.db);
      const ids = new Map(this.maxIds);
      this.txSnap = snap;
      this.txActive = true;
      try {
        tx = this.txView({ initPromise: open });
        return await this.runTx(tx, fn, async () => {}, async () => {
          this.db = snap;
          this.maxIds = ids;
          this.isDirty = true;
        });
      } finally {
        this.txActive = false;
        this.txSnap = null;
        if (this.isDirty) this._scheduleSave();
      }
    });
    await this.afterCommit(tx);
    return res;
  }

  /** Waits until no transaction other than the caller's own is open. */
  private async _gate(): Promise<void> {
    do await this.initPromise; while (this.txActive && this._txHooks === null);
  }

    async ensureTable(table: string): Promise<void> {
    await this._gate();
    if (!this.db[table]) { return this._queueRequest(() => { if (!this.db[table]) this.db[table] = []; }); }
  }

  async insert(table: string, data: Record<string, any>): Promise<number> {
    await this.runHooks('beforeInsert', table, data);
    return this._execute('insert', table, async () => {
      await this.ensureTable(table);
      return this._queueRequest(() => {
        const newRow = { _id: data._id ?? this._nextId(table), ...data };
        this._seenId(table, newRow._id);
        const newId = newRow._id;
        this.db[table].push(newRow);
        return newRow;
      }).then(async newRow => {
        await this.runHooks('afterInsert', table, newRow);
        return newRow._id;
      });
    });
  }

  async update(table: string, data: Record<string, any>, where: Record<string, any>): Promise<number> {
    await this.runHooks('beforeUpdate', table, { data, where });
    return this._execute('update', table, async () => {
      await this.ensureTable(table);
      return this._queueRequest(() => {
        let affected = 0;
        const m = matcher(where);
        for (const row of this.db[table]) if (m(row)) { Object.assign(row, data); this._seenId(table, row._id); affected++; }
        return affected;
      });
    }).then(async affected => { await this.runHooks('afterUpdate', table, { affected }); return affected; });
  }

  async delete(table: string, where: Record<string, any>): Promise<number> {
    await this.runHooks('beforeDelete', table, where);
    return this._execute('delete', table, async () => {
      await this.ensureTable(table);
      return this._queueRequest(() => {
        const initial = this.db[table].length;
        const m = matcher(where);
        this.db[table] = this.db[table].filter(row => !m(row));
        return initial - this.db[table].length;
      });
    }).then(async affected => { await this.runHooks('afterDelete', table, { affected }); return affected; });
  }

  async select<T = any>(table: string, where: Record<string, any> | null = null, options?: SelectOptions): Promise<T[]> {
    return this._execute('select', table, async () => {
      await this._gate();
      const rows = (this.db[table] || []).filter(matcher(where));
      return structuredClone(applyOptions(rows, options)) as T[];
    });
  }


  async selectOne<T = any>(table: string, where: Record<string, any> | null = null, options?: SelectOptions): Promise<T | null> {
    return this._execute('selectOne', table, async () => {
      await this._gate();
      const rows = this.db[table] || [];
      const m = matcher(where);
      const row = options ? applyOptions(rows.filter(m), { ...options, limit: 1 })[0] : rows.find(m);
      return row ? structuredClone(row) as T : null;
    });
  }

  async count(table: string, where: Record<string, any> | null = null): Promise<number> {
    await this._gate();
    return (this.db[table] || []).filter(matcher(where)).length;
  }


  async set(table: string, data: Record<string, any>, where: Record<string, any>): Promise<any> {
    const ex = await this.selectOne(table, where);
    return ex ? this.update(table, data, where) : this.insert(table, { ...where, ...data });
  }

  async bulkInsert(table: string, dataArray: Record<string, any>[]): Promise<number> {
    if (!dataArray.length) return 0;
    await this.prepareBulk(table, dataArray);
    let snapshots: Record<string, any>[] = [];
    const count = await this._execute('bulkInsert', table, async () => {
      await this.ensureTable(table);
      return this._queueRequest(() => {
        // Build every row (ids, clones) before touching the table: a non-cloneable row or
        // id overflow throws here and leaves both the table and the id counter unchanged.
        let max = this._maxId(table);
        const rows = dataArray.map(data => {
          let id = data._id;
          if (id == null) {
            id = max + 1;
            if (!Number.isSafeInteger(id)) throw new Error(`JsonDB: next _id for "${table}" exceeds Number.MAX_SAFE_INTEGER`);
          }
          max = Math.max(max, JsonDatabase._num(id));
          // spread (not Object.assign) keeps an own `__proto__` field; _id stays first, as in insert()
          const row: Record<string, any> = { _id: id, ...data };
          row._id = id;
          return structuredClone(row);
        });
        snapshots = rows.map(r => structuredClone(r)); // hook payloads, unaffected by later writes
        for (const row of rows) this.db[table].push(row); // no spread: huge batches would exceed the argument limit
        this.maxIds.set(table, max);
        return rows.length;
      });
    });
    await this.finishBulk(table, snapshots);
    return count;
  }

  async increment(table: string, incs: Record<string, number>, where: Record<string, any> = {}): Promise<number> {
    return this._execute('increment', table, async () => {
      await this.ensureTable(table);
      return this._queueRequest(() => {
        let affected = 0;
        const m = matcher(where);
        for (const row of this.db[table]) {
          if (m(row)) {
            for (const f in incs) row[f] = (Number(row[f]) || 0) + incs[f];
            this._seenId(table, row._id);
            affected++;
          }
        }
        return affected;
      });
    });
  }

  async decrement(table: string, decs: Record<string, number>, where: Record<string, any> = {}): Promise<number> {
    const incs: any = {};
    for (const k in decs) incs[k] = -decs[k];
    return this.increment(table, incs, where);
  }

  /** The last save failed (dirty for that reason, not because of a write made while it ran). */
  private _saveFailed = false;

  async close(): Promise<void> {
    let saving = this._saveNow();
    for (let i = 0; ; i++) {
      await saving;
      const latest = this._saving;
      if (saving === latest && !this.isDirty) break;
      // A debounce may have queued another snapshot and cleared the dirty flag.
      // Wait for it before deciding whether a retry is needed.
      if (i === 100 || (saving === latest && (this._saveFailed || this._loadError || this.txActive))) {
        throw new Error(`could not save ${this.filePath} (see the logged error); the exit handler will retry`);
      }
      saving = saving === latest ? this._saveNow() : latest;
    }
    process.off('exit', this._onExit);
  }
}

export default JsonDatabase;
