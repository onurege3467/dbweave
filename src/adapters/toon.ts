import { IDatabase } from '../core/IDatabase';
import fs from 'fs/promises';
import { writeFileAtomic, writeFileAtomicSync } from '../core/fsutil';
import path from 'path';
import { stringify, parse } from '../core/toonFormat';
import { ToonConfig } from '../core/types';
import { matcher, applyOptions, SelectOptions } from '../core/query';

export class ToonDatabase extends IDatabase {
  private filePath: string;
  private db: Record<string, any[]> = {};
  private isDirty: boolean = false;
  private isWriting: boolean = false;
  private writeQueue: Array<{ operation: () => any; resolve: (val: any) => void; reject: (err: any) => void }> = [];
  private saveDebounceTimeout: NodeJS.Timeout | null = null;
  private saveInterval: number;
  private initPromise: Promise<void>;
  /** Set while a transaction runs: uncommitted data is never saved. */
  private txActive = false;
  /** The committed data while a transaction runs. */
  private txSnap: Record<string, any[]> | null = null;

  constructor(config: ToonConfig) {
    super();
    if (!config || !config.path) throw new Error('ToonDB: "path" gereklidir.');
    this.filePath = config.path;
    this.saveInterval = config.saveInterval || 500;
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
    if (text.trim() === '') { this.db = {}; return; }
    let data: any;
    try { data = parse(text); } catch (error: any) { throw this._fail(`${this.filePath} is not valid TOON (${error.message})`); }
    if (data === null || typeof data !== 'object' || Array.isArray(data) || Object.values(data).some(t => !Array.isArray(t)))
      throw this._fail(`${this.filePath} is not a dbweave TOON database (expected tables of rows)`);
    this.db = data;
  }

  private _fail(msg: string): Error {
    this._loadError = new Error(`ToonDB: ${msg}. The file was left untouched.`);
    return this._loadError;
  }

  private _getTable(table: string): any[] {
    const data = this.db[table];
    return Array.isArray(data) ? data : [];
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
        this.isDirty = true;
        this._scheduleSave();
        item.resolve(result);
      } catch (error) {
        item.reject(error);
      } finally {
        this.isWriting = false;
        this._processQueue();
      }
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
    try { data = stringify(this.db); } catch (error) { console.error("ToonDB save error:", error); return this._saving; }
    // later writes mark it dirty again, so a change made while writing is never lost
    this.isDirty = false;
    this._pending = data;
    this._saving = this._saving
      .then(() => writeFileAtomic(this.filePath, data))
      .then(() => { this._saveFailed = false; })
      .catch(error => { this.isDirty = true; this._saveFailed = true; console.error("ToonDB save error:", error); })
      .finally(() => { if (this._pending === data) this._pending = null; });
    return this._saving;
  }

  private flushSync(): void {
    // During a transaction only the committed snapshot may reach disk
    if (this._loadError) return;
    const live = !this.txSnap && (this.isDirty || this._pending !== null);
    try {
      const data = this.txSnap ? stringify(this.txSnap) : live ? (this.isDirty ? stringify(this.db) : this._pending) : null;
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
      this.txSnap = snap;
      this.txActive = true;
      try {
        tx = this.txView({ initPromise: open });
        return await this.runTx(tx, fn, async () => {}, async () => {
          this.db = snap;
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
    if (!Array.isArray(this.db[table])) {
      return this._queueRequest(() => {
        if (!Array.isArray(this.db[table])) this.db[table] = [];
      });
    }
  }

  async insert(table: string, data: Record<string, any>): Promise<number> {
    await this.runHooks('beforeInsert', table, data);
    return this._execute('insert', table, async () => {
      await this.ensureTable(table);
      return this._queueRequest(() => {
        const tableData = this._getTable(table);
        const maxId = tableData.reduce((max, row) => (row._id > max ? row._id : max), 0);
        const newId = maxId + 1;
        const newRow = { _id: newId, ...data };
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
        const tableData = this._getTable(table);
        const m = matcher(where);
        tableData.forEach(row => {
          if (m(row)) {
            Object.assign(row, data);
            affected++;
          }
        });
        return affected;
      });
    }).then(async affected => { await this.runHooks('afterUpdate', table, { affected }); return affected; });
  }

  async delete(table: string, where: Record<string, any>): Promise<number> {
    await this.runHooks('beforeDelete', table, where);
    return this._execute('delete', table, async () => {
      await this.ensureTable(table);
      return this._queueRequest(() => {
        const tableData = this._getTable(table);
        const initial = tableData.length;
        const m = matcher(where);
        this.db[table] = tableData.filter(row => !m(row));
        return initial - this.db[table].length;
      });
    }).then(async affected => { await this.runHooks('afterDelete', table, { affected }); return affected; });
  }

  async select<T = any>(table: string, where: Record<string, any> | null = null, options?: SelectOptions): Promise<T[]> {
    return this._execute('select', table, async () => {
      await this._gate();
      const tableData = this._getTable(table);
      const results = applyOptions(tableData.filter(matcher(where)), options);
      return JSON.parse(JSON.stringify(results)) as T[];
    });
  }

  async selectOne<T = any>(table: string, where: Record<string, any> | null = null, options?: SelectOptions): Promise<T | null> {
    const res = await this.select<T>(table, where, { ...options, limit: 1 });
    return res[0] || null;
  }

  async set(table: string, data: Record<string, any>, where: Record<string, any>): Promise<any> {
    await this._gate();
    await this.ensureTable(table);
    const ex = await this.selectOne(table, where);
    if (ex) {
      // Kayıt varsa güncelle
      await this.update(table, data, where);
      return ex._id;
    } else {
      // Kayıt yoksa ekle
      return this.insert(table, { ...where, ...data });
    }
  }

  async bulkInsert(table: string, dataArray: Record<string, any>[]): Promise<number> {
    return this._execute('bulkInsert', table, async () => {
      if (!dataArray.length) return 0;
      await this.prepareBulk(table, dataArray);
      await this.ensureTable(table);
      const rows = await this._queueRequest(() => {
        const tableData = this._getTable(table);
        let maxId = tableData.reduce((max, row) => (row._id > max ? row._id : max), 0);
        return dataArray.map(data => {
          const row = { _id: ++maxId, ...data };
          this.db[table].push(row);
          return row;
        });
      });
      await this.finishBulk(table, rows);
      return rows.length;
    });
  }

  async increment(table: string, incs: Record<string, number>, where: Record<string, any> = {}): Promise<number> {
    return this._execute('increment', table, async () => {
      await this.ensureTable(table);
      return this._queueRequest(() => {
        let affected = 0;
        const tableData = this._getTable(table);
        const m = matcher(where);
        tableData.forEach(row => {
          if (m(row)) {
            for (const [f, v] of Object.entries(incs)) row[f] = (Number(row[f]) || 0) + v;
            affected++;
          }
        });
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

export default ToonDatabase;
