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
    db.db[m] = (...a: any[]) => { if (!(a[2] && a[2].limit === 501)) n++; return orig(...a); }; // not the write's own affected-row read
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

  test('transactions still clear the whole table', async () => {
    await warm();
    await db.transaction(async tx => { await tx.update('users', { name: 'T' }, { userID: 1 }); });
    const n = reads();
    expect((await db.selectOne('users', { userID: 1 }))?.name).toBe('T');
    await db.selectOne('users', { userID: 2 });
    expect(reads()).toBe(n + 2);
  });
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
});
