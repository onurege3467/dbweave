// Regression tests for review findings that had a fix but no test of their own.
// Each test names the finding it guards; it fails if that fix is reverted.
import dotenv from 'dotenv';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createDatabase, ZPackDatabase } from '../src';
import * as fsutil from '../src/core/fsutil';
import { zpackCommand } from '../src/cli/commands/zpack';
dotenv.config({ path: process.env.DOTENV_PATH || '.env' });

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dbweave-rr-'));
const e = process.env;

/** A legacy (v1) ZPack record: u16 length, u32 id, then 1-byte-length key/value pairs. */
function v1Record(id: number, pairs: [Buffer | string, Buffer | string][]): Buffer {
  const body = Buffer.concat(pairs.flatMap(([k, v]) => {
    const kb = Buffer.from(k as any), vb = Buffer.from(v as any);
    return [Buffer.from([kb.length]), kb, Buffer.from([vb.length]), vb];
  }));
  const h = Buffer.alloc(6); h.writeUInt16LE(4 + body.length, 0); h.writeUInt32LE(id, 2);
  return Buffer.concat([h, body]);
}

describe.each(['json', 'toon'])('%s: a write accepted during close() (PR #4: "Shutdown can drop a write accepted during close()")', (adapter) => {
  test('is saved, and close() resolves', async () => {
    const f = path.join(dir(), `db.${adapter}`);
    const db: any = createDatabase({ adapter, config: { path: f } } as any);
    await db.insert('t', { a: 1 });
    const closing = db.close();
    const write = db.insert('t', { a: 2 }); // accepted while the final save runs
    await expect(closing).resolves.toBeUndefined();
    await write;
    const again: any = createDatabase({ adapter, config: { path: f } } as any);
    expect((await again.select('t')).map((r: any) => r.a).sort()).toEqual([1, 2]);
    await again.close();
  });
  test('waits for a newer snapshot queued by a debounce during the first save', async () => {
    const f = path.join(dir(), `db.${adapter}`);
    const db: any = createDatabase({ adapter, config: { path: f } } as any);
    const atomic = fsutil.writeFileAtomic;
    let releaseFirst!: () => void, releaseSecond!: () => void, startSecond!: () => void;
    const first = new Promise<void>(r => { releaseFirst = r; });
    const second = new Promise<void>(r => { releaseSecond = r; });
    const secondStarted = new Promise<void>(r => { startSecond = r; });
    const writes = jest.spyOn(fsutil, 'writeFileAtomic')
      .mockImplementationOnce(async (...args) => { await first; await atomic(...args); })
      .mockImplementationOnce(async (...args) => { startSecond(); await second; await atomic(...args); });

    await db.insert('t', { a: 1 });
    const closing = db.close();
    let closed = false;
    const completed = closing.then(() => { closed = true; });
    try {
      await db.insert('t', { a: 2 });
      const queued = db._saveNow(); // the action the debounce timer takes
      releaseFirst();
      await secondStarted;
      await new Promise(r => setImmediate(r));
      expect(closed).toBe(false);
      releaseSecond();
      await queued;
      await completed;
      const again = createDatabase({ adapter, config: { path: f } } as any);
      expect((await again.select('t')).map(r => r.a).sort()).toEqual([1, 2]);
      await again.close();
    } finally {
      releaseFirst();
      releaseSecond();
      await completed;
      writes.mockRestore();
    }
  });

});

describe('ZPack (PR #4 review)', () => {
  test('CLI vacuum -c keeps the file compressed ("Preserve compression during CLI compaction")', async () => {
    const f = path.join(dir(), 'c.zpack');
    const big = 'x'.repeat(20000);
    const db: any = createDatabase({ adapter: 'zpack', config: { path: f, compression: true } } as any);
    await db.insert('t', { big });
    await db.update('t', { big: big + 'y' }, { _id: 1 }); // garbage for vacuum to drop
    await db.close();
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try { await zpackCommand.parseAsync(['vacuum', f, '-c'], { from: 'user' }); } finally { log.mockRestore(); }
    expect(fs.statSync(f).size).toBeLessThan(2000); // 20 KB of 'x' deflates to a few hundred bytes
    const again: any = createDatabase({ adapter: 'zpack', config: { path: f, compression: true } } as any);
    expect((await again.selectOne('t', { _id: 1 })).big).toBe(big + 'y');
    await again.close();
  });

  test('legacy file + autoFlush: a failing footer keeps the write and the adapter consistent ("Keep adapter state consistent after a legacy footer failure")', async () => {
    const f = path.join(dir(), 'legacy.zpack');
    fs.writeFileSync(f, v1Record(1, [['t', 'u'], ['_id', '1'], ['v', 'a']]));
    const db: any = createDatabase({ adapter: 'zpack', config: { path: f, autoFlush: true } } as any);
    await db.count('u'); // loaded
    const spy = jest.spyOn((db as any).db, '_writeFooter').mockRejectedValueOnce(new Error('footer'));
    await expect(db.insert('u', { v: 'b' })).resolves.toBe(2);
    spy.mockRestore();
    expect(await db.count('u')).toBe(2);
    expect((await db.selectOne('u', { v: 'b' }))?._id).toBe(2);
    await db.close();
    const again: any = createDatabase({ adapter: 'zpack', config: { path: f } } as any);
    expect(await again.count('u')).toBe(2);
    await again.close();
  });

  test('a v1 record that merely starts with "ZPCK" is parsed as a record ("Validate an embedded footer before skipping it")', async () => {
    // length bytes 'ZP' (0x505A) and id bytes 'C','K',1,1: the first 9 bytes read as a ZPCK v1 footer
    // header with count 1, whose trailing size field (bytes 21..24) is record data, not 21
    const len = 0x505a, body = len - 4;
    const pairs: [string, string][] = [['', ''], ['', '']];
    let used = 4;
    for (let i = 0; body - used > 259; i++) {
      const size = Math.min(255, body - used - 8); // two pairs each need four overhead bytes
      pairs.push([String(i).padStart(2, '0'), 'x'.repeat(size)]);
      used += size + 4;
    }
    const rest = body - used; // one last pair ('zz' + value) fills it exactly
    expect(rest - 4).toBeLessThanOrEqual(255);
    pairs.push(['zz', 'y'.repeat(rest - 4)]);
    const rec = v1Record(0x01014b43, pairs);
    expect(rec.length).toBe(len + 2);
    expect(rec.toString('latin1', 0, 4)).toBe('ZPCK');
    const f = path.join(dir(), 'fake-footer.zpack');
    fs.writeFileSync(f, Buffer.concat([rec, v1Record(2, [['t', 'u'], ['_id', '1'], ['v', 'a']])]));
    const z = new ZPackDatabase(f); await z.open();
    expect(z.keys().sort()).toEqual([2, 0x01014b43].sort());
    expect((await z.get(0x01014b43))?.zz).toBe('y'.repeat(rest - 4));
    await z.close();
    const db: any = createDatabase({ adapter: 'zpack', config: { path: f } } as any);
    await expect(db.vacuum()).resolves.toBeUndefined(); // a clean file, not "not a valid ZPack file"
    await db.close();
  });
});

const redisCache = e.TEST_REDIS_ENABLED === 'true' ? { type: 'redis', url: e.REDIS_URI } : null;
(redisCache ? describe : describe.skip)('Redis cache (PR #4 review)', () => {
  test('a lost version key starts a new namespace, never a reused one ("Do not reuse 0 when version initialization loses its key")', async () => {
    const cache = { ...redisCache, keyPrefix: `rr${Date.now()}:` };
    const db: any = createDatabase({ adapter: 'json', config: { path: path.join(dir(), 'db.json'), cache } } as any);
    await new Promise(r => setTimeout(r, 300));
    await db.insert('u', { a: 1 });
    expect(await db.select('u')).toHaveLength(1);
    const c = db.redisClient, vk = `${cache.keyPrefix}v2:u`, v1 = await c.get(vk);
    await c.del(vk); // evicted
    await db.db.insert('u', { a: 2 }); // written behind the cache
    expect(await db.select('u')).toHaveLength(2); // the old entry is not read under a reused namespace
    expect(await c.get(vk)).not.toBe(v1);
    await db.close();
  });
});

const mysql = e.TEST_MYSQL_ENABLED === 'true'
  ? { host: e.MYSQL_HOST, port: Number(e.MYSQL_PORT), username: e.MYSQL_USER, password: e.MYSQL_PASSWORD, database: e.MYSQL_DB } : null;
(mysql ? describe : describe.skip)('MySQL (PR #4 review)', () => {
  test('bulkInsert ids follow a non-1 auto_increment step ("Read increment metadata before the INSERT")', async () => {
    const admin: any = createDatabase({ adapter: 'mysql', config: mysql } as any);
    await admin.query('SET GLOBAL auto_increment_increment = 3');
    try {
      const db: any = createDatabase({ adapter: 'mysql', config: mysql } as any); // new sessions use step 3
      const table = `rr_step_${Date.now()}`;
      const seen: any[] = [];
      db.on('afterInsert', async (_t: string, row: any) => { seen.push(row); });
      await db.bulkInsert(table, [{ n: 'a' }, { n: 'b' }, { n: 'c' }]);
      const stored = await db.select(table, {}, { orderBy: { _id: 'asc' } });
      expect(stored.map((r: any) => Number(r._id))).toEqual(seen.map(r => Number(r._id)));
      expect(new Set(seen.map(r => r.n))).toEqual(new Set(['a', 'b', 'c']));
      for (const r of seen) expect(stored.find((s: any) => Number(s._id) === Number(r._id))?.n).toBe(r.n);
      await db.query(`DROP TABLE \`${table}\``);
      await db.close();
    } finally {
      await admin.query('SET GLOBAL auto_increment_increment = 1');
      await admin.close();
    }
  });
  test('a text value after a number in the same statement matches by text (prepared statements kept the first type)', async () => {
    const db: any = createDatabase({ adapter: 'mysql', config: mysql } as any);
    const table = `rr_types_${Date.now()}`;
    try {
      for (const u of ['seed', 'u1', 'u2', 'ali']) await db.insert(table, { userID: u });
      await db.select(table, { userID: 101 }); // the same SQL, first run with a number
      expect((await db.select(table, { userID: 'u2' })).map((r: any) => r.userID)).toEqual(['u2']);
      await db.delete(table, { userID: 101 });
      await expect(db.delete(table, { userID: 'zzz' })).resolves.toBe(0); // not "Truncated incorrect DOUBLE value"
      expect(await db.count(table, {})).toBe(4);
    } finally {
      await db.query(`DROP TABLE IF EXISTS \`${table}\``);
      await db.close();
    }
  });
});
