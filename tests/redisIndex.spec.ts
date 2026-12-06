import dotenv from 'dotenv';
import { createClient } from 'redis';
import { createDatabase } from '../src';

dotenv.config({ path: process.env.DOTENV_PATH || '.env' });

const url = process.env.TEST_REDIS_ENABLED === 'true' ? process.env.REDIS_URI : undefined;
const d = url ? describe : describe.skip;

d('Redis secondary indexes', () => {
  const prefix = `ixtest${Date.now()}:`;
  const raw = createClient({ url });
  const mk = (indexes?: Record<string, string[]>) =>
    createDatabase({ adapter: 'redis', config: { url, keyPrefix: prefix, indexes } }) as any;
  const members = (f: string, v: string) => raw.sMembers(`${prefix}x:u:${f}:${v}`).then(m => m.sort());
  let db: any;

  beforeAll(async () => { await raw.connect(); db = mk({ u: ['role', 'n'] }); });
  afterAll(async () => {
    await db.close();
    for await (const k of raw.scanIterator({ MATCH: `${prefix}*` })) await raw.del(k as any);
    await raw.quit();
  });

  it('maintains index sets through every write', async () => {
    await db.insert('u', { _id: 'a', role: 'admin', n: 1 });
    await db.bulkInsert('u', [{ _id: 'b', role: 'user', n: 2 }, { _id: 'c', role: 'user', n: null }]);
    expect(await members('role', 'user')).toEqual(['b', 'c']);
    expect(await members('n', '1')).toEqual(['a']);

    await db.update('u', { role: 'admin' }, { _id: 'b' });
    expect(await members('role', 'admin')).toEqual(['a', 'b']);
    expect(await members('role', 'user')).toEqual(['c']);

    await db.update('u', { _id: 'z' }, { _id: 'c' }); // id move re-points the index
    expect(await members('role', 'user')).toEqual(['z']);

    await db.increment('u', { n: 5 }, { _id: 'a' });
    expect(await members('n', '1')).toEqual([]);
    expect(await members('n', '6')).toEqual(['a']);

    await db.delete('u', { role: 'admin' });
    expect(await members('role', 'admin')).toEqual([]);
    expect(await members('n', '6')).toEqual([]);
  });

  it('answers $eq / $in / plain queries through the index, loose equality included', async () => {
    await db.bulkInsert('u', [{ _id: 'p', role: 'x', n: 3 }, { _id: 'q', role: 'y', n: 4 }]);
    expect((await db.select('u', { role: 'x' })).map((r: any) => r._id)).toEqual(['p']);
    expect((await db.select('u', { n: '4' })).map((r: any) => r._id)).toEqual(['q']);
    expect((await db.select('u', { role: { $in: ['x', 'y'] } }, { orderBy: '_id' })).map((r: any) => r._id)).toEqual(['p', 'q']);
    expect(await db.select('u', { role: { $in: [] } })).toEqual([]);
    // other conditions are still checked on the indexed candidates
    expect(await db.select('u', { role: 'x', n: { $gt: 3 } })).toEqual([]);
    // null is not indexed: falls back to a scan
    expect((await db.select('u', { n: null })).map((r: any) => r._id)).toEqual(['z']);
  });

  it('reindex covers rows written before the index existed', async () => {
    const plain = mk();
    await plain.insert('u', { _id: 'old', role: 'legacy' });
    await plain.close();
    expect(await db.select('u', { role: 'legacy' })).toEqual([]); // stale index
    await raw.sAdd(`${prefix}x:u:role:ghost`, 'nope');
    await db.reindex('u');
    expect((await db.select('u', { role: 'legacy' })).map((r: any) => r._id)).toEqual(['old']);
    expect(await members('role', 'ghost')).toEqual([]);
  });
});
