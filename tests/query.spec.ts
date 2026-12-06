import { normalize, matcher, toSql, toMongo, fieldsOf, sampleOf, likeToRegExp, likeMatcher, applyOptions, sqlTail, sqlColumns, toNum, plainEq } from '../src/core/query';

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
      $and: [{ age: { $gte: 1 } }, { $or: [{ a: { $eq: 1 } }, { b: { $eq: null } }] }],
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
      ' ORDER BY CASE WHEN "a" IS NULL THEN 1 ELSE 0 END, CASE WHEN CAST("a" AS REAL) IS NULL THEN 1 ELSE 0 END DESC, CAST("a" AS REAL) DESC, CASE WHEN CAST("a" AS REAL) IS NULL THEN "a" END DESC LIMIT 5 OFFSET 10');
    expect(sqlTail({ offset: 2 }, { ...dialect, noLimit: '-1' })).toBe(' LIMIT -1 OFFSET 2');
  });

  it('treats null in $in / $nin the same in SQL as in memory', () => {
    const r = [{ t: null }, { t: 'a' }, { t: 'b' }, {}];
    const mem = (w: any) => r.map((x, i) => (matcher(w)(x) ? i : -1)).filter(i => i >= 0);
    expect(mem({ t: { $in: [null] } })).toEqual([0, 3]);
    expect(mem({ t: { $in: [null, 'a'] } })).toEqual([0, 1, 3]);
    expect(mem({ t: { $nin: [null, 'a'] } })).toEqual([2]);
    expect(mem({ t: { $nin: ['a'] } })).toEqual([0, 2, 3]);
    expect(toSql({ t: { $in: [null] } }, dialect).clause).toBe('WHERE "t" IS NULL');
    expect(toSql({ t: { $in: [null, 'a'] } }, dialect)).toEqual({ clause: 'WHERE ("t" IS NULL OR "t" IN (?))', values: ['a'] });
    expect(toSql({ t: { $nin: [null, 'a'] } }, dialect)).toEqual({ clause: 'WHERE ("t" IS NOT NULL AND "t" NOT IN (?))', values: ['a'] });
    expect(toSql({ t: { $nin: [null] } }, dialect).clause).toBe('WHERE "t" IS NOT NULL');
    expect(toSql({ t: { $nin: ['a'] } }, dialect).clause).toBe('WHERE ("t" IS NULL OR "t" NOT IN (?))');
    expect(toSql({ t: { $in: [] } }, dialect).clause).toBe('WHERE 1 = 0');
    expect(toSql({ t: { $nin: [] } }, dialect).clause).toBe('WHERE 1 = 1');
  });

  it('keeps an object operand of $eq a value in Mongo filters', () => {
    expect(toMongo({ email: { $eq: { $ne: null } } })).toEqual({ email: { $eq: { $ne: null } } });
    expect(toMongo({ email: 'a' })).toEqual({ email: { $eq: 'a' } });
  });

  it('matches LIKE without backtracking blow-ups', () => {
    const m = likeMatcher('%'.repeat(20) + 'b');
    const t = Date.now();
    expect(m('a'.repeat(5000))).toBe(false);
    expect(likeMatcher('%a%a%a%a%a%b')('a'.repeat(3000))).toBe(false);
    expect(Date.now() - t).toBeLessThan(1000);
    expect(likeMatcher('a_c%')('ABCdef')).toBe(true);
    expect(likeMatcher('%x')('abx')).toBe(true);
    expect(likeMatcher('a%b%c')('aXbYc')).toBe(true);
    expect(likeMatcher('a%b%c')('aXcYb')).toBe(false);
    expect(likeMatcher('_')('😀')).toBe(true); // one code point
    expect(likeMatcher('_')('İ')).toBe(true); // lowercases to two code points, still one character
    expect(likeMatcher('a_b')('aİb')).toBe(true);
    expect(likeMatcher('ος')('ΟΣ')).toBe(true); // final sigma
    expect(likeMatcher('')('')).toBe(true);
    expect(likeMatcher('%')('')).toBe(true);
    expect(likeToRegExp('%%a%%').source).toBe('^.*a.*$');
  });

  it('reads only decimal text as numbers', () => {
    expect([5, '5', ' 1.5e3 ', '.5', '-2.', '', ' ', '0x10', 'abc', '1-2', true, null, NaN].map(toNum))
      .toEqual([5, 5, 1500, 0.5, -2, null, null, null, null, null, null, null, null]);
    expect(ids({ name: { $gt: 1 } })).toEqual([]); // text is never a number
  });

  it('sorts mixed values in one total (transitive) order', () => {
    const vals = ['2', 'a', 10, '10a', 1, 'B', '', 3.5];
    const sorted = applyOptions(vals.map(v => ({ v })), { orderBy: 'v' }).map(r => r.v);
    expect(sorted).toEqual([1, '2', 3.5, 10, '', '10a', 'B', 'a']);
    // every permutation of a triple sorts the same way
    const tri = ['2', 'a', 10];
    const perms = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
    const outs = perms.map(p => JSON.stringify(applyOptions(p.map(i => ({ v: tri[i] })), { orderBy: 'v' }).map(r => r.v)));
    expect(new Set(outs).size).toBe(1);
  });

  it('rejects an empty fields list everywhere', () => {
    expect(() => applyOptions([{ a: 1 }], { fields: [] })).toThrow(/fields/);
    expect(() => sqlColumns({ fields: [] }, dialect)).toThrow(/fields/);
  });

  it('keeps prototype-named fields as real fields', () => {
    expect(sampleOf({ constructor: 'x' })).toEqual(Object.assign(Object.create(null), { constructor: 'x' }));
    expect(plainEq({}, 'constructor')).toBeUndefined();
  });

  it('matches Date filters against legacy text too when the dialect has one', () => {
    const d = { ...dialect, legacyDate: (x: Date) => x.toISOString().slice(0, 19).replace('T', ' ') };
    const at = new Date('2026-01-01T00:00:00.500Z');
    const eq = toSql({ t: at }, d);
    expect(eq.clause).toBe('WHERE ("t" = ? OR "t" = ?)');
    expect(eq.values).toEqual([at, '2026-01-01 00:00:00']);
    expect(toSql({ t: { $gte: at } }, d).clause).toBe(`WHERE (("t" LIKE '%T%' AND "t" >= ?) OR (NOT "t" LIKE '%T%' AND "t" > ?))`);
    expect(toSql({ t: { $in: [at] } }, d).values).toHaveLength(2);
  });
});
