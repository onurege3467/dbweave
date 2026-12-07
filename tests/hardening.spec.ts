import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { createDatabase, ZPackDatabase, IDatabase } from '../src';
import { stableKey } from '../src/core/cacheWrapper';
import { writeFileAtomic, writeFileAtomicSync } from '../src/core/fsutil';
import { color } from '../src/cli/utils/term';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbweave-hard-'));
let n = 0;
const tmp = (ext: string) => path.join(dir, `f${++n}.${ext}`);
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

type Kind = 'json' | 'toon' | 'zpack' | 'sqlite';
const FILE_ADAPTERS: Kind[] = ['json', 'toon', 'zpack', 'sqlite'];
const open = (adapter: Kind, file: string, extra: any = {}): IDatabase =>
  createDatabase({ adapter, config: { path: file, ...extra } } as any);

// ---------------------------------------------------------------- hook contract
describe.each(FILE_ADAPTERS)('hook contract: %s', (adapter) => {
  let db: IDatabase; let file: string;
  beforeEach(() => { file = tmp(adapter === 'sqlite' ? 'db' : adapter); db = open(adapter, file); });
  afterEach(async () => { await db.close(); });

  test('beforeInsert sees the data, afterInsert sees the stored row with _id', async () => {
    const seen: any[] = [];
    db.on('beforeInsert', (_t, d) => { seen.push(['b', { ...d }]); });
    db.on('afterInsert', (_t, d) => { seen.push(['a', { ...d }]); });
    const id = await db.insert('u', { name: 'a' });
    expect(seen[0]).toEqual(['b', { name: 'a' }]);
    expect(seen[1][0]).toBe('a');
    expect(Number(seen[1][1]._id)).toBe(Number(id));
    expect(seen[1][1].name).toBe('a');
  });

  test('async after hooks are awaited before the call resolves', async () => {
    let done = false;
    db.on('afterInsert', async () => { await new Promise(r => setTimeout(r, 30)); done = true; });
    await db.insert('u', { x: 1 });
    expect(done).toBe(true);
  });

  test.each(['afterUpdate', 'afterDelete'] as const)('%s is awaited and gets { affected }', async (hook) => {
    await db.insert('u', { x: 1 });
    let got: any; let done = false;
    db.on(hook, async (_t, d) => { await new Promise(r => setTimeout(r, 20)); got = d; done = true; });
    if (hook === 'afterUpdate') await db.update('u', { x: 2 }, { x: 1 });
    else await db.delete('u', { x: 1 });
    expect(done).toBe(true);
    expect(got).toEqual(expect.objectContaining({ affected: 1 }));
  });

  test('a throwing before hook stops the write', async () => {
    db.on('beforeInsert', () => { throw new Error('nope'); });
    await expect(db.insert('u', { x: 1 })).rejects.toThrow('nope');
    expect(await db.count('u')).toBe(0);
  });

  test('a throwing after hook rejects the call', async () => {
    db.on('afterInsert', () => { throw new Error('after'); });
    await expect(db.insert('u', { x: 1 })).rejects.toThrow('after');
  });

  test('set runs insert hooks when missing and update hooks when present', async () => {
    const calls: string[] = [];
    for (const h of ['beforeInsert', 'afterInsert', 'beforeUpdate', 'afterUpdate'] as const) db.on(h, () => { calls.push(h); });
    await db.set('u', { v: 1 }, { k: 'a' });
    expect(calls).toEqual(['beforeInsert', 'afterInsert']);
    calls.length = 0;
    await db.set('u', { v: 2 }, { k: 'a' });
    expect(calls).toEqual(['beforeUpdate', 'afterUpdate']);
    expect(await db.selectOne('u', { k: 'a' })).toEqual(expect.objectContaining({ k: 'a', v: 2 }));
  });

  test('bulkInsert calls afterInsert once per row with full rows', async () => {
    const rows: any[] = [];
    db.on('afterInsert', (_t, d) => { rows.push(d); });
    expect(await db.bulkInsert('u', [{ a: 1 }, { a: 2 }, { a: 3 }])).toBe(3);
    expect(rows.map(r => r.a)).toEqual([1, 2, 3]);
    for (const r of rows) expect(r._id).toBeDefined();
  });

  test('increment runs no hooks', async () => {
    await db.insert('u', { c: 1 });
    const calls: string[] = [];
    for (const h of ['beforeUpdate', 'afterUpdate'] as const) db.on(h, () => { calls.push(h); });
    await db.increment('u', { c: 5 }, { c: 1 });
    expect(calls).toEqual([]);
    expect(Number((await db.selectOne<any>('u'))!.c)).toBe(6);
  });
});

// ---------------------------------------------------------------- typed round trip on reopen
const VALUES: [string, any][] = [
  ['int', 42], ['negative', -7], ['float', 3.25], ['zero', 0], ['true', true], ['false', false],
  ['string', 'hello'], ['empty string', ''], ['unicode', 'çğüşöı 🚀 日本'], ['numeric text', '123'],
  ['array', [1, 'two', { three: 3 }]], ['object', { a: { b: { c: [1, 2] } } }], ['long text', 'x'.repeat(70_000)],
];
describe.each(['json', 'zpack'] as Kind[])('typed round trip after reopen: %s', (adapter) => {
  test.each(VALUES)('%s', async (_label, value) => {
    const file = tmp(adapter);
    let db = open(adapter, file);
    await db.insert('t', { v: value });
    await db.close();
    db = open(adapter, file);
    const row = await db.selectOne<any>('t');
    await db.close();
    expect(row.v).toEqual(value);
    expect(row).not.toHaveProperty('t');
  });
});

// ---------------------------------------------------------------- ZPack specifics
describe('ZPack adapter', () => {
  test.each([false, true])('compression=%s round trips and reopens with the other setting', async (c) => {
    const file = tmp('zpack');
    let db = open('zpack', file, { compression: c });
    await db.insert('t', { s: 'a'.repeat(5000) });
    await db.close();
    db = open('zpack', file, { compression: !c });
    expect((await db.selectOne<any>('t')).s).toHaveLength(5000);
    await db.insert('t', { s: 'b' });
    expect(await db.count('t')).toBe(2);
    await db.close();
  });

  test('compression shrinks a repetitive document', async () => {
    const a = tmp('zpack'), b = tmp('zpack');
    for (const [f, c] of [[a, false], [b, true]] as const) {
      const db = open('zpack', f, { compression: c });
      await db.insert('t', { s: 'z'.repeat(50_000) });
      await db.close();
    }
    expect(fs.statSync(b).size).toBeLessThan(fs.statSync(a).size / 10);
  });

  test('cache option does not turn on compression', async () => {
    const f = tmp('zpack');
    const db = open('zpack', f, { cache: { type: 'memory' } });
    await db.insert('t', { s: 'q'.repeat(1000) });
    await db.close();
    expect(fs.readFileSync(f).includes(Buffer.from('q'.repeat(1000)))).toBe(true);
  });

  test('keys and values over 255 bytes and documents over 64 KiB', async () => {
    const f = tmp('zpack');
    let db = open('zpack', f);
    const key = 'k'.repeat(300);
    await db.insert('t', { [key]: 'v'.repeat(300), big: 'B'.repeat(200_000) });
    await db.close();
    db = open('zpack', f);
    const row = await db.selectOne<any>('t');
    await db.close();
    expect(row[key]).toHaveLength(300);
    expect(row.big).toHaveLength(200_000);
  });

  test('update rewrites in place: one live document per row', async () => {
    const f = tmp('zpack');
    let db = open('zpack', f);
    await db.insert('t', { v: 1 });
    for (let i = 0; i < 20; i++) await db.update('t', { v: i + 2 }, {});
    await db.close();
    const raw = new ZPackDatabase(f); await raw.open();
    expect(raw.keys()).toHaveLength(1);
    await raw.close();
    db = open('zpack', f);
    expect(await db.select('t')).toEqual([{ _id: 1, v: 21 }]);
    await db.close();
  });

  test('vacuum shrinks the file and keeps rows', async () => {
    const f = tmp('zpack');
    const db: any = open('zpack', f);
    for (let i = 0; i < 50; i++) await db.insert('t', { i, pad: 'p'.repeat(200) });
    await db.delete('t', { i: { $lt: 40 } });
    const before = fs.statSync(f).size;
    await db.vacuum();
    expect(fs.statSync(f).size).toBeLessThan(before);
    expect(await db.count('t')).toBe(10);
    await db.close();
  });

  test('ids keep increasing after delete and reopen', async () => {
    const f = tmp('zpack');
    let db = open('zpack', f);
    await db.insert('t', { a: 1 }); const id2 = await db.insert('t', { a: 2 });
    await db.delete('t', { a: 2 });
    await db.close();
    db = open('zpack', f);
    const id3 = await db.insert('t', { a: 3 });
    await db.close();
    expect(Number(id3)).toBeGreaterThanOrEqual(Number(id2));
  });

  test('indexFields lookups match a full scan', async () => {
    const f = tmp('zpack');
    const db = open('zpack', f, { indexFields: { u: ['role'] } });
    await db.bulkInsert('u', Array.from({ length: 60 }, (_, i) => ({ role: ['a', 'b', 'c'][i % 3], i })));
    await db.update('u', { role: 'b' }, { i: 0 });
    expect(await db.count('u', { role: 'a' })).toBe(19);
    expect(await db.count('u', { role: 'b' })).toBe(21);
    await db.close();
  });

  test('increment rejects a non-finite result', async () => {
    const db = open('zpack', tmp('zpack'));
    await db.insert('t', { n: 1 });
    await expect(db.increment('t', { n: Infinity }, {})).rejects.toThrow(/finite/);
    await db.close();
  });

  test('select returns copies', async () => {
    const db = open('zpack', tmp('zpack'));
    await db.insert('t', { o: { a: 1 } });
    const r = await db.selectOne<any>('t'); r.o.a = 99;
    expect((await db.selectOne<any>('t')).o.a).toBe(1);
    await db.close();
  });
});

describe('ZPackDatabase (format v2)', () => {
  test('new files start with the ZPK2 header', async () => {
    const f = tmp('zpack'); const z = new ZPackDatabase(f); await z.open(); await z.close();
    const b = fs.readFileSync(f);
    expect(b.subarray(0, 4).toString()).toBe('ZPK2');
    expect(b[4]).toBe(2);
    expect(z.format).toBe(2);
  });

  test('a torn record at the end is cut off on open', async () => {
    const f = tmp('zpack'); let z = new ZPackDatabase(f); await z.open();
    await z.insert({ a: 1 }); await z.insert({ b: 2 });
    await (z as any).fd.close(); // crash without footer
    const size = fs.statSync(f).size;
    fs.truncateSync(f, size - 3);
    z = new ZPackDatabase(f); await z.open();
    expect(z.keys()).toEqual([1]);
    expect(await z.get(1)).toEqual({ a: 1 });
    await z.close();
  });

  test('without a footer the index is rebuilt by scanning, tombstones included', async () => {
    const f = tmp('zpack'); let z = new ZPackDatabase(f); await z.open();
    await z.insert({ a: 1 }); await z.insert({ a: 2 }); await z.delete(1);
    await (z as any).fd.close();
    z = new ZPackDatabase(f); await z.open();
    expect(z.keys()).toEqual([2]);
    expect(await z.get(1)).toBeNull();
    await z.close();
  });

  test('footer is loaded on reopen', async () => {
    const f = tmp('zpack'); let z = new ZPackDatabase(f); await z.open();
    const ids = await z.insertBatch([{ a: 1 }, { a: 2 }, { a: 3 }]);
    await z.close();
    z = new ZPackDatabase(f);
    const scan = jest.spyOn(z as any, '_scanV2');
    await z.open();
    expect(scan).not.toHaveBeenCalled();
    expect(z.keys().sort()).toEqual(ids);
    expect(await z.get(ids[2])).toEqual({ a: 3 });
    await z.close();
  });

  test.each([0, -1, 1.5, 0xffffffff])('document id %p is rejected', async (id) => {
    const z = new ZPackDatabase(tmp('zpack')); await z.open();
    await expect(z.insert({ a: 1 }, id)).rejects.toThrow(/range/);
    await z.close();
  });

  test.each([null, [], 'x', 5])('non-object document %p is rejected', async (doc) => {
    const z = new ZPackDatabase(tmp('zpack')); await z.open();
    await expect(z.insert(doc as any)).rejects.toThrow(/plain object/);
    await z.close();
  });

  test('an unknown format version is refused', async () => {
    const f = tmp('zpack');
    fs.writeFileSync(f, Buffer.from([0x5a, 0x50, 0x4b, 0x32, 9, 0, 0, 0]));
    await expect(new ZPackDatabase(f).open()).rejects.toThrow(/version 9/);
  });

  test('a failed write does not jam the queue', async () => {
    const z = new ZPackDatabase(tmp('zpack')); await z.open();
    const w = jest.spyOn((z as any).fd, 'write').mockRejectedValueOnce(new Error('disk full'));
    await expect(z.insert({ a: 1 })).rejects.toThrow('disk full');
    w.mockRestore();
    expect(await z.insert({ ok: true })).toBe(1);
    expect(await z.get(1)).toEqual({ ok: true });
    await z.close();
  });

  test('close propagates errors', async () => {
    const z = new ZPackDatabase(tmp('zpack')); await z.open();
    await (z as any).fd.close(); // the handle is gone: writing the footer must fail loudly
    await expect(z.close()).rejects.toThrow();
  });

  test('operations after close throw', async () => {
    const z = new ZPackDatabase(tmp('zpack')); await z.open(); await z.close();
    await expect(z.insert({ a: 1 })).rejects.toThrow(/closed/);
  });

  test('transaction rollback restores the file', async () => {
    const f = tmp('zpack'); const z = new ZPackDatabase(f); await z.open();
    await z.insert({ a: 1 });
    const snap = await z.begin();
    await z.insert({ a: 2 });
    await z.rollback(snap);
    expect(z.keys()).toEqual([1]);
    expect(fs.existsSync(f + '.tx')).toBe(false);
    await z.close();
  });
});

describe('ZPack legacy v1 files', () => {
  /** Builds a v1 record: u16 size, u32 id, fields (u8 klen, key, u8 vlen, value). */
  const v1 = (id: number, fields: Record<string, string> | null) => {
    const parts = fields ? Object.entries(fields).map(([k, v]) => {
      const kb = Buffer.from(k), vb = Buffer.from(v);
      return Buffer.concat([Buffer.from([kb.length]), kb, Buffer.from([vb.length]), vb]);
    }) : [];
    const body = Buffer.concat(parts);
    const h = Buffer.alloc(6); h.writeUInt16LE(4 + body.length, 0); h.writeUInt32LE(id, 2);
    return Buffer.concat([h, body]);
  };
  const legacy = () => {
    const f = tmp('zpack');
    fs.writeFileSync(f, Buffer.concat([
      v1(1, { t: 'u', _id: '1', name: 'ann', age: '30' }),
      v1(2, { t: 'u', _id: '2', name: 'bob', age: '40' }),
      v1(2, null), // tombstone
      v1(3, { t: 'u', _id: '3', name: 'cem', age: '50' }),
    ]));
    return f;
  };

  test('rows of a legacy file are read as text', async () => {
    const db: any = open('zpack', legacy());
    expect(await db.format()).toBe(1);
    expect(await db.select('u', {}, { orderBy: { _id: 'asc' } })).toEqual([
      { _id: 1, name: 'ann', age: '30' }, { _id: 3, name: 'cem', age: '50' },
    ]);
    await db.close();
  });

  test('appending to a legacy file keeps it v1 and readable', async () => {
    const f = legacy();
    let db: any = open('zpack', f);
    await db.insert('u', { name: 'dan', age: 60 });
    await db.update('u', { age: 31 }, { name: 'ann' });
    await db.close();
    db = open('zpack', f);
    expect(await db.format()).toBe(1);
    expect((await db.selectOne('u', { name: 'dan' })).age).toBe('60');
    expect((await db.selectOne('u', { name: 'ann' })).age).toBe('31');
    await db.close();
  });

  test('legacy limits are checked instead of corrupting the file', async () => {
    const db: any = open('zpack', legacy());
    await expect(db.insert('u', { name: 'x'.repeat(300) })).rejects.toThrow(/255 bytes/);
    expect(await db.count('u')).toBe(2);
    await db.close();
  });

  test('vacuum upgrades a legacy file to v2', async () => {
    const f = legacy();
    let db: any = open('zpack', f);
    await db.vacuum();
    expect(await db.format()).toBe(2);
    await db.insert('u', { name: 'x'.repeat(300), n: 7 });
    await db.close();
    expect(fs.readFileSync(f).subarray(0, 4).toString()).toBe('ZPK2');
    db = open('zpack', f);
    expect(await db.count('u')).toBe(3);
    expect((await db.selectOne('u', { n: 7 })).name).toHaveLength(300);
    expect((await db.selectOne('u', { name: 'ann' })).age).toBe('30');
    await db.close();
  });

  test('legacy deflated records are still read', async () => {
    const f = tmp('zpack');
    const z = zlib.deflateSync(Buffer.from(JSON.stringify({ t: 'u', _id: '1', name: 'zed' })));
    const h = Buffer.alloc(6); h.writeUInt16LE(4 + z.length, 0); h.writeUInt32LE(1, 2);
    fs.writeFileSync(f, Buffer.concat([h, z]));
    const db = open('zpack', f);
    expect(await db.select('u')).toEqual([{ _id: 1, name: 'zed' }]);
    await db.close();
  });
});

// ---------------------------------------------------------------- JSON / TOON durability
describe.each(['json', 'toon'] as Kind[])('%s durability', (adapter) => {
  test.each([
    ['broken syntax', '{"u": [ {"_id": 1,'],
    ['wrong shape', adapter === 'json' ? '[1,2,3]' : 'u: 5'],
  ])('a corrupt file (%s) is reported and never overwritten', async (_l, content) => {
    const f = tmp(adapter);
    fs.writeFileSync(f, content);
    const db = open(adapter, f);
    await expect(db.select('u')).rejects.toThrow();
    await expect(db.insert('u', { a: 1 })).rejects.toThrow();
    await db.close().catch(() => {});
    expect(fs.readFileSync(f, 'utf8')).toBe(content);
  });

  test('an empty file starts an empty database', async () => {
    const f = tmp(adapter); fs.writeFileSync(f, '');
    const db = open(adapter, f);
    expect(await db.select('u')).toEqual([]);
    await db.insert('u', { a: 1 });
    await db.close();
    const again = open(adapter, f);
    expect(await again.count('u')).toBe(1);
    await again.close();
  });

  test('a missing file starts an empty database', async () => {
    const db = open(adapter, tmp(adapter));
    expect(await db.count('u')).toBe(0);
    await db.close();
  });

  test('saves leave no temp files behind', async () => {
    const f = tmp(adapter);
    const db = open(adapter, f);
    for (let i = 0; i < 10; i++) await db.insert('u', { i });
    await db.close();
    expect(fs.readdirSync(path.dirname(f)).filter(x => x.startsWith(path.basename(f)) && x.endsWith('.tmp'))).toEqual([]);
  });

  test('data survives close and reopen', async () => {
    const f = tmp(adapter);
    let db = open(adapter, f);
    await db.bulkInsert('u', [{ n: 'a', v: 1 }, { n: 'b', v: 2 }]);
    await db.update('u', { v: 9 }, { n: 'a' });
    await db.delete('u', { n: 'b' });
    await db.close();
    db = open(adapter, f);
    expect(await db.select('u')).toEqual([expect.objectContaining({ n: 'a', v: 9 })]);
    await db.close();
  });
});

// ---------------------------------------------------------------- atomic writes
describe('writeFileAtomic', () => {
  test('async: replaces content, no temp left', async () => {
    const f = tmp('txt'); fs.writeFileSync(f, 'old');
    await writeFileAtomic(f, 'new');
    expect(fs.readFileSync(f, 'utf8')).toBe('new');
    expect(fs.existsSync(`${f}.${process.pid}.tmp`)).toBe(false);
  });
  test('sync: replaces content, no temp left', () => {
    const f = tmp('txt');
    writeFileAtomicSync(f, 'abc');
    expect(fs.readFileSync(f, 'utf8')).toBe('abc');
    expect(fs.existsSync(`${f}.${process.pid}.tmp`)).toBe(false);
  });
  test('failure keeps the old file and removes the temp', async () => {
    const d = path.join(dir, 'asdir'); fs.mkdirSync(d); // renaming a file over a directory fails
    await expect(writeFileAtomic(d, 'x')).rejects.toThrow();
    expect(fs.statSync(d).isDirectory()).toBe(true);
    expect(fs.existsSync(`${d}.${process.pid}.tmp`)).toBe(false);
  });
});

// ---------------------------------------------------------------- cache keys and invalidation
describe('stableKey', () => {
  test.each([
    [{ a: 1, b: 2 }, { b: 2, a: 1 }],
    [{ a: { $in: [1, 2] }, b: { $gt: 3 } }, { b: { $gt: 3 }, a: { $in: [1, 2] } }],
    [{ a: { $gt: 1, $lt: 5 } }, { a: { $lt: 5, $gt: 1 } }],
    [{ $or: [{ a: 1, b: 2 }] }, { $or: [{ b: 2, a: 1 }] }],
  ])('same key regardless of key order (%#)', (a, b) => expect(stableKey(a)).toBe(stableKey(b)));
  test.each([
    [{ a: 1 }, { a: '1' }], [[1, 2], [2, 1]], [{ a: null }, {}], [{ a: { b: 1 } }, { a: { b: 2 } }],
    // embedded-document literals compare in key order on MongoDB
    [{ x: { p: 1, q: 2 } }, { x: { q: 2, p: 1 } }], [{ x: [{ a: 1, b: 2 }] }, { x: [{ b: 2, a: 1 }] }],
  ])('different values give different keys (%#)', (a, b) => expect(stableKey(a)).not.toBe(stableKey(b)));
  test('options keep their order (orderBy priority)', () => {
    expect(stableKey({ orderBy: { a: 'asc', b: 'asc' } }, false)).not.toBe(stableKey({ orderBy: { b: 'asc', a: 'asc' } }, false));
  });
  test('primitives and null', () => {
    expect(stableKey(null)).toBe(stableKey(null));
    expect(stableKey(1)).not.toBe(stableKey('1'));
  });
});

describe('memory cache wrapper', () => {
  const cached = () => open('json', tmp('json'), { cache: { type: 'memory' } });

  test('reads are cached and every write invalidates', async () => {
    const db = cached();
    await db.insert('u', { a: 1 });
    expect(await db.count('u')).toBe(1);
    expect(await db.select('u', { a: 1 })).toHaveLength(1);
    await db.insert('u', { a: 1 });
    expect(await db.select('u', { a: 1 })).toHaveLength(2);
    await db.update('u', { a: 2 }, { a: 1 });
    expect(await db.select('u', { a: 1 })).toHaveLength(0);
    await db.increment('u', { a: 1 }, {});
    expect(await db.select('u', { a: 3 })).toHaveLength(2);
    await db.delete('u', {});
    expect(await db.select('u')).toEqual([]);
    await db.close();
  });

  test('nested key order hits the same cache entry', async () => {
    const db = cached();
    await db.insert('u', { a: 1, b: 2 });
    const r1 = await db.select('u', { a: 1, b: 2 });
    const r2 = await db.select('u', { b: 2, a: 1 });
    expect(r2).toEqual(r1);
    await db.close();
  });

  test('caching one table does not leak into another', async () => {
    const db = cached();
    await db.insert('a', { v: 1 });
    await db.insert('b', { v: 2 });
    expect(await db.select('a')).toEqual([expect.objectContaining({ v: 1 })]);
    expect(await db.select('b')).toEqual([expect.objectContaining({ v: 2 })]);
    await db.close();
  });
});

// ---------------------------------------------------------------- query parity across file adapters
describe('query parity across file adapters', () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({ i, g: ['x', 'y', 'z'][i % 3], s: `n${i}` }));
  const queries: [string, any, any?][] = [
    ['eq', { g: 'x' }, null], ['gt', { i: { $gt: 30 } }, null], ['lte', { i: { $lte: 3 } }, null], ['in', { g: { $in: ['y', 'z'] } }, null],
    ['ne', { g: { $ne: 'x' } }, null], ['and', { g: 'y', i: { $gte: 20 } }, null], ['like', { s: { $like: 'n1%' } }, null],
    ['order+limit', {}, { orderBy: { i: 'desc' }, limit: 5 }], ['offset', {}, { orderBy: { i: 'asc' }, limit: 3, offset: 10 }],
  ];
  const dbs: Record<string, IDatabase> = {};
  beforeAll(async () => {
    for (const a of FILE_ADAPTERS) { dbs[a] = open(a, tmp(a === 'sqlite' ? 'db' : a)); await dbs[a].bulkInsert('r', rows); }
  });
  afterAll(async () => { for (const d of Object.values(dbs)) await d.close(); });

  test.each(queries)('%s', async (_l, where, options) => {
    const strip = (r: any[]) => r.map(({ _id, ...x }) => x);
    const results = await Promise.all(FILE_ADAPTERS.map(a => dbs[a].select('r', where, options)));
    const expected = strip(results[0]);
    const sort = (r: any[]) => options?.orderBy ? r : [...r].sort((a, b) => a.i - b.i);
    for (const r of results) expect(sort(strip(r))).toEqual(sort(expected));
    expect(await Promise.all(FILE_ADAPTERS.map(a => dbs[a].count('r', where)))).toEqual(FILE_ADAPTERS.map(() => options ? 40 : expected.length));
  });
});

// ---------------------------------------------------------------- CLI terminal helpers
describe('term color', () => {
  test('chains return plain text when colors are off', () => {
    expect(color.red.bold('hi')).toMatch(/hi/);
    expect(typeof color.green).toBe('function');
    expect(color.cyan(123)).toMatch(/123/);
  });
});

// ---------------------------------------------------------------- review regressions
describe('ZPack review regressions', () => {
  const v1rec = (id: number, fields: Record<string, string> | null) => {
    const body = Buffer.concat(fields ? Object.entries(fields).map(([k, v]) => Buffer.concat([Buffer.from([Buffer.byteLength(k)]), Buffer.from(k), Buffer.from([Buffer.byteLength(v)]), Buffer.from(v)])) : []);
    const h = Buffer.alloc(6); h.writeUInt16LE(4 + body.length, 0); h.writeUInt32LE(id, 2);
    return Buffer.concat([h, body]);
  };

  test('a write queued behind vacuum is encoded for the upgraded file', async () => {
    const f = tmp('zpack');
    fs.writeFileSync(f, v1rec(1, { a: '1' }));
    const z = new ZPackDatabase(f); await z.open();
    expect(z.format).toBe(1);
    const v = z.vacuum();
    const id = z.insert({ n: 'x'.repeat(300) }); // too long for v1: must be encoded as v2
    await v; await id;
    expect(z.format).toBe(2);
    await z.close();
    const r = new ZPackDatabase(f); await r.open();
    expect(await r.get(await id)).toEqual({ n: 'x'.repeat(300) });
    await r.close();
  });

  test('ids taken after a queued rollback are not reused', async () => {
    const z = new ZPackDatabase(tmp('zpack')); await z.open();
    const snap = await z.begin();
    await z.insert({ tx: 1 });
    const rb = z.rollback(snap);
    const a = z.insert({ a: 1 });
    await rb;
    const b = await z.insert({ b: 1 });
    expect(await a).not.toBe(b);
    expect(await z.get(await a)).toEqual({ a: 1 });
    expect(await z.get(b)).toEqual({ b: 1 });
    await z.close();
  });

  test('vacuum never deletes an existing <file>.vacuum', async () => {
    const f = tmp('zpack');
    fs.writeFileSync(f + '.vacuum', 'precious');
    const db: any = open('zpack', f);
    await db.insert('t', { a: 1 });
    await db.vacuum();
    expect(fs.readFileSync(f + '.vacuum', 'utf8')).toBe('precious');
    expect(fs.readdirSync(dir).filter(x => x.startsWith(path.basename(f)) && x.endsWith('.vacuum'))).toEqual([path.basename(f) + '.vacuum']);
    await db.close();
  });

  test('upgrade keeps only the current version of a row updated by 1.0', async () => {
    const f = tmp('zpack');
    // 1.0 update: a second live document for the same row, the first never deleted
    fs.writeFileSync(f, Buffer.concat([v1rec(1, { t: 'u', _id: '1', v: 'old' }), v1rec(2, { t: 'u', _id: '1', v: 'new' })]));
    let db: any = open('zpack', f);
    expect((await db.selectOne('u')).v).toBe('new');
    await db.vacuum();
    await db.close();
    const raw = new ZPackDatabase(f); await raw.open();
    expect(raw.keys()).toHaveLength(1);
    await raw.close();
    db = open('zpack', f);
    await db.delete('u', {});
    await db.close();
    db = open('zpack', f);
    expect(await db.count('u')).toBe(0);
    await db.close();
  });

  test('a failed initialization releases the file and reports the error', async () => {
    const f = tmp('zpack');
    const bad = Buffer.from('{not json');
    const body = Buffer.concat([Buffer.from([0]), bad]);
    const h = Buffer.alloc(8); h.writeUInt32LE(body.length, 0); h.writeUInt32LE(1, 4);
    fs.writeFileSync(f, Buffer.concat([Buffer.from('ZPK2'), Buffer.from([2, 0, 0, 0]), h, body]));
    const db = open('zpack', f);
    await expect(db.select('t')).rejects.toThrow();
    await expect(db.close()).resolves.toBeUndefined();
    expect(fs.statSync(f).size).toBe(8 + 8 + body.length); // nothing written
  });

  test('object values are not indexed and still found by a scan', async () => {
    const f = tmp('zpack');
    let db = open('zpack', f, { indexFields: { u: ['p'] } });
    await db.insert('u', { p: { toString: 'x' } });
    await db.insert('u', { p: 'plain' });
    expect(await db.count('u', { p: 'plain' })).toBe(1);
    await db.close();
    db = open('zpack', f, { indexFields: { u: ['p'] } });
    expect(await db.count('u')).toBe(2);
    await db.close();
  });

  test('autoFlush: a failing footer does not fail the saved write', async () => {
    const f = tmp('zpack');
    const z = new ZPackDatabase(f, { autoFlush: true }); await z.open();
    const spy = jest.spyOn(z as any, '_writeFooter').mockRejectedValueOnce(new Error('footer'));
    const id = await z.insert({ a: 1 });
    spy.mockRestore();
    await z.close();
    const r = new ZPackDatabase(f); await r.open();
    expect(await r.get(id)).toEqual({ a: 1 });
    await r.close();
  });

  test('short writes are continued', async () => {
    const f = tmp('zpack');
    const z = new ZPackDatabase(f); await z.open();
    const fd = (z as any).fd; const real = fd.write.bind(fd);
    const w = jest.spyOn(fd, 'write').mockImplementation((b: any, off: any, len: any, pos: any) => real(b, off, Math.max(1, Math.floor(len / 2)), pos));
    await z.insert({ s: 'y'.repeat(1000) });
    w.mockRestore();
    await z.close();
    const r = new ZPackDatabase(f); await r.open();
    expect(await r.get(1)).toEqual({ s: 'y'.repeat(1000) });
    await r.close();
  });
});

describe('cache invalidation when a write rejects after saving', () => {
  test.each(['json', 'zpack'] as Kind[])('%s: set with a throwing afterInsert hook', async (adapter) => {
    const db = open(adapter, tmp(adapter), { cache: { type: 'memory' } });
    expect(await db.select('u')).toEqual([]);
    db.on('afterInsert', () => { throw new Error('hook'); });
    await expect(db.set('u', { v: 1 }, { k: 'a' })).rejects.toThrow('hook');
    expect(await db.select('u')).toHaveLength(1);
    await db.close();
  });
});

describe('JSON close keeps the exit retry when the save fails', () => {
  test('listener stays registered while dirty', async () => {
    const db: any = open('json', tmp('json'));
    await db.insert('u', { a: 1 });
    const before = process.listenerCount('exit');
    const spy = jest.spyOn(db, '_saveNow').mockImplementation(async () => { /* save failed: stays dirty */ });
    db.isDirty = true;
    await expect(db.close()).rejects.toThrow(/could not save/);
    expect(process.listenerCount('exit')).toBe(before);
    spy.mockRestore();
    await db.close();
    expect(process.listenerCount('exit')).toBe(before - 1);
  });
});

// ---------------------------------------------------------------- second review round
describe('review round 2', () => {
  test('stableKey: $eq operands and orderBy keep their key order', () => {
    expect(stableKey({ a: { $eq: { x: 1, y: 2 } } })).not.toBe(stableKey({ a: { $eq: { y: 2, x: 1 } } }));
    expect(stableKey({ a: { $in: [{ x: 1, y: 2 }] } })).not.toBe(stableKey({ a: { $in: [{ y: 2, x: 1 }] } }));
    expect(stableKey({ a: { $gt: 1, $lt: 5 } })).toBe(stableKey({ a: { $lt: 5, $gt: 1 } }));
    expect(stableKey({ orderBy: { a: 'asc', b: 'desc' } }, 'lit')).not.toBe(stableKey({ orderBy: { b: 'desc', a: 'asc' } }, 'lit'));
  });

  test('ZPack: concurrent set() for one key inserts once', async () => {
    const db = open('zpack', tmp('zpack'));
    await Promise.all(Array.from({ length: 10 }, (_, i) => db.set('u', { v: i }, { k: 'same' })));
    expect(await db.count('u', { k: 'same' })).toBe(1);
    await db.close();
  });

  test('ZPack: indexed field with array values still matches like a scan', async () => {
    const plain = open('zpack', tmp('zpack'));
    const indexed = open('zpack', tmp('zpack'), { indexFields: { u: ['tags'] } });
    for (const d of [plain, indexed]) {
      await d.insert('u', { tags: ['a', 'b'] });
      await d.insert('u', { tags: 'a' });
    }
    for (const q of ['a', 'a,b']) expect(await indexed.count('u', { tags: q })).toBe(await plain.count('u', { tags: q }));
    await plain.close(); await indexed.close();
  });

  test('ZPack: vacuum refuses a file that is not a valid ZPack file', async () => {
    const f = tmp('zpack');
    const junk = Buffer.from('this is not a zpack database, just some text '.repeat(5));
    fs.writeFileSync(f, junk);
    let db: any = open('zpack', f);
    await expect(db.vacuum()).rejects.toThrow(/not a valid ZPack/);
    await expect(db.insert('u', { a: 1 })).rejects.toThrow(/read-only/);
    await db.close();
    expect(fs.readFileSync(f).equals(junk)).toBe(true); // close appended nothing
    db = open('zpack', f); // reopening must not make it acceptable
    await expect(db.vacuum()).rejects.toThrow(/not a valid ZPack/);
    await db.close();
    expect(fs.readFileSync(f).equals(junk)).toBe(true);
  });

  test('ZPack: legacy upgrade keeps raw (non-row) documents', async () => {
    const f = tmp('zpack');
    const rec = (id: number, fields: Record<string, string>) => {
      const body = Buffer.concat(Object.entries(fields).flatMap(([k, v]) => [Buffer.from([k.length]), Buffer.from(k), Buffer.from([v.length]), Buffer.from(v)]));
      const h = Buffer.alloc(6); h.writeUInt16LE(4 + body.length, 0); h.writeUInt32LE(id, 2);
      return Buffer.concat([h, body]);
    };
    fs.writeFileSync(f, Buffer.concat([rec(1, { t: 'u', _id: '1', v: 'row' }), rec(2, { note: 'raw document' })]));
    const db: any = open('zpack', f);
    await db.vacuum();
    await db.close();
    const z = new ZPackDatabase(f); await z.open();
    expect(await z.get(2)).toEqual({ note: 'raw document' });
    expect(await z.get(1)).toEqual({ t: 'u', i: 1, d: { v: 'row' } });
    await z.close();
  });

  test('stableKey: class instances do not collide', () => {
    expect(stableKey({ a: new URL('https://a.test/') })).not.toBe(stableKey({ a: new URL('https://b.test/') }));
    expect(stableKey({ a: new Number(1) })).not.toBe(stableKey({ a: new Number(2) }));
  });

  test('ZPack: a legacy file with an older footer in the middle still scans', async () => {
    const f = tmp('zpack');
    const rec = (id: number, v: string) => {
      const k = Buffer.from('t'), vb = Buffer.from('u'), k2 = Buffer.from('_id'), v2 = Buffer.from(String(id)), k3 = Buffer.from('v'), v3 = Buffer.from(v);
      const body = Buffer.concat([k, vb, k2, v2, k3, v3].reduce<Buffer[]>((acc, b, i) => (i % 2 === 0 ? acc.push(Buffer.from([b.length]), b) : acc.push(Buffer.from([b.length]), b), acc), []));
      const h = Buffer.alloc(6); h.writeUInt16LE(4 + body.length, 0); h.writeUInt32LE(id, 2);
      return Buffer.concat([h, body]);
    };
    const footer = Buffer.alloc(9 + 4); footer.write('ZPCK', 0, 'latin1'); footer.writeUInt8(1, 4); footer.writeUInt32LE(0, 5); footer.writeUInt32LE(9, 9);
    fs.writeFileSync(f, Buffer.concat([rec(1, 'a'), footer, rec(2, 'b')]));
    const db: any = open('zpack', f);
    expect((await db.select('u', {}, { orderBy: { _id: 'asc' } })).map((r: any) => r.v)).toEqual(['a', 'b']);
    await db.vacuum();
    expect(await db.count('u')).toBe(2);
    await db.close();
  });

  test('matcher never throws on objects with a non-callable toString', async () => {
    const db = open('json', tmp('json'));
    await db.insert('u', { p: { toString: 'x' } });
    expect(await db.count('u', { p: 'x' })).toBe(0);
    await db.close();
  });
});
