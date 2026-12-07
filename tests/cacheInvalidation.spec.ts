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
