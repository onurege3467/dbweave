import dotenv from 'dotenv';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createDatabase, ZPackDatabase } from '../src';
dotenv.config({ path: process.env.DOTENV_PATH || '.env' });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dbweave-reg-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('JSON adapter', () => {
  it('saves with pretty: true', async () => {
    const file = path.join(tmp, 'pretty.json');
    const db = createDatabase({ adapter: 'json', config: { path: file, pretty: true } });
    await db.insert('t', { a: 1 });
    await db.close();
    const text = fs.readFileSync(file, 'utf8');
    expect(text).toContain('\n  ');
    expect(JSON.parse(text).t[0].a).toBe(1);
  });

  it('never reuses an explicitly supplied _id', async () => {
    const db = createDatabase({ adapter: 'json', config: { path: path.join(tmp, 'ids.json') } });
    await db.insert('t', { _id: 2, v: 'explicit' });
    const next = await db.insert('t', { v: 'auto' });
    expect(next).toBe(3);
    await db.bulkInsert('t', [{ _id: 10 }, {}]);
    const ids = (await db.select('t')).map((r: any) => r._id);
    expect(ids).toEqual([2, 3, 10, 11]);
    await db.close();
  });
});

describe('SQLite adapter', () => {
  it('does not treat a dropped column as a string literal', async () => {
    const db: any = createDatabase({ adapter: 'sqlite', config: { path: path.join(tmp, 'drop.sqlite') } });
    await db.bulkInsert('items', [{ tag: 'tag', keep: 1 }, { tag: 'other', keep: 2 }]);
    await db.select('items', { tag: 'tag' }); // warm the schema cache
    await db.query('ALTER TABLE items DROP COLUMN tag');
    // Before: WHERE "tag" = 'tag' compared two strings and deleted every row
    expect(await db.delete('items', { tag: 'tag' })).toBe(0);
    expect(await db.select('items')).toHaveLength(2);
    await db.close();
  });

  it('rolls back the whole batch when a row fails', async () => {
    const db: any = createDatabase({ adapter: 'sqlite', config: { path: path.join(tmp, 'tx.sqlite') } });
    await db.insert('u', { name: 'seed' });
    await db.query('CREATE UNIQUE INDEX u_name ON u(name)');
    await expect(db.bulkInsert('u', [{ name: 'a' }, { name: 'seed' }, { name: 'b' }, { name: 'c' }])).rejects.toThrow();
    expect((await db.select('u')).map((r: any) => r.name)).toEqual(['seed']);
    await db.close();
  });

  it('recovers when a cached table is dropped outside dbweave', async () => {
    const db: any = createDatabase({ adapter: 'sqlite', config: { path: path.join(tmp, 'gone.sqlite') } });
    await db.insert('g', { a: 1 });
    await db.query('DROP TABLE g');
    expect(await db.bulkInsert('g', [{ a: 2 }])).toBe(1);
    expect(await db.select('g')).toHaveLength(1);
    await db.close();
  });
});

describe('Review round 2', () => {
  it('keeps bulk columns named like Object.prototype members', async () => {
    const db: any = createDatabase({ adapter: 'sqlite', config: { path: path.join(tmp, 'proto.sqlite') } });
    await db.bulkInsert('p', [{ name: 'A', constructor: 'text', toString: 'x' }]);
    const [row] = await db.select('p');
    expect(row.constructor).toBe('text');
    expect(row.toString).toBe('x');
    await db.close();
  });

  it('does not generate an id that equals a stored numeric-string id', async () => {
    const file = path.join(tmp, 'strid.json');
    fs.writeFileSync(file, JSON.stringify({ t: [{ _id: '1', v: 'old' }] }));
    const db = createDatabase({ adapter: 'json', config: { path: file } });
    expect(await db.insert('t', { v: 'new' })).toBe(2);
    await db.close();
  });

  it('SQLite bulkInsert with an unserializable row rejects and still closes cleanly', async () => {
    const db: any = createDatabase({ adapter: 'sqlite', config: { path: path.join(tmp, 'circ.sqlite') } });
    const circular: any = { name: 'c' }; circular.self = circular;
    await expect(db.bulkInsert('c', [{ name: 'a', self: null }, circular])).rejects.toThrow();
    expect(await db.select('c')).toHaveLength(0);
    await expect(db.close()).resolves.toBeUndefined();
  });

  it('SQLite rejects operations when the file cannot be opened', async () => {
    const db = createDatabase({ adapter: 'sqlite', config: { path: tmp } }); // a directory
    await expect(db.select('x')).rejects.toThrow();
    await expect(db.insert('x', { a: 1 })).rejects.toThrow();
  });

  it('MongoDB rejects (does not hang) after a failed connection', async () => {
    const db = createDatabase({ adapter: 'mongodb', config: { uri: 'mongodb://127.0.0.1:1', database: 'x' } });
    await expect(db.select('x')).rejects.toThrow();
    await expect(db.bulkInsert('x', [{ a: 1 }])).rejects.toThrow();
  }, 20000);
});

const live = process.env.TEST_REDIS_ENABLED === 'true' && process.env.REDIS_URI;
(live ? describe : describe.skip)('Redis id handling (live)', () => {
  let db: any;
  const t = 'reg_' + Date.now();
  beforeAll(() => { db = createDatabase({ adapter: 'redis', config: { url: process.env.REDIS_URI!, keyPrefix: 'reg:' } }); });
  afterAll(async () => { await db.delete(t, {}); await db.close(); });
  beforeEach(() => db.delete(t, {}));

  it('returns every row that shares an id value', async () => {
    await db.insert(t, { id: 'shared', name: 'A' });
    await db.insert(t, { _id: 'primary', id: 'shared', name: 'B' });
    expect((await db.select(t, { id: 'shared' })).map((r: any) => r.name).sort()).toEqual(['A', 'B']);
  });

  it('refuses to increment the storage id', async () => {
    await db.insert(t, { _id: 1, n: 0 });
    await expect(db.increment(t, { _id: 1 }, { _id: 1 })).rejects.toThrow(/storage id/);
    expect(await db.selectOne(t, { _id: 1 })).toEqual({ _id: 1, n: 0 });
  });

  it('refuses an id change that would overwrite another row', async () => {
    await db.insert(t, { _id: 'a', name: 'A' });
    await db.insert(t, { _id: 'b', name: 'B' });
    await expect(db.update(t, { _id: 'b' }, { _id: 'a' })).rejects.toThrow(/overwrite/);
    expect((await db.select(t)).map((r: any) => r.name).sort()).toEqual(['A', 'B']);
    expect(await db.update(t, { _id: 'c' }, { _id: 'a' })).toBe(1);
    expect((await db.selectOne(t, { _id: 'c' })).name).toBe('A');
  });
});

const livePg = process.env.TEST_POSTGRES_ENABLED === 'true' && process.env.PG_USER;
(livePg ? describe : describe.skip)('Postgres bulk hooks (live)', () => {
  it('passes generated ids to afterInsert', async () => {
    const db = createDatabase({ adapter: 'postgres', config: {
      host: process.env.PG_HOST, port: Number(process.env.PG_PORT), username: process.env.PG_USER,
      password: process.env.PG_PASSWORD, database: process.env.PG_DB } });
    const seen: any[] = [];
    db.on('afterInsert', (_t, row) => { seen.push(row); });
    const t = 'reg_pg_' + Date.now();
    await db.bulkInsert(t, [{ name: 'A' }, { name: 'B' }]);
    expect(seen.map(r => typeof r._id)).toEqual(['number', 'number']);
    expect(seen.map(r => r.name)).toEqual(['A', 'B']);
    await db.delete(t, {});
    await db.close();
  });
});

describe('Review round 3', () => {
  it('JSON bulk afterInsert receives stored rows with generated ids', async () => {
    const db = createDatabase({ adapter: 'json', config: { path: path.join(tmp, 'bulkhook.json') } });
    const seen: any[] = [];
    db.on('afterInsert', (_t, row) => { seen.push(row); });
    await db.bulkInsert('t', [{ a: 1 }, { a: 2 }]);
    expect(seen.map(r => r._id)).toEqual([1, 2]);
    await db.close();
  });

  it('JSON refuses to generate an id beyond MAX_SAFE_INTEGER', async () => {
    const db = createDatabase({ adapter: 'json', config: { path: path.join(tmp, 'big.json') } });
    await db.insert('t', { _id: Number.MAX_SAFE_INTEGER });
    await expect(db.insert('t', { v: 1 })).rejects.toThrow(/MAX_SAFE_INTEGER/);
    await db.close();
  });

  it('SQL bulk ignores inherited properties for rows missing a column', async () => {
    const db: any = createDatabase({ adapter: 'sqlite', config: { path: path.join(tmp, 'inherit.sqlite') } });
    await db.bulkInsert('p', [{ constructor: 'x', name: 'A' }, { name: 'B' }]);
    const b = await db.selectOne('p', { name: 'B' });
    expect(b.constructor).toBeNull();
    await db.close();
  });

  it('SQLite stays usable when WAL cannot be enabled', async () => {
    const db = createDatabase({ adapter: 'sqlite', config: { path: ':memory:' } }); // in-memory DBs refuse WAL
    await db.insert('t', { a: 1 });
    expect(await db.select('t')).toHaveLength(1);
    await db.close();
  });
});

(live ? describe : describe.skip)('Redis round 3 (live)', () => {
  let db: any;
  const t = 'reg3_' + Date.now();
  beforeAll(() => { db = createDatabase({ adapter: 'redis', config: { url: process.env.REDIS_URI!, keyPrefix: 'reg3:' } }); });
  afterAll(async () => { await db.delete(t, {}); await db.close(); });

  it('sequential id moves into a freed id keep both rows', async () => {
    await db.insert(t, { _id: 'a', name: 'A' });
    await db.insert(t, { _id: 'b', name: 'B' });
    await db.update(t, { _id: 'c' }, { _id: 'b' });
    await db.update(t, { _id: 'b' }, { _id: 'a' });
    expect((await db.select(t)).map((r: any) => `${r._id}:${r.name}`).sort()).toEqual(['b:A', 'c:B']);
  });

  it('rejects incrementing _id on rows keyed by id', async () => {
    await db.insert(t, { id: 'k', n: 0 });
    await expect(db.increment(t, { _id: 1 }, { id: 'k' })).rejects.toThrow(/storage id/);
  });
});

(livePg ? describe : describe.skip)('Postgres mixed bulk shapes (live)', () => {
  it('lets the database generate _id for rows that omit it', async () => {
    const db = createDatabase({ adapter: 'postgres', config: {
      host: process.env.PG_HOST, port: Number(process.env.PG_PORT), username: process.env.PG_USER,
      password: process.env.PG_PASSWORD, database: process.env.PG_DB } });
    const t = 'reg3_pg_' + Date.now();
    await db.bulkInsert(t, [{ _id: 1000, name: 'explicit' }, { name: 'auto' }, {}, {}]);
    const rows = await db.select(t);
    expect(rows).toHaveLength(4);
    expect(rows.find((r: any) => r.name === 'explicit')._id).toBe(1000);
    await db.delete(t, {});
    await db.close();
  });
});

describe('Review round 4', () => {
  it('JSON bulkInsert is atomic when a row cannot be stored', async () => {
    const db = createDatabase({ adapter: 'json', config: { path: path.join(tmp, 'atomic.json') } });
    await db.insert('t', { a: 0 });
    await expect(db.bulkInsert('t', [{ a: 1 }, { a: 2, f: () => 1 }])).rejects.toThrow();
    expect(await db.select('t')).toHaveLength(1);
    expect(await db.insert('t', { a: 3 })).toBe(2); // counter untouched
    await db.close();
  });

  it('JSON bulkInsert id overflow leaves table and counter unchanged', async () => {
    const db = createDatabase({ adapter: 'json', config: { path: path.join(tmp, 'overflow.json') } });
    await db.insert('t', { _id: Number.MAX_SAFE_INTEGER - 1 });
    await expect(db.bulkInsert('t', [{ a: 1 }, { a: 2 }])).rejects.toThrow(/MAX_SAFE_INTEGER/);
    expect(await db.select('t')).toHaveLength(1);
    await db.close();
  });

  it('JSON bulk afterInsert payloads are snapshots', async () => {
    const db = createDatabase({ adapter: 'json', config: { path: path.join(tmp, 'snap.json') } });
    const seen: any[] = [];
    db.on('afterInsert', async (_t, row) => { await db.update('t', { a: 99 }, { _id: row._id }); seen.push(row.a); });
    await db.bulkInsert('t', [{ a: 1 }]);
    expect(seen).toEqual([1]);
    await db.close();
  });

  it('bulk columns come from own keys only', async () => {
    const db: any = createDatabase({ adapter: 'sqlite', config: { path: path.join(tmp, 'ownkeys.sqlite') } });
    const row = Object.create({ inherited: 'x' }); row.name = 'A';
    await db.bulkInsert('o', [row]);
    const info = await db.query('PRAGMA table_info(o)');
    expect(info.map((c: any) => c.name)).not.toContain('inherited');
    await db.close();
  });
});

(livePg ? describe : describe.skip)('Postgres round 4 (live)', () => {
  it('keeps input order, returned _id wins, explicit undefined is NULL', async () => {
    const db = createDatabase({ adapter: 'postgres', config: {
      host: process.env.PG_HOST, port: Number(process.env.PG_PORT), username: process.env.PG_USER,
      password: process.env.PG_PASSWORD, database: process.env.PG_DB } });
    const seen: any[] = [];
    db.on('afterInsert', (_t, row) => { seen.push(row); });
    const t = 'reg4_pg_' + Date.now();
    await db.bulkInsert(t, [{ name: 'a', note: 'x' }, { name: 'b' }, { _id: undefined, name: 'c', note: undefined }]);
    expect(seen.map(r => r.name)).toEqual(['a', 'b', 'c']);
    expect(seen.every(r => typeof r._id === 'number')).toBe(true);
    const ids = seen.map(r => r._id);
    expect([...ids].sort((x, y) => x - y)).toEqual(ids); // ids follow input order
    expect((await db.selectOne(t, { name: 'c' })).note).toBeNull();
    await db.delete(t, {});
    await db.close();
  });
});

describe('Review round 5', () => {
  it('JSON bulkInsert keeps an own __proto__ field', async () => {
    const db = createDatabase({ adapter: 'json', config: { path: path.join(tmp, 'proto.json') } });
    await db.bulkInsert('t', [JSON.parse('{"name":"A","__proto__":{"tag":"x"}}')]);
    const [row] = await db.select('t');
    expect(Object.prototype.hasOwnProperty.call(row, '__proto__')).toBe(true);
    await db.close();
  });

  it('JSON bulkInsert handles very large batches', async () => {
    const db = createDatabase({ adapter: 'json', config: { path: path.join(tmp, 'large.json') } });
    expect(await db.bulkInsert('t', Array.from({ length: 200000 }, (_, i) => ({ i })))).toBe(200000);
    await db.close();
  }, 30000);

  it('cache is cleared after a delete that removed nothing', async () => {
    const file = path.join(tmp, 'cache.json');
    const a = createDatabase({ adapter: 'json', config: { path: file, cache: { type: 'memory' } } });
    await a.insert('t', { k: 1 });
    expect(await a.select('t', { k: 1 })).toHaveLength(1); // cached
    await (a as any).db.delete('t', { k: 1 });              // removed behind the cache's back
    expect(await a.delete('t', { k: 1 })).toBe(0);
    expect(await a.select('t', { k: 1 })).toHaveLength(0);
    await a.close();
  });
});

(livePg ? describe : describe.skip)('Postgres round 5 (live)', () => {
  it('rejects and rolls back when a trigger skips rows', async () => {
    const db: any = createDatabase({ adapter: 'postgres', config: {
      host: process.env.PG_HOST, port: Number(process.env.PG_PORT), username: process.env.PG_USER,
      password: process.env.PG_PASSWORD, database: process.env.PG_DB } });
    const t = 'reg5_pg_' + Date.now();
    await db.insert(t, { name: 'seed' });
    await db.query(`CREATE FUNCTION ${t}_skip() RETURNS trigger AS $$ BEGIN IF NEW.name = 'skip' THEN RETURN NULL; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER ${t}_trg BEFORE INSERT ON "${t}" FOR EACH ROW EXECUTE FUNCTION ${t}_skip()`);
    await expect(db.bulkInsert(t, [{ name: 'skip' }, { name: 'keep' }])).rejects.toThrow(/2 rows sent, 1 inserted/);
    expect((await db.select(t)).map((r: any) => r.name)).toEqual(['seed']);
    await db.query(`DROP TABLE "${t}"`);
    await db.query(`DROP FUNCTION ${t}_skip()`);
    await db.close();
  });
});

describe('Review round 6: transactions', () => {
  it('ZPack: a crash inside a transaction is rolled back on the next open', async () => {
    const file = path.join(tmp, 'crash.zpack');
    const a = new ZPackDatabase(file, { autoFlush: true });
    await a.open();
    await a.insert({ t: 'u', _id: '1', v: 'committed' });
    await a.begin();
    await a.insert({ t: 'u', _id: '2', v: 'uncommitted' }); // autoFlush also writes a footer listing it
    expect(fs.existsSync(file + '.tx')).toBe(true);
    await (a as any).fd.close(); // "crash": no commit, no rollback, no close
    const b = new ZPackDatabase(file, { autoFlush: true });
    await b.open();
    const docs = await Promise.all(b.keys().map(k => b.get(k)));
    expect(docs.map(d => d!.v)).toEqual(['committed']);
    expect(fs.existsSync(file + '.tx')).toBe(false);
    await b.close();
  });

  it('JSON: a write that passed the gate just before a transaction is not rolled back with it', async () => {
    for (let ticks = 0; ticks < 6; ticks++) {
      const db = createDatabase({ adapter: 'json', config: { path: path.join(tmp, `race${ticks}.json`) } });
      await db.insert('t', { v: 'seed' });
      const early = db.insert('t', { v: 'early' });
      for (let i = 0; i < ticks; i++) await Promise.resolve();
      const tx = db.transaction(async t => { await t.insert('t', { v: 'tx' }); throw new Error('rollback'); }).catch(() => {});
      await Promise.all([early, tx]);
      expect((await db.select('t', {}, { orderBy: '_id' })).map((r: any) => r.v)).toEqual(['seed', 'early']);
      await db.close();
    }
  });

  it('JSON: an exit during a transaction writes only the committed data', async () => {
    const file = path.join(tmp, 'exit.json');
    const db = createDatabase({ adapter: 'json', config: { path: file } });
    await db.insert('t', { v: 'committed' });
    await db.transaction(async tx => {
      await tx.insert('t', { v: 'uncommitted' });
      (db as any).flushSync(); // what process.on('exit') runs
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).t.map((r: any) => r.v)).toEqual(['committed']);
    });
    await db.close();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).t.map((r: any) => r.v)).toEqual(['committed', 'uncommitted']);
  });

  it('CacheWrapper: clears written tables even when an after* hook fails, nested writes included', async () => {
    const db = createDatabase({ adapter: 'json', config: { path: path.join(tmp, 'cache.json'), cache: { type: 'memory' } } as any });
    await db.insert('t', { v: 1 });
    expect(await db.count('t')).toBe(1);
    await db.select('t'); // warm the cache
    db.on('afterInsert', (_t, d) => { if (d.v === 'boom') throw new Error('hook failed'); });
    await expect(db.transaction(async tx => { await tx.insert('t', { v: 'boom' }); })).rejects.toThrow('hook failed');
    expect((await db.select('t')).length).toBe(2); // committed, and the cache shows it
    await db.select('t');
    await db.transaction(async tx => { await tx.transaction(async inner => { await inner.insert('t', { v: 3 }); }); });
    expect((await db.select('t')).length).toBe(3);
    await db.close();
  });
});

describe('Review round 7', () => {
  it('ZPack: a committed insert survives a reopen without close()', async () => {
    const file = path.join(tmp, 'commit-footer.zpack');
    const a = new ZPackDatabase(file, { autoFlush: false });
    await a.open(); await a.insert({ t: 'u', _id: '1', v: 'first' }); await a.close();
    const b = new ZPackDatabase(file, { autoFlush: false });
    await b.open();
    await b.begin();
    const id = await b.insert({ t: 'u', _id: '2', v: 'second' });
    await b.commit(); // no close(): as if the process died here
    const c = new ZPackDatabase(file);
    await c.open();
    expect(await c.get(id)).toMatchObject({ v: 'second' });
    expect(c.keys()).toHaveLength(2);
    await c.close();
    await b.close(); // the "crashed" handle, closed only after the check
  });

  it('ZPack: the text "null" does not find null values through an index', async () => {
    const db = createDatabase({ adapter: 'zpack', config: { path: path.join(tmp, 'nullix.zpack'), indexFields: { u: ['tag'] } } } as any);
    await db.insert('u', { tag: null, k: 'a' });
    await db.insert('u', { tag: 'null', k: 'b' });
    expect((await db.select('u', { tag: 'null' })).map((r: any) => r.k)).toEqual(['b']);
    await db.close();
  });

  it('CacheWrapper: a write clears selectOne results too', async () => {
    const db = createDatabase({ adapter: 'json', config: { path: path.join(tmp, 'c7.json'), cache: { type: 'memory' } } } as any);
    await db.insert('t', { k: 1, v: 'old' });
    expect((await db.selectOne('t', { k: 1 })).v).toBe('old');
    await db.update('t', { v: 'new' }, { k: 1 });
    expect((await db.selectOne('t', { k: 1 })).v).toBe('new');
    await db.close();
  });

  it('SQLite: bulkInsert beforeInsert hooks may use the database', async () => {
    const db = createDatabase({ adapter: 'sqlite', config: { path: path.join(tmp, 'hook.sqlite') } } as any);
    await db.insert('t', { name: 'seed' });
    db.on('beforeInsert', async (table: string, row: any) => { if (table === 't') row.seen = await db.count('t'); });
    await db.bulkInsert('t', [{ name: 'a' }, { name: 'b' }]);
    expect((await db.select('t', { name: 'a' }))[0].seen).toBe(1);
    await db.close();
  }, 10000);
});

describe('Review round 8', () => {
  it('JSON: close() waits for a save already in flight', async () => {
    const file = path.join(tmp, 'inflight.json');
    const db = createDatabase({ adapter: 'json', config: { path: file, saveInterval: 1 } } as any);
    await db.insert('t', { v: 1 });
    await new Promise(r => setTimeout(r, 5)); // the debounced save has started
    await db.close();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).t).toHaveLength(1);
  });

  it('JSON: an unserializable row is reported, not thrown from the save timer', async () => {
    const db = createDatabase({ adapter: 'json', config: { path: path.join(tmp, 'bigint.json'), saveInterval: 1 } } as any);
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    await db.insert('t', { n: 1n });
    await expect(db.close()).rejects.toThrow(/could not save/); // reported to the caller, not only logged
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it('SQLite: a raw query waits for another caller\'s transaction', async () => {
    const db: any = createDatabase({ adapter: 'sqlite', config: { path: path.join(tmp, 'rawgate.sqlite') } } as any);
    await db.insert('t', { name: 'seed' });
    let release!: () => void;
    const held = new Promise<void>(r => (release = r));
    const tx = db.transaction(async (t: any) => { await t.insert('t', { name: 'tx' }); await held; throw new Error('undo'); });
    await new Promise(r => setTimeout(r, 20));
    const raw = db.query("INSERT INTO `t` (name) VALUES ('raw')");
    release();
    await expect(tx).rejects.toThrow('undo');
    await raw;
    expect((await db.select('t', {}, { orderBy: 'name' })).map((r: any) => r.name)).toEqual(['raw', 'seed']);
    await db.close();
  });

  it('CacheWrapper: after* hooks of a transaction see fresh data', async () => {
    const db: any = createDatabase({ adapter: 'json', config: { path: path.join(tmp, 'c8.json'), cache: { type: 'memory' } } } as any);
    await db.insert('u', { n: 'a' });
    expect(await db.select('u')).toHaveLength(1); // cached
    let seen = -1;
    db.on('afterInsert', async (t: string) => { if (t === 'u') seen = (await db.select('u')).length; });
    await db.transaction(async (tx: any) => { await tx.insert('u', { n: 'b' }); });
    expect(seen).toBe(2);
    await db.close();
  });
});

describe('Review round 9', () => {
  it('ZPack: an indexed Date finds its row', async () => {
    const db = createDatabase({ adapter: 'zpack', config: { path: path.join(tmp, 'dateix.zpack'), indexFields: { e: ['at'] } } } as any);
    const at = new Date('2026-01-01T00:00:00Z');
    await db.insert('e', { at, k: 'a' });
    expect((await db.select('e', { at })).map((r: any) => r.k)).toEqual(['a']);
    expect(await db.delete('e', { at })).toBe(1);
    await db.close();
  });
});

(livePg ? describe : describe.skip)('Postgres column types (live)', () => {
  const open = () => createDatabase({ adapter: 'postgres', config: {
    host: process.env.PG_HOST, port: Number(process.env.PG_PORT), username: process.env.PG_USER,
    password: process.env.PG_PASSWORD, database: process.env.PG_DB } });
  it('a projection does not fix a column type; the first written value does', async () => {
    const db = open(), t = 'reg_pgty_' + Date.now();
    await db.select(t, {}, { fields: ['score'] });
    await db.insert(t, { score: 10 });
    await db.increment(t, { score: 5 }, {});
    expect(Number((await db.selectOne(t, {})).score)).toBe(15); // TEXT column, still incrementable
    await db.close();
  });
  it('increment works on a column created as TEXT, also inside a transaction', async () => {
    const db = open(), t = 'reg_pgtx_' + Date.now();
    await db.insert(t, { n: null });
    await db.transaction(async tx => { await tx.update(t, { n: 2 }, { n: { $ne: 'blocked' } }); await tx.increment(t, { n: 3 }, {}); });
    expect(Number((await db.selectOne(t, {})).n)).toBe(5);
    await db.close();
  });
  it('a filter operand does not retype a null-only column', async () => {
    const db = open(), t = 'reg_pgfl_' + Date.now();
    await db.insert(t, { code: null });
    await db.count(t, { code: { $gte: 0 } });
    await db.insert(t, { code: 'ABC' });
    expect(await db.count(t, { code: 'ABC' })).toBe(1);
    await db.close();
  });
});
