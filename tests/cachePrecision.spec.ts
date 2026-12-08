// Randomized cache invalidation check, per adapter and cache type. After every write:
// - correctness: every cached query answers exactly what the database answers now;
// - precision: a cached query no written row can relate to (by value, loosely: case, trailing
//   space, number/text) is still served from the cache, never re-read.
// The second property is what a too-broad rule breaks (e.g. any number/text pair counting as a
// match dropped every `{ userID: 101 }` entry on unrelated writes).
import dotenv from 'dotenv';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createDatabase } from '../src';
import { stableKey } from '../src/core/cacheWrapper';
dotenv.config({ path: process.env.DOTENV_PATH || '.env' });

const on = (k: string) => process.env[k] === 'true';
const file = (ext: string) => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dbweave-cp-')), `db.${ext}`);
const adapters: [string, () => any][] = [
  ['json', () => ({ path: file('json') })],
  ['sqlite', () => ({ path: file('sqlite') })],
  ...(on('TEST_POSTGRES_ENABLED') ? [['postgres', () => ({ host: process.env.PG_HOST, port: Number(process.env.PG_PORT), username: process.env.PG_USER, password: process.env.PG_PASSWORD, database: process.env.PG_DB })] as [string, () => any]] : []),
  ...(on('TEST_MYSQL_ENABLED') ? [['mysql', () => ({ host: process.env.MYSQL_HOST, port: Number(process.env.MYSQL_PORT), username: process.env.MYSQL_USER, password: process.env.MYSQL_PASSWORD, database: process.env.MYSQL_DB })] as [string, () => any]] : []),
  ...(on('TEST_MONGODB_ENABLED') ? [['mongodb', () => ({ uri: process.env.MONGO_URI, database: 'dbweave_test' })] as [string, () => any]] : []),
];
const caches: [string, () => any][] = [
  ['memory', () => ({ type: 'memory', max: 10000 })],
  ...(on('TEST_REDIS_ENABLED') ? [['redis', () => ({ type: 'redis', url: process.env.REDIS_URI, keyPrefix: `cp${Date.now()}${Math.random().toString(36).slice(2, 6)}:` })] as [string, () => any]] : []),
];

/** Seeded PRNG: a failure reproduces with the same seed. */
const rng = (seed: number) => () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

/** Loose equality as databases may apply it: case, trailing space, number vs numeric text. */
const num = (t: string) => { const m = /^\s*[+-]?(\d+\.?\d*|\.\d+)/.exec(t); return m ? Number(m[0]) : 0; };
const loose = (a: any, b: any): boolean => {
  if (a == null || b == null) return a == b;
  if (typeof a === 'number' && typeof b === 'string') return num(b) === a;
  if (typeof a === 'string' && typeof b === 'number') return num(a) === b;
  return String(a).toLowerCase().trimEnd() === String(b).toLowerCase().trimEnd();
};
/** Whether a written row can affect a cached query: its where loosely matches the row, or the query returned it. */
const related = (where: any, row: any, returned: any[]) =>
  returned.some(r => r && row && String(r._id) === String(row._id))
  || Object.entries(where).every(([f, v]: [string, any]) =>
    v && typeof v === 'object' && Array.isArray(v.$in) ? v.$in.some((x: any) => loose(x, row?.[f])) : loose(v, row?.[f]));

// ids: numbers, numeric text, plain text; names: case variants of a few words
const ID_POOL = [1, 2, 3, 101, 102, '101', '7', 'u1', 'u2', 'U1', 'ali', 'veli', 'x9'];
const NAMES = ['ali', 'Ali', 'veli', 'can', 'deniz'];

describe.each(adapters)('cache precision on %s', (adapterName, config) => {
  describe.each(caches)('with %s cache', (_cacheName, cache) => {
    const seeds = process.env.CACHE_PRECISION_SEED ? [Number(process.env.CACHE_PRECISION_SEED)] : [7, 42, 2026];
    test.each(seeds)('seed %i: random writes keep every cached answer correct and leave unrelated entries cached', async (seed) => {
      const table = `cp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const db: any = createDatabase({ adapter: adapterName, config: { ...config(), cache: cache() } } as any);
      await new Promise(r => setTimeout(r, 300)); // Redis connects in the background
      const reads = new Map<string, number>();
      for (const m of ['select', 'selectOne']) {
        const orig = db.db[m].bind(db.db);
        db.db[m] = (t: string, w: any, o: any) => {
          // not the cache's own reads: affected rows and read-backs (limit 501), an insert's read-back by _id
          if (t === table && o?.limit !== 501 && !(w && Object.keys(w).join() === '_id')) reads.set(m + stableKey(w ?? {}), (reads.get(m + stableKey(w ?? {})) ?? 0) + 1);
          return orig(t, w, o);
        };
      }
      const random = rng(seed);
      const pick = <T>(a: T[]): T => a[Math.floor(random() * a.length)];
      try {
        // text-typed ids in every adapter: the first row decides column types in SQL adapters
        await db.insert(table, { userID: 'seed', name: 'seed', score: 0 });
        for (const id of ['1', '2', '101', 'u1', 'u2', 'ali']) await db.insert(table, { userID: id, name: pick(NAMES), score: 0 });

        const queries: { kind: 'one' | 'all'; where: any }[] = [
          ...ID_POOL.map(id => ({ kind: 'one' as const, where: { userID: id } })),
          ...NAMES.map(n => ({ kind: 'all' as const, where: { name: n } })),
          { kind: 'all', where: { userID: { $in: [1, 'u2'] } } },
        ];
        const run = (q: typeof queries[0]) => (q.kind === 'one' ? db.selectOne(table, q.where) : db.select(table, q.where));
        const direct = (q: typeof queries[0]) => (q.kind === 'one' ? db.db.selectOne(table, q.where) : db.db.select(table, q.where));
        const norm = (v: any) => JSON.stringify((Array.isArray(v) ? v : v ? [v] : []).map((r: any) => ({ ...r, _id: String(r._id) }))
          .sort((a: any, b: any) => a._id.localeCompare(b._id)));
        const key = (q: typeof queries[0]) => (q.kind === 'one' ? 'selectOne' : 'select') + stableKey(q.where);

        for (let step = 0; step < 40; step++) {
          // warm every query, remember what it returned
          const returned = new Map<string, any[]>();
          for (const q of queries) { const v = await run(q); returned.set(key(q), Array.isArray(v) ? v : v ? [v] : []); }
          const all = async () => db.db.select(table, null);
          const before = await all();

          const snap = () => [...(db.tableCaches?.[table]?.keys() ?? [])].map((x: string) => x.split(':').slice(2).join(':')).sort().join(' ');
          const cachedBefore = snap();
          const id = pick(ID_POOL);
          const where = { userID: id };
          const op = pick(['update', 'set', 'increment', 'delete', 'insert']);
          const label = `step ${step}: ${op} ${JSON.stringify(where)}`;
          let diag = '';
          if (op === 'update') await db.update(table, { name: pick(NAMES) }, where);
          else if (op === 'set') await db.set(table, { name: pick(NAMES) }, where);
          else if (op === 'increment') await db.increment(table, { score: 1 }, where);
          else if (op === 'delete') await db.delete(table, where);
          else await db.insert(table, { userID: String(pick(ID_POOL)), name: pick(NAMES), score: 0 });
          const after = await all();
          diag = ` cachedBefore=[${cachedBefore}] cachedAfter=[${snap()}]`;

          // rows the write changed, before and after
          const ids = new Set([...before, ...after].map((r: any) => String(r._id)));
          const changed: any[] = [];
          for (const i of ids) {
            const b = before.find((r: any) => String(r._id) === i), a = after.find((r: any) => String(r._id) === i);
            if (JSON.stringify(b) !== JSON.stringify(a)) changed.push(...[b, a].filter(Boolean));
          }

          for (const q of queries) {
            const k = key(q), n = reads.get(k) ?? 0;
            const got = await run(q);
            const reRead = (reads.get(k) ?? 0) > n; // before the direct read, which the counter also sees
            const truth = await direct(q);
            expect([label, k, norm(got)]).toEqual([label, k, norm(truth)]); // never stale
            // a write also drops entries for its own where, even when it matched nothing (rows changed behind the cache)
            const touched = op === 'insert' ? [] : [where, ...before.filter((r: any) => related(where, r, []))]; // even if unchanged
            const mayDrop = [...changed, ...touched].some(r => related(q.where, r, returned.get(k)!));
            // selectOne does not cache a null answer: such a query is read every time
            const cached = q.kind === 'all' || returned.get(k)!.length > 0;
            if (!mayDrop && cached) expect([`${label} changed=${JSON.stringify(changed)}${diag}`, k, reRead ? 'dropped without cause' : 'kept'])
              .toEqual([`${label} changed=${JSON.stringify(changed)}${diag}`, k, 'kept']);
          }
        }
      } finally {
        try { await db.db.query?.(`DROP TABLE IF EXISTS ${table}`); } catch { /* not SQL */ }
        await db.close();
      }
    }, 120000);
  });
});
