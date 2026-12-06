import fs from 'fs';
import os from 'os';
import path from 'path';
import { createDatabase } from '../src';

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
