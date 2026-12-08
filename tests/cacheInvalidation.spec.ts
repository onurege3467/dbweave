// Row-level cache invalidation: a write drops only the cached queries whose where can match a row
// it writes (before or after); every other cached query keeps serving from the cache.
import dotenv from 'dotenv';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createDatabase, IDatabase } from '../src';
dotenv.config({ path: process.env.DOTENV_PATH || '.env' });

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dbweave-ci-')), 'db.json');
const redisCache = process.env.TEST_REDIS_ENABLED === 'true'
  ? { type: 'redis', url: process.env.REDIS_URI, keyPrefix: `ci${Date.now()}:` } : null;
const kinds: [string, any][] = [['memory', { type: 'memory' }], ...(redisCache ? [['redis', redisCache] as [string, any]] : [])];

/** Wraps the inner adapter's reads with a counter: a cache hit does not reach it. */
function open(cache: any): { db: IDatabase; reads: () => number } {
  const db: any = createDatabase({ adapter: 'json', config: { path: tmp(), cache } } as any);
  let n = 0;
  for (const m of ['select', 'selectOne']) {
    const orig = db.db[m].bind(db.db);
    // not the write's own reads: the affected rows (limit 501) and an insert's read-back by _id
    db.db[m] = (...a: any[]) => { if (!(a[2]?.limit === 501 || (a[1] && Object.keys(a[1]).join() === '_id'))) n++; return orig(...a); };
  }
  return { db, reads: () => n };
}
const ready = () => new Promise(r => setTimeout(r, 300)); // the Redis client connects in the background

describe.each(kinds)('row-level invalidation (%s)', (_kind, cache) => {
  let db: IDatabase, reads: () => number;
  beforeEach(async () => {
    ({ db, reads } = open(cache));
    await ready();
    await db.bulkInsert('users', [{ userID: 1, name: 'a' }, { userID: 2, name: 'b' }, { userID: 3, name: 'c' }]);
  });
  afterEach(() => db.close());

  const warm = async () => {
    for (const id of [1, 2, 3]) await db.selectOne('users', { userID: id });
    const before = reads();
    for (const id of [1, 2, 3]) await db.selectOne('users', { userID: id });
    expect(reads()).toBe(before); // all three served from the cache
  };

  test('update drops only the changed row\'s queries', async () => {
    await warm();
    const n = reads();
    await db.update('users', { name: 'A' }, { userID: 1 });
    expect((await db.selectOne('users', { userID: 1 }))?.name).toBe('A');
    expect(reads()).toBe(n + 1); // re-read
    await db.selectOne('users', { userID: 2 });
    await db.selectOne('users', { userID: 3 });
    expect(reads()).toBe(n + 1); // still cached
  });

  test('a query the row moves into is dropped too', async () => {
    expect(await db.select('users', { name: 'z' })).toEqual([]);
    await db.update('users', { name: 'z' }, { userID: 2 });
    expect(await db.select('users', { name: 'z' })).toHaveLength(1);
  });

  test('delete and increment drop the matching queries only', async () => {
    await warm();
    const n = reads();
    await db.delete('users', { userID: 2 });
    expect(await db.selectOne('users', { userID: 2 })).toBeNull();
    await db.increment('users', { score: 5 }, { userID: 3 });
    expect((await db.selectOne('users', { userID: 3 }))?.score).toBe(5);
    await db.selectOne('users', { userID: 1 });
    expect(reads()).toBe(n + 2);
  });

  test('insert drops queries the new row matches, and list queries', async () => {
    await warm();
    expect(await db.select('users', { name: 'd' })).toEqual([]);
    expect(await db.select('users')).toHaveLength(3);
    const n = reads();
    await db.insert('users', { userID: 4, name: 'd' });
    expect(await db.select('users', { name: 'd' })).toHaveLength(1);
    expect(await db.select('users')).toHaveLength(4);
    await db.selectOne('users', { userID: 1 });
    expect(reads()).toBe(n + 2);
  });

  test('text and number forms of a value, and case differences, are dropped together', async () => {
    await db.selectOne('users', { userID: '1' });
    await db.select('users', { name: 'A' });
    await db.update('users', { name: 'x' }, { userID: 1 });
    expect((await db.selectOne('users', { userID: '1' }))?.name).toBe('x');
    expect(await db.select('users', { name: 'A' })).toEqual([]);
  });

  test('operators and $or are checked', async () => {
    expect(await db.select('users', { userID: { $in: [1, 2] } })).toHaveLength(2);
    expect(await db.select('users', { $or: [{ userID: 3 }, { name: 'q' }] })).toHaveLength(1);
    await db.update('users', { name: 'q' }, { userID: 1 });
    expect(await db.select('users', { $or: [{ userID: 3 }, { name: 'q' }] })).toHaveLength(2);
    await db.delete('users', { userID: 2 });
    expect(await db.select('users', { userID: { $in: [1, 2] } })).toHaveLength(1);
  });

  test('a write that matches nothing still drops queries for its where (changed behind the cache)', async () => {
    await db.selectOne('users', { userID: 1 });
    await (db as any).db.delete('users', { userID: 1 }); // another client
    expect(await db.delete('users', { userID: 1 })).toBe(0);
    expect(await db.selectOne('users', { userID: 1 })).toBeNull();
  });

  // --- review regressions: each case errs towards dropping ---

  test('accent, case and trailing-space variants of a text value are dropped together', async () => {
    expect(await db.select('users', { name: 'cafe' })).toEqual([]);
    const n = reads();
    await db.insert('users', { userID: 9, name: 'Café ' });
    await db.select('users', { name: 'cafe' });
    expect(reads()).toBe(n + 1); // re-read, not served from the cache
  });

  test.each([['æ', 'ae'], ['ss', 'ß']])('drops a cached %s predicate when writing %s', async (query, name) => {
    await db.select('users', { name: query });
    const n = reads();
    await db.insert('users', { userID: 9, name });
    await db.select('users', { name: query });
    expect(reads()).toBe(n + 1);
  });

  test('overlapping writes cannot leave a stale empty result based on their before images', async () => {
    const where = { name: 'z', score: 5 };
    expect(await db.select('users', where)).toEqual([]);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const beforeUpdate = new Promise<void>(r => { entered = r; });
    db.on('beforeUpdate', async () => { entered(); await gate; });
    const update = db.update('users', { name: 'z' }, { userID: 1 });
    try {
      await beforeUpdate;
      await db.increment('users', { score: 5 }, { userID: 1 });
    } finally {
      release();
      await update;
    }
    expect(await db.select('users', where)).toHaveLength(1);
  });

  test('Date and dotted-path wheres are dropped on every write', async () => {
    await db.select('users', { at: new Date('2026-01-01T00:00:00Z') });
    await db.select('users', { 'profile.role': 'admin' });
    const n = reads();
    await db.update('users', { name: 'x' }, { userID: 3 });
    await db.select('users', { at: new Date('2026-01-01T00:00:00Z') });
    await db.select('users', { 'profile.role': 'admin' });
    expect(reads()).toBe(n + 2);
  });

  test('a row a query returned is dropped with it even when its where no longer reads the same (text "null")', async () => {
    await db.insert('users', { userID: 7, name: 'null' });
    expect(await db.select('users', { name: 'null' })).toHaveLength(1);
    const n = reads();
    await db.increment('users', { score: 1 }, { userID: 7 });
    expect((await db.select('users', { name: 'null' }))[0].score).toBe(1);
    expect(reads()).toBe(n + 1);
  });

  test('the row limit counts affected rows, not row versions', async () => {
    await db.bulkInsert('many', Array.from({ length: 300 }, (_, i) => ({ i, g: i < 250 ? 1 : 2 })));
    expect(await db.select('many', { tag: 'zz' })).toEqual([]);
    const n = reads();
    await db.update('many', { x: 1 }, { g: 1 }); // 250 rows: 501 row versions with the where itself
    await db.select('many', { tag: 'zz' });
    expect(reads()).toBe(n); // the unrelated entry survived
  });

  test('a fill whose read overlaps a write is not stored', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    db.on('beforeUpdate', async () => { await gate; });
    const w = db.update('users', { name: 'z' }, { userID: 1 });
    await new Promise(r => setTimeout(r, 50));
    expect(await db.select('users', { name: 'z' })).toEqual([]); // read during the write
    release(); await w;
    expect(await db.select('users', { name: 'z' })).toHaveLength(1);
  });

  test('a before hook that rewrites the where clears the table (the rows read first are not the ones written)', async () => {
    expect(await db.select('users', { name: 'b' })).toHaveLength(1); // userID 2
    db.on('beforeUpdate', async (_t: string, p: any) => { if (p.where.userID === 1) p.where.userID = 2; });
    await db.update('users', { name: 'moved' }, { userID: 1 }); // the hook makes it write userID 2
    expect(await db.select('users', { name: 'b' })).toEqual([]);
  });

  test('an unmatched write with operators clears the table (rows changed behind the cache)', async () => {
    await db.selectOne('users', { userID: 1 });
    await (db as any).db.delete('users', { userID: 1 });
    await db.delete('users', { userID: { $in: [1] } });
    expect(await db.selectOne('users', { userID: 1 })).toBeNull();
  });

  test('inserted rows are matched as stored (a before hook adds a field), also through set', async () => {
    db.on('beforeInsert', async (_t: string, row: any) => { row.status = 'active'; });
    expect(await db.select('users', { status: 'active' })).toEqual([]);
    await db.insert('users', { userID: 10 });
    expect(await db.select('users', { status: 'active' })).toHaveLength(1);
    await db.set('users', { name: 'n' }, { userID: 11 });
    expect(await db.select('users', { status: 'active' })).toHaveLength(2);
  });

  test('transactions still clear the whole table', async () => {
    await warm();
    await db.transaction(async tx => { await tx.update('users', { name: 'T' }, { userID: 1 }); });
    const n = reads();
    expect((await db.selectOne('users', { userID: 1 }))?.name).toBe('T');
    await db.selectOne('users', { userID: 2 });
    expect(reads()).toBe(n + 2);
  });
});

test('SQLite insert invalidates queries for both its input text and stored defaults', async () => {
  const db: any = createDatabase({ adapter: 'sqlite', config: { path: tmp(), cache: { type: 'memory' } } } as any);
  try {
    await db.db.query("CREATE TABLE users (_id INTEGER PRIMARY KEY, value TEXT, status TEXT DEFAULT 'active')");
    const text = '{ "key": 1 }';
    expect(await db.select('users', { value: text })).toEqual([]);
    expect(await db.select('users', { status: 'active' })).toEqual([]);
    expect(await db.select('users', { value: text, status: 'active' })).toEqual([]);
    await db.insert('users', { value: text });
    expect(await db.select('users', { value: text })).toHaveLength(1);
    expect(await db.select('users', { status: 'active' })).toHaveLength(1);
    expect(await db.select('users', { value: text, status: 'active' })).toHaveLength(1);
  } finally {
    await db.close();
  }
});

test('array fields, number/text mixes and decoded defaults count as possible matches', async () => {
  const { db, reads } = open({ type: 'memory' });
  for (const [where, row] of [[{ tags: 'a' }, { tags: ['a', 'b'] }], [{ code: 1 }, { code: '1a' }], [{ state: '1.0' }, { state: 1 }]] as const) {
    expect(await db.select('t', where as any)).toEqual([]);
    await db.insert('t', row as any);
    const n = reads();
    await db.select('t', where as any);
    expect(reads()).toBe(n + 1); // dropped, read again
  }
  await db.close();
});

test('decoded text: a 0 predicate and $like on a decoded number count as possible matches', async () => {
  const { db, reads } = open({ type: 'memory' });
  try {
    // stored '"12a"' (MySQL compares it as 0) and '1.0' read back as 12a and 1
    for (const [where, row] of [[{ code: 0 }, { code: '12a' }], [{ code: { $like: '%.0' } }, { code: 1 }]] as const) {
      expect(await db.select('d', where as any)).toEqual([]);
      await db.insert('d', row as any);
      const n = reads();
      await db.select('d', where as any);
      expect(reads()).toBe(n + 1);
    }
    // still selective: 'u1' is not 101
    await db.select('d', { userID: 101 }); // [] is cached; a null selectOne is not
    await db.insert('d', { userID: 'u1' });
    const n = reads();
    await db.select('d', { userID: 101 });
    expect(reads()).toBe(n);
  } finally { await db.close(); }
});

test('a number where survives writes of unrelated text values (number/text matches only when equal)', async () => {
  const { db, reads } = open({ type: 'memory' });
  try {
    for (const id of ['101', '102']) await db.insert('u', { userID: id });
    await db.selectOne('u', { userID: 101 }); // cached with a number
    await db.insert('u', { userID: 'u1' });
    await db.update('u', { name: 'x' }, { userID: '102' });
    const n = reads();
    await db.selectOne('u', { userID: 101 });
    expect(reads()).toBe(n); // still cached: neither 'u1' nor '102' equals 101
    await db.update('u', { name: 'y' }, { userID: '101' });
    await db.selectOne('u', { userID: 101 });
    expect(reads()).toBe(n + 1); // '101' does
  } finally { await db.close(); }
});

test('SQLite: a text default read back as a number drops its cached query', async () => {
  const db: any = createDatabase({ adapter: 'sqlite', config: { path: tmp(), cache: { type: 'memory' } } } as any);
  try {
    await db.db.query(`CREATE TABLE s (_id INTEGER PRIMARY KEY, name TEXT, state TEXT DEFAULT '1.0', q TEXT DEFAULT '"foo"')`);
    expect(await db.select('s', { state: '1.0' })).toEqual([]);
    expect(await db.select('s', { q: '"foo"' })).toEqual([]);
    await db.insert('s', { name: 'n' });
    expect(await db.select('s', { state: '1.0' })).toHaveLength(1);
    expect(await db.select('s', { q: '"foo"' })).toHaveLength(1); // stored with quotes, read back as foo
  } finally { await db.close(); }
});

test('increment: rows are matched as the database stored them, not as Number() would compute them', async () => {
  const { db }: any = open({ type: 'memory' });
  try {
    await db.insert('c', { n: 1 });
    expect(await db.select('c', { n: 42 })).toEqual([]);
    // database arithmetic that differs from the wrapper's (e.g. SQLite '5a' + 5 = 10)
    db.db.increment = async (t: string, _inc: any, w: any) => db.db.update(t, { n: 42 }, w);
    await db.increment('c', { n: 5 }, { n: 1 });
    expect(await db.select('c', { n: 42 })).toHaveLength(1);
  } finally { await db.close(); }
});

(redisCache ? describe : describe.skip)('row-level invalidation across processes (shared Redis)', () => {
  test('a write in one instance drops only the matching entry another instance cached', async () => {
    const file = tmp(), cache = { ...redisCache, keyPrefix: `cx${Date.now()}:` };
    const a: any = createDatabase({ adapter: 'json', config: { path: file, cache } } as any);
    await ready();
    await a.bulkInsert('users', [{ userID: 1, name: 'a' }, { userID: 2, name: 'b' }]);
    await a.close();
    // two instances over the same Redis; B reads through its own adapter
    const b: any = createDatabase({ adapter: 'json', config: { path: file, cache } } as any);
    const w: any = createDatabase({ adapter: 'json', config: { path: file, cache } } as any);
    await ready();
    await b.selectOne('users', { userID: 1 });
    await b.selectOne('users', { userID: 2 });
    const keys = async () => (await b.redisClient.keys(`${cache.keyPrefix}users:*`)).sort();
    const cached = await keys();
    expect(cached).toHaveLength(2);
    await w.update('users', { name: 'z' }, { userID: 1 });
    const left = await keys();
    expect(left).toHaveLength(1);
    expect(left[0]).toContain('"userID":2'); // the other entry survived
    await b.close(); await w.close();
  });

  test('a fill that started before another instance\'s write is refused', async () => {
    // SQLite: both instances see each other's rows (JSON keeps a copy per instance)
    const file = tmp().replace(/json$/, 'sqlite'), cache = { ...redisCache, keyPrefix: `cy${Date.now()}:` };
    const a: any = createDatabase({ adapter: 'sqlite', config: { path: file, cache } } as any);
    const b: any = createDatabase({ adapter: 'sqlite', config: { path: file, cache } } as any);
    await ready();
    await a.insert('users', { userID: 1, name: 'a' });
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const orig = b.db.selectOne.bind(b.db);
    b.db.selectOne = async (...x: any[]) => { const r = await orig(...x); await gate; return r; }; // B read the old row, then stalls
    const stale = b.selectOne('users', { userID: 1 });
    await new Promise(r => setTimeout(r, 50));
    await a.update('users', { name: 'new' }, { userID: 1 });
    release();
    expect((await stale).name).toBe('a'); // B's own answer is from before the write
    b.db.selectOne = orig;
    expect((await b.selectOne('users', { userID: 1 })).name).toBe('new'); // but it was not stored
    await a.close(); await b.close();
  });

  test('writes from separate wrappers detect an overlap even after one finishes', async () => {
    const file = tmp(), cache = { ...redisCache, type: 'redis' as const, keyPrefix: `co${Date.now()}:` };
    const options = { adapter: 'sqlite', config: { path: file, cache } } as const;
    const a = createDatabase(options), b = createDatabase(options);
    try {
      await ready();
      await a.insert('users', { name: 'a', score: 0 });
      const where = { name: 'z', score: 5 };
      expect(await b.select('users', where)).toEqual([]);
      let release!: () => void, entered!: () => void;
      const gate = new Promise<void>(r => { release = r; });
      const started = new Promise<void>(r => { entered = r; });
      a.on('beforeUpdate', async () => { entered(); await gate; });
      const update = a.update('users', { name: 'z' }, { name: 'a' });
      try {
        await started;
        await b.increment('users', { score: 5 }, { name: 'a' });
        const n = `${cache.keyPrefix}v2:users`;
        const c = (b as any).redisClient;
        const afterIncrement = await c.get(n);
        release();
        await update;
        expect(await c.get(n)).not.toBe(afterIncrement); // A also clears, using the changed stamp
      } finally {
        release();
        await update;
      }
      expect(await b.select('users', where)).toHaveLength(1);
    } finally {
      await a.close();
      await b.close();
    }
  });

  test('an unmarked writer does not decrement another writer’s active count', async () => {
    const cache = { ...redisCache, keyPrefix: `cm${Date.now()}:` };
    const a: any = open(cache).db, b: any = open(cache).db;
    await ready();
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const started = new Promise<void>(r => { entered = r; });
    a.on('beforeInsert', async () => { entered(); await gate; });
    const write = a.insert('users', { name: 'a' });
    const active = `${cache.keyPrefix}aw:users`;
    try {
      await started;
      jest.spyOn(b.redisClient, 'eval').mockRejectedValueOnce(new Error('mark failed'));
      await b.insert('users', { name: 'b' });
      expect(await a.redisClient.zCard(active)).toBe(1); // A's lease survives B's END
    } finally {
      release();
      await write;
      try { expect(await a.redisClient.zCard(active)).toBe(0); }
      finally { await a.close(); await b.close(); }
    }
  });

  test('an active writer renews its Redis lease until the database write finishes', async () => {
    const cache = { ...redisCache, keyPrefix: `cl${Date.now()}:` };
    const db: any = open(cache).db;
    await ready();
    const interval = global.setInterval;
    let renew!: () => Promise<void>;
    const timer = jest.spyOn(global, 'setInterval').mockImplementation(((fn: () => Promise<void>, ms: number) => {
      renew = fn;
      return interval(fn, ms);
    }) as typeof setInterval);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const started = new Promise<void>(r => { entered = r; });
    db.on('beforeInsert', async () => { entered(); await gate; });
    const write = db.insert('users', { name: 'saved' });
    const active = `${cache.keyPrefix}aw:users`;
    try {
      await started;
      const [mark] = await db.redisClient.zRange(active, 0, -1);
      await db.redisClient.zAdd(active, { score: Date.now() + 5000, value: mark });
      await db.redisClient.expire(active, 5);
      await renew();
      expect(await db.redisClient.ttl(active)).toBeGreaterThan(5);
      expect(await db.redisClient.zScore(active, mark)).toBeGreaterThan(Date.now() + 5000);
    } finally {
      release();
      timer.mockRestore();
      await write;
      await db.close();
    }
  });

  test('a stalled Redis completion cannot hold a committed write open', async () => {
    const cache = { ...redisCache, keyPrefix: `ct${Date.now()}:` };
    const db: any = open(cache).db;
    await ready();
    const run = db.redisClient.eval.bind(db.redisClient);
    const never = new Promise(() => {});
    const redisEval = jest.spyOn(db.redisClient, 'eval').mockImplementation((...args: any[]) =>
      args[0].includes("redis.call('zrem'") ? never : run(...args));
    try {
      await expect(db.insert('users', { name: 'saved' })).resolves.toBe(1);
      expect(await db.db.count('users', { name: 'saved' })).toBe(1);
      expect(redisEval.mock.results.some(r => r.value === never)).toBe(true);
    } finally {
      redisEval.mockRestore();
      await db.close();
    }
  });

  test('a crashed writer\'s expired lease does not block fills ("Remove expired owners")', async () => {
    const cache = { ...redisCache, keyPrefix: `ce${Date.now()}:` };
    const { db: d, reads: r }: any = open(cache);
    await ready();
    await d.insert('users', { userID: 1 });
    await d.redisClient.zAdd(`${cache.keyPrefix}aw:users`, { score: 0, value: 'crashed' });
    await d.selectOne('users', { userID: 1 });
    const n = r();
    await d.selectOne('users', { userID: 1 });
    expect(r()).toBe(n); // stored despite the dead owner
    await d.close();
  });

  test('a fill that read before a write whose END never ran is still refused ("A failed END")', async () => {
    const file = tmp().replace(/json$/, 'sqlite'), cache = { ...redisCache, keyPrefix: `cf${Date.now()}:` };
    const a: any = createDatabase({ adapter: 'sqlite', config: { path: file, cache } } as any);
    const b: any = createDatabase({ adapter: 'sqlite', config: { path: file, cache } } as any);
    await ready();
    await a.insert('users', { userID: 1, name: 'a' });
    let release!: () => void, read!: () => void;
    const gate = new Promise<void>(res => (release = res)), readOld = new Promise<void>(res => (read = res));
    const orig = b.db.selectOne.bind(b.db);
    b.db.selectOne = async (...x: any[]) => { const row = await orig(...x); read(); await gate; return row; };
    const stale = b.selectOne('users', { userID: 1 });
    try {
      await readOld; // B holds the old row
      const run = a.redisClient.eval.bind(a.redisClient);
      jest.spyOn(a.redisClient, 'eval').mockImplementation((...x: any[]) =>
        x[0].includes("redis.call('zrem'") ? Promise.reject(new Error('closed')) : run(...x));
      await a.update('users', { name: 'new' }, { userID: 1 });
      await b.redisClient.del(`${cache.keyPrefix}aw:users`); // the lease lapsed
      release();
      expect((await stale).name).toBe('a');
      b.db.selectOne = orig;
      expect((await b.selectOne('users', { userID: 1 })).name).toBe('new'); // the stale fill was not stored
    } finally {
      release();
      await stale.catch(() => {});
      await a.close(); await b.close();
    }
  });

  test('a fill whose read began during a write whose END never ran is refused ("confirmed completion fence")', async () => {
    const file = tmp().replace(/json$/, 'sqlite'), cache = { ...redisCache, keyPrefix: `cd${Date.now()}:` };
    const a: any = createDatabase({ adapter: 'sqlite', config: { path: file, cache } } as any);
    const b: any = createDatabase({ adapter: 'sqlite', config: { path: file, cache } } as any);
    await ready();
    await a.insert('users', { userID: 1, name: 'a' });
    let go!: () => void, began!: () => void, release!: () => void, read!: () => void;
    const writeGate = new Promise<void>(res => (go = res)), inWrite = new Promise<void>(res => (began = res));
    const gate = new Promise<void>(res => (release = res)), readOld = new Promise<void>(res => (read = res));
    a.on('beforeUpdate', async () => { began(); await writeGate; }); // after BEGIN, before the database changes
    const run = a.redisClient.eval.bind(a.redisClient);
    jest.spyOn(a.redisClient, 'eval').mockImplementation((...x: any[]) =>
      x[0].includes("redis.call('zrem'") ? Promise.reject(new Error('closed')) : run(...x));
    const write = a.update('users', { name: 'new' }, { userID: 1 });
    const orig = b.db.selectOne.bind(b.db);
    let stale: Promise<any> = Promise.resolve();
    try {
      await inWrite;
      b.db.selectOne = async (...x: any[]) => { const row = await orig(...x); read(); await gate; return row; };
      stale = b.selectOne('users', { userID: 1 }); // stamp recorded after BEGIN
      await readOld; // holds the old row
      go(); await write; // END fails every attempt
      await b.redisClient.del(`${cache.keyPrefix}aw:users`); // the lease lapsed
      release();
      expect((await stale).name).toBe('a');
      b.db.selectOne = orig;
      expect((await b.selectOne('users', { userID: 1 })).name).toBe('new');
    } finally {
      go(); release();
      await write.catch(() => {}); await stale.catch(() => {});
      await a.close(); await b.close();
    }
  });

  test('an evicted stamp key cannot repeat a stamp a paused reader recorded ("Do not reuse Redis write stamps")', async () => {
    const file = tmp().replace(/json$/, 'sqlite'), cache = { ...redisCache, keyPrefix: `cs${Date.now()}:` };
    const a: any = createDatabase({ adapter: 'sqlite', config: { path: file, cache } } as any);
    const b: any = createDatabase({ adapter: 'sqlite', config: { path: file, cache } } as any);
    await ready();
    await a.insert('users', { userID: 1, name: 'a' });
    await a.insert('users', { userID: 2, name: 'b' });
    const stamp = `${cache.keyPrefix}w:users`;
    await a.redisClient.del(stamp); // evicted
    await a.update('users', { name: 'other' }, { userID: 2 }); // recreated: a counter would now read 2
    let release!: () => void, read!: () => void;
    const gate = new Promise<void>(res => (release = res)), readOld = new Promise<void>(res => (read = res));
    const orig = b.db.selectOne.bind(b.db);
    b.db.selectOne = async (...x: any[]) => { const row = await orig(...x); read(); await gate; return row; };
    const stale = b.selectOne('users', { userID: 1 }); // records the stamp
    try {
      await readOld;
      await a.redisClient.del(stamp); // evicted again: the next write would count 1, 2 once more
      await a.update('users', { name: 'new' }, { userID: 1 });
      release();
      await stale;
      b.db.selectOne = orig;
      expect((await b.selectOne('users', { userID: 1 })).name).toBe('new');
    } finally {
      release();
      await stale.catch(() => {});
      await a.close(); await b.close();
    }
  });

  test('a write whose lease lapsed before END drops fills stored in the gap ("A fill can store an old row after a write\'s lease expires")', async () => {
    const file = tmp().replace(/json$/, 'sqlite'), cache = { ...redisCache, keyPrefix: `cg${Date.now()}:` };
    const a: any = createDatabase({ adapter: 'sqlite', config: { path: file, cache } } as any);
    const b: any = createDatabase({ adapter: 'sqlite', config: { path: file, cache } } as any);
    await ready();
    await a.insert('users', { userID: 1, name: 'a' });
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(res => (release = res)), invalidated = new Promise<void>(res => (entered = res));
    const end = a._end.bind(a);
    a._end = async (...x: any[]) => { entered(); await gate; return end(...x); }; // stalls between invalidation and END
    const write = a.update('users', { name: 'new' }, { userID: 1 });
    try {
      await invalidated;
      await a.redisClient.del(`${cache.keyPrefix}aw:users`); // the lease lapsed
      // a fill whose read began after BEGIN but saw the old row: forced here by stubbing the read
      const orig = b.db.selectOne.bind(b.db);
      b.db.selectOne = async () => ({ _id: 1, userID: 1, name: 'a' });
      await b.selectOne('users', { userID: 1 }); // stored: no lease, stamp unchanged
      b.db.selectOne = orig;
      release();
      await write;
      expect((await b.selectOne('users', { userID: 1 })).name).toBe('new');
    } finally {
      release();
      await write.catch(() => {});
      await a.close(); await b.close();
    }
  });

  test('a failed namespace lookup during invalidation clears the table ("Clear the Redis namespace when its lookup fails")', async () => {
    const cache = { ...redisCache, keyPrefix: `cn${Date.now()}:` };
    const d: any = createDatabase({ adapter: 'json', config: { path: tmp(), cache } } as any);
    await ready();
    await d.insert('users', { userID: 1 });
    await d.selectOne('users', { userID: 1 });
    const c = d.redisClient, vk = `${cache.keyPrefix}v2:users`, before = await c.get(vk);
    const ns = d._ns.bind(d);
    let calls = 0;
    d._ns = async (t: string, strict?: boolean) => { if (strict && !calls++) { d.redisAvailable = false; if (strict) throw new Error('MGET failed'); } return ns(t, strict); };
    await d.update('users', { name: 'x' }, { userID: 1 });
    expect(await c.get(vk)).not.toBe(before);
    await d.close();
  });

  test('an entry missing from the index (1.1 format, or evicted) is never served', async () => {
    const cache = { ...redisCache, keyPrefix: `cz${Date.now()}:` };
    const { db: d, reads: r } = open(cache);
    await ready();
    await d.insert('users', { userID: 1 });
    await d.selectOne('users', { userID: 1 });
    const c = (d as any).redisClient;
    for (const k of await c.keys(`${cache.keyPrefix}q:*`)) await c.del(k);
    const n = r();
    await d.selectOne('users', { userID: 1 });
    expect(r()).toBe(n + 1);
    await d.close();
  });

  test('a failed index read still moves every process to a new namespace', async () => {
    const cache = { ...redisCache, keyPrefix: `cw${Date.now()}:` };
    const d: any = createDatabase({ adapter: 'json', config: { path: tmp(), cache } } as any);
    await ready();
    await d.insert('users', { userID: 1 });
    await d.selectOne('users', { userID: 1 });
    const c = d.redisClient, vk = `${cache.keyPrefix}v2:users`, before = await c.get(vk);
    const hGetAll = c.hGetAll; c.hGetAll = async () => { throw new Error('NOPERM'); };
    await d.update('users', { name: 'x' }, { userID: 1 });
    c.hGetAll = hGetAll;
    expect(await c.get(vk)).not.toBe(before);
    await d.close();
  });
});
