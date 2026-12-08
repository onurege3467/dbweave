// Differential test: every adapter runs the same seeded random sequence of writes and queries,
// and must answer exactly like a reference model (plain arrays and dbweave's own matcher).
// Data is kept where all databases agree on semantics: lowercase ASCII text (no collation or case
// differences), integers, and null; each field always holds one type.
// Covers insert, bulkInsert, update, set (upsert), delete, increment, decrement, transactions
// (commit and rollback); where operators $eq $ne $gt $gte $lt $lte $in $nin $exists $like $or
// $and and null; orderBy, limit, offset, fields; select, selectOne, count.
// A failure prints the seed, the step and the operation: CONFORMANCE_SEED=<seed> reruns one seed.
import dotenv from 'dotenv';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createDatabase } from '../src';
import { matcher, applyOptions } from '../src/core/query';
dotenv.config({ path: process.env.DOTENV_PATH || '.env' });

const e = process.env, on = (k: string) => e[k] === 'true';
const file = (ext: string) => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dbweave-cf-')), `db.${ext}`);
const adapters: [string, () => any][] = [
  ['json', () => ({ path: file('json') })],
  ['toon', () => ({ path: file('toon') })],
  ['zpack', () => ({ path: file('zpack') })],
  ['sqlite', () => ({ path: file('sqlite') })],
  ...(on('TEST_REDIS_ENABLED') ? [['redis', () => ({ url: e.REDIS_URI, keyPrefix: `cf${Date.now()}${Math.random().toString(36).slice(2, 6)}:` })] as [string, () => any]] : []),
  ...(on('TEST_POSTGRES_ENABLED') ? [['postgres', () => ({ host: e.PG_HOST, port: Number(e.PG_PORT), username: e.PG_USER, password: e.PG_PASSWORD, database: e.PG_DB })] as [string, () => any]] : []),
  ...(on('TEST_MYSQL_ENABLED') ? [['mysql', () => ({ host: e.MYSQL_HOST, port: Number(e.MYSQL_PORT), username: e.MYSQL_USER, password: e.MYSQL_PASSWORD, database: e.MYSQL_DB })] as [string, () => any]] : []),
  ...(on('TEST_MONGODB_ENABLED') ? [['mongodb', () => ({ url: e.MONGO_URI, database: 'dbweave_conformance' })] as [string, () => any]] : []),
];
const seeds = e.CONFORMANCE_SEED ? [Number(e.CONFORMANCE_SEED)] : Array.from({ length: Number(e.CONFORMANCE_SEEDS ?? 5) }, (_, i) => i * 7919 + 1);
const STEPS = Number(e.CONFORMANCE_STEPS ?? 100);
// each sequence also runs through the cache layer: a stale cached answer differs from the model
const caches: [string, () => any][] = [
  ['no cache', () => undefined],
  ['memory cache', () => ({ type: 'memory', max: 10000 })],
  ...(on('TEST_REDIS_ENABLED') ? [['redis cache', () => ({ type: 'redis', url: e.REDIS_URI, keyPrefix: `cfc${Date.now()}${Math.random().toString(36).slice(2, 6)}:` })] as [string, () => any]] : []),
];

const rng = (seed: number) => () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

type Row = { k: string; n: number; tag: string | null; grp: string };
const FIELDS = ['k', 'n', 'tag', 'grp'] as const;
/** A row as compared: model fields only, missing as null, numbers as numbers (SQL text columns read back as text). */
const norm = (r: any) => r && Object.fromEntries(FIELDS.filter(f => f in r || r[f] === undefined).map(f => {
  const v = r[f] ?? null;
  return [f, f === 'n' && v !== null ? Number(v) : v];
}));
const key = (r: any) => JSON.stringify(norm(r));
const bag = (rows: any[]) => rows.map(key).sort();

describe.each(adapters)('conformance: %s', (adapter, config) => {
  describe.each(caches)('%s', (cacheName, cache) => {
  test.each(seeds)('seed %i', async (seed) => {
    const random = rng(seed);
    const int = (a: number, b: number) => a + Math.floor(random() * (b - a + 1));
    const pick = <T>(a: readonly T[]): T => a[Math.floor(random() * a.length)];
    const table = `cf_${seed}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const c = cache();
    const db: any = createDatabase({ adapter, config: { ...config(), ...(c && { cache: c }) } } as any);
    if (c?.type === 'redis') await new Promise(r => setTimeout(r, 300)); // connects in the background
    let model: Row[] = [];
    let serial = 0;
    const TAGS = ['red', 'green', 'blue', null] as const;
    const GROUPS = ['a', 'b', 'c'] as const;
    const newRow = (): Row => ({ k: `k${String(serial++).padStart(4, '0')}`, n: int(-20, 20), tag: pick(TAGS), grp: pick(GROUPS) });

    const cond = (): any => {
      const f = pick(['k', 'n', 'n', 'tag', 'grp'] as const);
      const known = model.length ? pick(model) : newRow();
      const val = f === 'n' ? int(-22, 22) : f === 'k' ? (random() < 0.7 ? known.k : `k${int(0, serial + 3)}`.replace(/^k(\d+)$/, (_m, d) => `k${d.padStart(4, '0')}`))
        : f === 'tag' ? pick(TAGS) : pick(GROUPS);
      switch (int(0, 9)) {
        case 0: return { [f]: val };
        case 1: return { [f]: { $ne: val } };
        case 2: return f === 'n' ? { n: { [pick(['$gt', '$gte', '$lt', '$lte'])]: val } } : { [f]: { $gt: val ?? 'm' } };
        case 3: return { [f]: { $in: [val, f === 'n' ? int(-20, 20) : pick(f === 'tag' ? TAGS : GROUPS)] } };
        case 4: return { [f]: { $nin: [val] } };
        case 5: return { tag: { $exists: random() < 0.5 } };
        case 6: return { k: { $like: pick(['k00%', '%1', 'k_0%', '%0%']) } };
        case 7: return { $or: [cond(), cond()] };
        case 8: return { $and: [cond(), cond()] };
        default: return { [f]: val, ...(random() < 0.5 ? { grp: pick(GROUPS) } : {}) };
      }
    };
    const where = () => (random() < 0.1 ? {} : cond());
    const match = (w: any) => matcher(w);

    const steps: string[] = [];
    const fail = (msg: string) => { throw new Error(`[${adapter}, ${cacheName}, seed ${seed}] ${msg}\nlast steps:\n${steps.slice(-8).join('\n')}`); };
    const check = async () => {
      const w = where();
      const all = await db.select(table, w);
      const want = model.filter(match(w));
      if (JSON.stringify(bag(all)) !== JSON.stringify(bag(want))) fail(`select ${JSON.stringify(w)}\n got ${JSON.stringify(bag(all))}\nwant ${JSON.stringify(bag(want))}`);
      const cnt = Number(await db.count(table, w));
      if (cnt !== want.length) fail(`count ${JSON.stringify(w)} got ${cnt} want ${want.length}`);
      const one = await db.selectOne(table, w);
      if (!!one !== want.length > 0 || (one && !want.some(r => key(r) === key(one)))) fail(`selectOne ${JSON.stringify(w)} got ${key(one)}`);
      // ordered page: k is unique, so the order is total
      const opts: any = { orderBy: { k: pick(['asc', 'desc']) }, limit: int(1, 6), offset: int(0, 4) };
      if (random() < 0.3) opts.fields = ['k', 'n'];
      const page = await db.select(table, w, opts);
      const wantPage = applyOptions(want.map(r => ({ ...r })), opts);
      const pk = (rs: any[]) => rs.map(r => opts.fields ? `${r.k}|${r.n == null ? null : Number(r.n)}` : key(r));
      if (JSON.stringify(pk(page)) !== JSON.stringify(pk(wantPage))) fail(`page ${JSON.stringify(w)} ${JSON.stringify(opts)}\n got ${JSON.stringify(pk(page))}\nwant ${JSON.stringify(pk(wantPage))}`);
      if (opts.fields && page.some((r: any) => Object.keys(r).some(f => !['k', 'n'].includes(f)))) fail(`fields ${JSON.stringify(opts.fields)} returned ${JSON.stringify(page[0])}`);
    };

    try {
      const first = { k: 'kfirst', n: 0, tag: 'red', grp: 'a' }; // every column typed by a full row; no '_' or other punctuation: collations sort it differently
      await db.insert(table, first); model.push(first);
      for (let step = 0; step < STEPS; step++) {
        const op = pick(['insert', 'insert', 'bulkInsert', 'update', 'set', 'delete', 'increment', 'decrement', 'tx', 'tx-rollback'] as const);
        const w = where();
        steps.push(`#${step} ${op} ${JSON.stringify(w)}`);
        const m = match(w);
        if (op === 'insert') { const r = newRow(); await db.insert(table, r); model.push(r); }
        else if (op === 'bulkInsert') { const rs = Array.from({ length: int(1, 4) }, newRow); await db.bulkInsert(table, rs); model.push(...rs); }
        else if (op === 'update') {
          const data = random() < 0.5 ? { tag: pick(TAGS) } : { grp: pick(GROUPS), n: int(-20, 20) };
          const got = Number(await db.update(table, data, w));
          let want = 0; for (const r of model) if (m(r)) { Object.assign(r, data); want++; }
          if (got !== want) fail(`update affected ${got}, want ${want}`);
        } else if (op === 'set') {
          const sw = { k: random() < 0.6 && model.length ? pick(model).k : newRow().k };
          const data = { tag: pick(TAGS), grp: pick(GROUPS) };
          steps[steps.length - 1] = `#${step} set ${JSON.stringify(sw)} ${JSON.stringify(data)}`;
          await db.set(table, data, sw);
          const hit = model.filter(match(sw));
          if (hit.length) hit.forEach(r => Object.assign(r, data)); else model.push({ k: sw.k, n: null as any, ...data } as Row);
        } else if (op === 'delete') {
          const got = Number(await db.delete(table, w));
          const before = model.length; model = model.filter(r => !m(r));
          if (got !== before - model.length) fail(`delete affected ${got}, want ${before - model.length}`);
        } else if (op === 'increment' || op === 'decrement') {
          const by = int(1, 5);
          await db[op](table, { n: by }, w);
          for (const r of model) if (m(r)) r.n = (r.n ?? 0) + (op === 'increment' ? by : -by);
        } else if (op === 'tx' || op === 'tx-rollback') {
          const r = newRow();
          try {
            await db.transaction(async (tx: any) => {
              await tx.insert(table, r);
              await tx.update(table, { grp: 'c' }, { k: r.k });
              if (op === 'tx-rollback') throw new Error('rollback');
            });
          } catch (x: any) {
            if (x.message !== 'rollback') {
              if (/not support|unsupported/i.test(x.message)) { steps.push(`  (transactions unsupported: ${x.message})`); continue; }
              throw x;
            }
          }
          if (op === 'tx') model.push({ ...r, grp: 'c' });
        }
        for (let q = 0; q < 4; q++) await check();
      }
      // final full comparison
      const all = await db.select(table, {});
      if (JSON.stringify(bag(all)) !== JSON.stringify(bag(model))) fail(`final table\n got ${JSON.stringify(bag(all))}\nwant ${JSON.stringify(bag(model))}`);
    } finally {
      try { await db.delete(table, {}); } catch { /* best effort */ }
      const q = db.query ?? db.db?.query?.bind(db.db);
      try { await q?.(`DROP TABLE IF EXISTS ${adapter === 'mysql' ? `\`${table}\`` : `"${table}"`}`); } catch { /* not SQL */ }
      await db.close();
    }
  }, 300000);
  });
});
