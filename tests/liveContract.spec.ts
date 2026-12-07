import dotenv from 'dotenv';
import { createDatabase, IDatabase } from '../src';
dotenv.config({ path: process.env.DOTENV_PATH || '.env' });

const e = process.env;
const live: [string, any][] = [];
if (e.TEST_MYSQL_ENABLED === 'true') live.push(['mysql', { host: e.MYSQL_HOST, port: Number(e.MYSQL_PORT), username: e.MYSQL_USER, password: e.MYSQL_PASSWORD, database: e.MYSQL_DB }]);
if (e.TEST_POSTGRES_ENABLED === 'true') live.push(['postgres', { host: e.PG_HOST, port: Number(e.PG_PORT), username: e.PG_USER, password: e.PG_PASSWORD, database: e.PG_DB }]);
if (e.TEST_MONGODB_ENABLED === 'true') live.push(['mongodb', { url: e.MONGO_URI, database: 'dbweave_contract' }]);
if (e.TEST_REDIS_ENABLED === 'true') live.push(['redis', { url: e.REDIS_URI, keyPrefix: 'dbw_contract:' }]);

const d = live.length ? describe.each(live) : describe.skip.each([['none', {}]]);
d('live hook contract: %s', (adapter, config) => {
  let db: IDatabase; let t: string;
  beforeAll(() => { db = createDatabase({ adapter, config } as any); });
  afterAll(async () => { await db.close(); });
  beforeEach(() => { t = `hc_${Date.now()}_${Math.floor(Math.random() * 1e6)}`; });
  afterEach(async () => { await db.delete(t, {}).catch(() => {}); });

  test('afterUpdate and afterDelete run with { affected }', async () => {
    const got: any[] = [];
    await db.insert(t, { k: 'a', v: 1 });
    db.on('afterUpdate', (tb, x) => { if (tb === t) got.push(['u', x]); });
    db.on('afterDelete', (tb, x) => { if (tb === t) got.push(['d', x]); });
    await db.update(t, { v: 2 }, { k: 'a' });
    await db.delete(t, { k: 'a' });
    expect(got).toEqual([['u', expect.objectContaining({ affected: 1 })], ['d', expect.objectContaining({ affected: 1 })]]);
  });

  test('bulkInsert afterInsert rows carry _id', async () => {
    const rows: any[] = [];
    db.on('afterInsert', (tb, x) => { if (tb === t) rows.push(x); });
    await db.bulkInsert(t, [{ a: 1 }, { a: 2 }]);
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r._id).toBeDefined();
    const ids = (await db.select<any>(t)).map(r => String(r._id)).sort();
    expect(rows.map(r => String(r._id)).sort()).toEqual(ids);
  });

  test('count with and without a condition', async () => {
    await db.bulkInsert(t, [{ g: 'x' }, { g: 'y' }, { g: 'x' }]);
    expect(await db.count(t)).toBe(3);
    expect(await db.count(t, { g: 'x' })).toBe(2);
    expect(await db.count(t, { g: 'nope' })).toBe(0);
  });
});
