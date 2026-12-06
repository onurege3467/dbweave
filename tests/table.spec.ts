import fs from 'fs';
import os from 'os';
import path from 'path';
import { createDatabase } from '../src';

interface User { _id: number; name: string; age: number; email?: string; tags?: string[] }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dbweave-table-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('typed tables', () => {
  it('runs every operation through the typed handle', async () => {
    const db = createDatabase({ adapter: 'json', config: { path: path.join(tmp, 't.json') } });
    const users = db.table<User>('users');

    const id: number = await users.insert({ name: 'Ann', age: 30 }); // _id optional
    await users.bulkInsert([{ name: 'Bob', age: 17 }, { name: 'Cid', age: 45, email: 'c@x' }]);

    const adults: User[] = await users.select({ age: { $gte: 18 } }, { orderBy: { age: 'desc' } });
    expect(adults.map(u => u.name)).toEqual(['Cid', 'Ann']);

    const names = await users.select({}, { orderBy: 'name', fields: ['name'] });
    const first: { name: string } = names[0];
    expect(first).toEqual({ name: 'Ann' });

    expect(await users.update({ email: 'a@x' }, { _id: id })).toBe(1);
    expect(await users.increment({ age: 1 }, { name: 'Bob' })).toBe(1);
    expect((await users.selectOne({ name: 'Bob' }))!.age).toBe(18);
    expect(await users.count({ email: { $exists: true } })).toBe(2);
    expect(await users.exists({ name: { $like: 'c%' } })).toBe(true);
    expect(await users.delete({ age: { $lt: 20 } })).toBe(1);
    await db.close();
  });

  it('rejects wrong fields and operand types at compile time', () => {
    const db = createDatabase({ adapter: 'json', config: { path: path.join(tmp, 'types.json') } });
    const users = db.table<User>('users');
    // Each line below must be a type error; the test fails to compile if one is not.
    const checks = () => {
      // @ts-expect-error unknown field
      users.select({ nope: 1 });
      // @ts-expect-error wrong value type
      users.select({ age: 'old' });
      // @ts-expect-error $like only on string fields
      users.select({ age: { $like: '1%' } });
      // @ts-expect-error $in needs an array of the field type
      users.select({ name: { $in: [1, 2] } });
      // @ts-expect-error orderBy on an unknown field
      users.select({}, { orderBy: { nope: 'asc' } });
      // @ts-expect-error increment only numeric fields
      users.increment({ name: 1 }, {});
      // @ts-expect-error insert requires non-optional fields
      users.insert({ name: 'x' });
      // @ts-expect-error update cannot change _id
      users.update({ _id: 5 }, {});
      const tags = db.table<{ _id: number; name: string }>('tags');
      // @ts-expect-error no numeric fields: increment accepts nothing
      tags.increment({ name: 1 }, {});
      const opts: import('../src').TypedSelectOptions<User> = { fields: ['name'] };
      users.select({}, opts).then(rows => {
        // @ts-expect-error options that may project give rows whose fields may be missing
        rows[0].age.toFixed();
      });
      users.select({}, { orderBy: 'age' }).then(rows => rows[0].age.toFixed()); // no projection: full rows
    };
    expect(typeof checks).toBe('function');
  });
});
