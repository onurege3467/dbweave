import { normalize, matcher, toSql, toMongo, fieldsOf, sampleOf, likeToRegExp, applyOptions, sqlTail, sqlColumns } from '../src/core/query';

const dialect = { id: (k: string) => `"${k}"`, param: () => '?', value: (v: any) => v, num: (c: string) => `CAST(${c} AS REAL)` };

describe('query core', () => {
  const rows = [
    { _id: 1, name: 'Alice', age: 30, role: 'admin' },
    { _id: 2, name: 'bob', age: '9', role: 'user', tag: 'x' },
    { _id: 3, name: 'Carol', age: 45, role: null },
  ];
  const ids = (where: any) => rows.filter(matcher(where)).map(r => r._id);

  it('keeps loose equality for plain values', () => {
    expect(ids({ _id: '1' })).toEqual([1]);
    expect(ids({ role: null })).toEqual([3]);
  });

  it('compares numbers numerically even when stored as text', () => {
    expect(ids({ age: { $gt: 10 } })).toEqual([1, 3]);
    expect(ids({ age: { $gte: 9, $lt: 31 } })).toEqual([1, 2]);
  });

  it('supports $ne $in $nin $exists $like', () => {
    expect(ids({ role: { $ne: 'admin' } })).toEqual([2, 3]);
    expect(ids({ role: { $in: ['admin', 'user'] } })).toEqual([1, 2]);
    expect(ids({ role: { $nin: ['admin'] } })).toEqual([2, 3]);
    expect(ids({ tag: { $exists: true } })).toEqual([2]);
    expect(ids({ tag: { $exists: false } })).toEqual([1, 3]);
    expect(ids({ name: { $like: 'a%' } })).toEqual([1]);
    expect(ids({ name: { $like: '_o%' } })).toEqual([2]);
  });

  it('supports $or and $and', () => {
    expect(ids({ $or: [{ role: 'admin' }, { age: { $gt: 40 } }] })).toEqual([1, 3]);
    expect(ids({ $and: [{ age: { $gt: 1 } }, { name: { $like: '%o%' } }] })).toEqual([2, 3]);
  });

  it('escapes regex characters in $like', () => {
    expect(likeToRegExp('a.b%').test('axb')).toBe(false);
    expect(likeToRegExp('a.b%').test('a.bc')).toBe(true);
  });

  it('rejects unknown operators and bad operands', () => {
    expect(() => normalize({ a: { $regex: 'x' } })).toThrow(/Unknown operator/);
    expect(() => normalize({ $nor: [] })).toThrow(/Unknown top-level/);
    expect(() => normalize({ a: { $in: 'x' } })).toThrow(/array/);
  });

  it('builds parameterized SQL', () => {
    expect(toSql({ age: { $gt: 5 }, role: { $in: ['a', 'b'] }, $or: [{ x: null }, { y: { $like: 'q%' } }] }, dialect)).toEqual({
      clause: 'WHERE (CAST("age" AS REAL) > ? AND "role" IN (?, ?) AND ("x" IS NULL OR "y" LIKE ?))',
      values: [5, 'a', 'b', 'q%'],
    });
    expect(toSql({ a: { $in: [] } }, dialect).clause).toBe('WHERE 1 = 0');
    expect(toSql({}, dialect).clause).toBe('');
  });

  it('builds Mongo filters', () => {
    expect(toMongo({ age: { $gte: 1 }, $or: [{ a: 1 }, { b: { $exists: false } }] })).toEqual({
      $and: [{ age: { $gte: 1 } }, { $or: [{ a: 1 }, { b: { $eq: null } }] }],
    });
  });

  it('separates fields from operators for schema preparation', () => {
    const w = { age: { $gt: 5 }, $or: [{ role: { $in: ['a'] } }, { tag: { $exists: true } }] };
    expect(fieldsOf(w).sort()).toEqual(['age', 'role', 'tag']);
    expect(sampleOf(w)).toEqual({ age: 5, role: 'a', tag: null });
  });

  it('sorts numerically with nulls last, pages and projects', () => {
    const rows = [{ n: '10', s: 'b' }, { n: 9, s: 'a' }, { n: null, s: 'z' }, { n: 100, s: 'c' }];
    expect(applyOptions(rows, { orderBy: { n: 'asc' } }).map(r => r.n)).toEqual([9, '10', 100, null]);
    expect(applyOptions(rows, { orderBy: { n: 'desc' } }).map(r => r.n)).toEqual([100, '10', 9, null]);
    expect(applyOptions(rows, { orderBy: 's', offset: 1, limit: 2, fields: ['s'] })).toEqual([{ s: 'b' }, { s: 'c' }]);
    expect(() => applyOptions(rows, { limit: -1 })).toThrow(/limit/);
    expect(() => applyOptions(rows, { orderBy: { n: 'up' as any } })).toThrow(/asc/);
  });

  it('builds ORDER BY / LIMIT / OFFSET', () => {
    expect(sqlColumns({ fields: ['a', 'b'] }, dialect)).toBe('"a", "b"');
    expect(sqlTail({ orderBy: { a: 'desc' }, limit: 5, offset: 10 }, dialect)).toBe(
      ' ORDER BY CASE WHEN "a" IS NULL THEN 1 ELSE 0 END, CAST("a" AS REAL) DESC, "a" DESC LIMIT 5 OFFSET 10');
    expect(sqlTail({ offset: 2 }, { ...dialect, noLimit: '-1' })).toBe(' LIMIT -1 OFFSET 2');
  });
});
