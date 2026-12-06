# Querying

`select`, `selectOne`, `count`, `exists`, `update`, `delete`, `increment` and `decrement` all take the same `where` object. One query core turns it into SQL, a MongoDB filter or an in-memory matcher, so results are the same on every adapter.

## Conditions

```ts
{ role: 'admin' }                          // equality
{ age: { $gte: 18, $lt: 65 } }             // several operators on one field: all must hold
{ role: { $in: ['admin', 'mod'] } }
{ name: { $like: 'an%' } }
{ deletedAt: { $exists: false } }
{ $or: [{ role: 'admin' }, { score: { $gt: 100 } }] }
{ $and: [{ $or: [...] }, { $or: [...] }] }  // nesting
```

| Operator | Meaning |
|---|---|
| `$eq` | equal (a plain value is `$eq`) |
| `$ne` | not equal; rows where the field is null or missing count as not equal |
| `$gt` `$gte` `$lt` `$lte` | ordering, see below |
| `$in` / `$nin` | in / not in an array |
| `$like` | `%` any run of characters, `_` exactly one; case-insensitive |
| `$exists` | `true`: a non-null value; `false`: null or missing |
| `$or` `$and` | top-level arrays of where objects |

Unknown operators (for example `$regex`) and wrong operands (`$in` without an array) throw. dbweave never forwards a native query operator, so a `where` cannot be turned into something else by user input.

### Equality

- `1` and `"1"` are equal: stored values are compared by their text form (except on MongoDB, which compares by type).
- `null` matches only null or missing values, never the text `"null"`.
- Dates compare as ISO text, so `{ createdAt: someDate }` finds the row written with that Date.
- `$in: [null, 'a']` matches null/missing rows and `'a'`.

### Ordering (`$gt` and friends)

- With a number operand, the stored value is read as a number when it is a number or decimal text (`"9"`, `" 1.5e3 "`). Other text such as `"abc"` never matches; it is not treated as 0.
- With a string operand, values compare as text.
- With a Date operand, values compare as points in time.

### `$like`

`$like` is a SQL pattern, not a regular expression. Matching is case-insensitive per character, works on any Unicode text, and never backtracks exponentially. Use `\` nowhere: `%` and `_` are always wildcards.

## Options

```ts
await db.select('posts', { published: true }, {
  orderBy: { pinned: 'desc', createdAt: 'desc' },  // or orderBy: 'title' (ascending)
  limit: 20,
  offset: 40,
  fields: ['_id', 'title'],                        // projection
});
```

- `orderBy` sorts numbers (and numeric text) numerically before other text, and puts null/missing last in both directions. MongoDB uses its own null ordering.
- `limit` and `offset` must be non-negative integers. `limit: 0` returns no rows.
- `fields` must be a non-empty array of field names. Missing fields are left out of the result.

## Counting and existence

```ts
await db.count('users', { age: { $gte: 18 } });   // number
await db.exists('users', { email: 'a@b.c' });      // boolean
```

## Updates

```ts
await db.update('users', { tier: 'gold' }, { coins: { $gt: 1000 } });   // returns rows changed
await db.set('users', { coins: 0 }, { name: 'Bob' });                    // upsert: update or insert
await db.increment('users', { coins: 5, xp: 10 }, { _id: 7 });          // atomic per row
await db.decrement('users', { coins: 1 }, { _id: 7 });
```

`increment` reads a missing or non-numeric value as 0.
