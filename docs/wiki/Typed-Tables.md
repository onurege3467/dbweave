# Typed Tables

`db.table<T>(name)` returns a handle typed by your row interface. It is a typing layer only: every call goes straight to the same adapter, with no runtime cost.

```ts
interface User {
  _id: number;
  name: string;
  age: number;
  email?: string;
  createdAt?: Date;
}

const users = db.table<User>('users');
```

## What is checked

```ts
await users.insert({ name: 'Ann', age: 30 });              // _id is optional on insert
await users.select({ age: { $gte: 18 } });                  // User[]
await users.select({}, { fields: ['name', 'age'] });        // Pick<User, 'name' | 'age'>[]
await users.select({}, { orderBy: { age: 'desc' } });       // orderBy keys are fields of User
await users.increment({ age: 1 }, { _id: 1 });              // numeric fields only

users.select({ agee: 1 });                  // error: unknown field
users.select({ age: 'thirty' });            // error: age is a number
users.select({ age: { $like: '3%' } });     // error: $like is for strings
users.increment({ name: 1 }, {});           // error: name is not numeric
```

| Typed | Rule |
|---|---|
| `where` | each field accepts its own type, `null`, or operators for that type |
| `$gt` … `$lte` | numbers, strings and Dates |
| `$like` | strings only |
| `fields` | narrows the result to `Pick<T, K>` |
| `increment` / `decrement` | fields whose type is `number` |
| `insert` | `_id` optional |

When the options might project (for example when they come from a variable typed as `TypedSelectOptions<User>`), the result is `Partial<User>[]`.

## Exported types

```ts
import type { Table, WhereOf, TypedSelectOptions, NumericPatch, SelectOptions, Where } from 'dbweave';
```
