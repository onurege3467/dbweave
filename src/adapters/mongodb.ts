import { IDatabase } from '../core/IDatabase';
import { MongoClient, Db, ObjectId, ClientSession } from "mongodb";
import { MongoDBConfig } from '../core/types';
import { toMongo, sortKeys, fieldList, SelectOptions } from '../core/query';

export class MongoDBDatabase extends IDatabase {
  private client: MongoClient;
  private db: Db | null = null;
  private _ready: Promise<void>;
  /** The transaction's session inside `transaction()`, undefined outside. */
  private _session: ClientSession | undefined = undefined;

  constructor(config: MongoDBConfig) {
    super();
    const uri = config.url || (config.uri ?? `mongodb://${config.host || 'localhost'}:${config.port || 27017}`);

    const own = typeof config.ssl === 'object' ? Object.keys(config.ssl).filter(k => k === 'tlsAllowInvalidCertificates' || k === 'tlsAllowInvalidHostnames') : [];
    if (own.length && /[?&]tlsInsecure=/i.test(uri)) {
      throw new Error(`MongoDB: the URL's tlsInsecure cannot be combined with ssl.${own.join(' / ssl.')}; drop tlsInsecure from the URL or set ssl.tlsInsecure instead`);
    }
    this.client = new MongoClient(uri, {
      serverSelectionTimeoutMS: 5000, // Fail fast if no server
      connectTimeoutMS: 5000,
      // credentials of a host/port config (a URL carries its own)
      ...(!(config.url || config.uri) && config.username && { auth: { username: config.username, password: config.password } }),
      // ssl means checked TLS: URL options that turn the checks off are overridden unless the ssl object asks for
      // them. The driver refuses tlsInsecure next to the granular flags, so the override uses the URL's own form.
      ...(config.ssl && { tls: true, ...(!(typeof config.ssl === 'object' && 'tlsInsecure' in config.ssl) && (/[?&]tlsInsecure=/i.test(uri) ? { tlsInsecure: false } : { tlsAllowInvalidCertificates: false, tlsAllowInvalidHostnames: false })), ...(typeof config.ssl === 'object' && config.ssl) }),
    });

    // Every operation awaits this; a failed connect rejects them all instead of queueing forever.
    const dbName = config.database || 'test';
    this._ready = this.client.connect().then(() => { this.db = this.client.db(dbName); });
    this._ready.catch(() => {});
  }

  private async _execute<T>(fn: () => Promise<T>): Promise<T> {
    await this._ready;
    return fn();
  }

  // --- Implementations ---

  async insert(collection: string, data: any): Promise<string> {
    await this.runHooks('beforeInsert', collection, data);
    return this._execute(async () => {
      const res = await this.db!.collection(collection).insertOne(data, { session: this._session });
      const newId = res.insertedId.toString();
      const finalData = { _id: newId, ...data };
      await this.runHooks('afterInsert', collection, finalData);
      return newId;
    });
  }

  async update(collection: string, data: any, where: any): Promise<number> {
    await this.runHooks('beforeUpdate', collection, { data, where });
    const formattedWhere = this._formatQuery(where);
    const affected = await this._execute(async () => {
      const res = await this.db!.collection(collection).updateMany(formattedWhere, { $set: data }, { session: this._session });
      return res.matchedCount; // rows the where matched, as the other adapters count, not only those whose values changed
    });
    await this.runHooks('afterUpdate', collection, { affected });
    return affected;
  }

  async delete(collection: string, where: any): Promise<number> {
    await this.runHooks('beforeDelete', collection, where);
    const formattedWhere = this._formatQuery(where);
    const affected = await this._execute(async () => {
      const res = await this.db!.collection(collection).deleteMany(formattedWhere, { session: this._session });
      return res.deletedCount;
    });
    await this.runHooks('afterDelete', collection, { affected });
    return affected;
  }

  async select<T = any>(collection: string, where: any = {}, options?: SelectOptions): Promise<T[]> {
    const formattedWhere = this._formatQuery(where);
    const findOptions = this._findOptions(options);
    if (findOptions.limit === 0) return []; // MongoDB reads limit 0 as "no limit"
    return this._execute(async () => {
      const docs = await this.db!.collection(collection).find(formattedWhere, { ...findOptions, session: this._session }).toArray();
      return docs.map(doc => this._serialize(doc)) as T[];
    });
  }


  async selectOne<T = any>(collection: string, where: any = {}, options?: SelectOptions): Promise<T | null> {
    const [doc] = await this.select<T>(collection, where, { ...options, limit: 1 });
    return doc ?? null;
  }

  async count(collection: string, where: any = {}): Promise<number> {
    const formattedWhere = this._formatQuery(where);
    return this._execute(() => this.db!.collection(collection).countDocuments(formattedWhere, { session: this._session }));
  }

  private _findOptions(options?: SelectOptions): Record<string, any> {
    if (!options) return {};
    const out: Record<string, any> = {};
    const keys = sortKeys(options);
    if (keys.length) out.sort = Object.fromEntries(keys.map(([f, d]) => [f, d === 'asc' ? 1 : -1]));
    for (const k of ['limit', 'offset'] as const) {
      const v = options[k];
      if (v !== undefined && (!Number.isInteger(v) || v < 0)) throw new Error(`${k} must be a non-negative integer`);
    }
    if (options.limit !== undefined) out.limit = options.limit;
    if (options.offset) out.skip = options.offset;
    const fields = fieldList(options);
    if (fields) {
      out.projection = Object.fromEntries(fields.map(f => [f, 1]));
      if (!fields.includes('_id')) out.projection._id = 0;
    }
    return out;
  }


  async set(collection: string, data: any, where: any): Promise<any> {
    const ex = await this.selectOne(collection, where);
    return ex ? this.update(collection, data, where) : this.insert(collection, { ...where, ...data });
  }

  async bulkInsert(collection: string, dataArray: any[]): Promise<number> {
    if (!dataArray.length) return 0;
    await this.prepareBulk(collection, dataArray);
    const count = await this._execute(async () => {
      const res = await this.db!.collection(collection).insertMany(dataArray, { session: this._session });
      return res.insertedCount;
    });
    await this.finishBulk(collection, dataArray);
    return count;
  }

  async increment(collection: string, incs: Record<string, number>, where: any = {}): Promise<number> {
    const formattedWhere = this._formatQuery(where);
    return this._execute(async () => {
      const res = await this.db!.collection(collection).updateMany(formattedWhere, { $inc: incs }, { session: this._session });
      return res.modifiedCount;
    });
  }

  async decrement(collection: string, decs: Record<string, number>, where: any = {}): Promise<number> {
    const incs: any = {};
    for (const k in decs) incs[k] = -decs[k];
    return this.increment(collection, incs, where);
  }

  /** A session transaction. MongoDB needs a replica set (or sharded cluster) for this. */
  async transaction<R>(fn: (tx: IDatabase) => Promise<R>): Promise<R> {
    await this._ready;
    const session = this.client.startSession();
    const tx = this.txView({ _session: session });
    let res: R;
    try {
      session.startTransaction();
      res = await this.runTx(tx, fn, () => session.commitTransaction(), () => session.abortTransaction().catch(() => {}));
    } finally {
      await session.endSession();
    }
    await this.afterCommit(tx);
    return res;
  }

  async close(): Promise<void> {
    if (this.client) await this.client.close();
  }

  // Helper: _id handling and query formatting
  private _formatQuery(where: any): any {
    return toMongo(where, v => (typeof v === 'string' && ObjectId.isValid(v) ? new ObjectId(v) : v));
  }

  private _serialize(doc: any): any {
    if (!doc) return doc;
    if (doc._id === undefined) return doc; // projected without _id
    const { _id, ...rest } = doc;
    return { _id: _id.toString(), ...rest };
  }
}

export default MongoDBDatabase;
