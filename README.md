# dbweave

One API for JSON, SQLite, MySQL, PostgreSQL, MongoDB, Redis and two built-in file formats (ZPack, TOON). Optional caching, lifecycle hooks, migrations, a data seeder and a CLI.

Only the driver you use needs to be installed. Adapters load on demand.

## Install

```bash
npm install dbweave
```

Works from both ESM (`import createDatabase from 'dbweave'`) and CommonJS (`require('dbweave')`); both load the same copy.

Then install the driver for your adapter, if it has one:

| Adapter    | Driver                |
|------------|-----------------------|
| `json`, `zpack`, `toon` | none          |
| `sqlite`   | `npm i sqlite3`       |
| `mysql`    | `npm i mysql2`        |
| `postgres` | `npm i pg`            |
| `mongodb`  | `npm i mongodb`       |
| `redis` (adapter or cache) | `npm i redis` |

### Tested versions

The full test suite runs in CI against these versions. Anything inside the supported range should work; a new major version of a driver is not supported until it is added here.

| Adapter | Driver: supported range | Driver: tested | Server: tested |
|---|---|---|---|
| `sqlite` | `sqlite3` ^5.1.7 | 5.1.7 | bundled |
| `mysql` | `mysql2` ^3.14.1 | 3.26.1 | MySQL 8.4 |
| `postgres` | `pg` ^8.14.1 | 8.23.1 | PostgreSQL 16 |
| `mongodb` | `mongodb` ^6.12.0 | 6.22.0 | MongoDB 7 (replica set for transactions) |
| `redis` | `redis` ^4.7.0 | 4.7.1 | Redis 7 |

Node.js 18, 20 and 22. To avoid surprises from driver updates, pin the tested version, e.g. `npm i redis@4.7.1`.


## Usage

```ts
import { createDatabase } from 'dbweave';

const db = createDatabase({ adapter: 'sqlite', config: { path: './app.db' } });

await db.insert('users', { name: 'Alice', coins: 10 });
const user = await db.selectOne('users', { name: 'Alice' });
await db.increment('users', { coins: 5 }, { name: 'Alice' });
await db.set('users', { coins: 0 }, { name: 'Bob' }); // upsert
await db.close();
```

Every adapter implements the same methods:

| Method | Returns |
|--------|---------|
| `select(table, where?, options?)` | `T[]` |
| `selectOne(table, where?, options?)` | `T \| null` |
| `count(table, where?)` | `number` |
| `exists(table, where?)` | `boolean` |
| `insert(table, data)` | inserted id |
| `bulkInsert(table, rows)` | count |
| `update(table, data, where)` | affected count |
| `set(table, data, where)` | upsert |
| `delete(table, where)` | affected count |
| `increment / decrement(table, fields, where)` | affected count |
| `on(hook, fn)` | register a hook |
| `getMetrics()` | timing and cache stats |
| `close()` | — |

### Query operators

`where` accepts plain values (equality) or operators, the same on every adapter:

```ts
await db.select('users', {
  age: { $gte: 18, $lt: 65 },
  role: { $in: ['admin', 'mod'] },
  name: { $like: 'a%' },            // % any run, _ one char; case-insensitive
  $or: [{ banned: false }, { banned: { $exists: false } }],
});
await db.update('users', { tier: 'gold' }, { coins: { $gt: 1000 } });
```

| Operator | Meaning |
|---|---|
| `$eq` `$ne` | equal / not equal (plain values mean `$eq`; `1` equals `"1"`, except on MongoDB) |
| `$gt` `$gte` `$lt` `$lte` | numeric when the operand is a number, text order otherwise |
| `$in` `$nin` | value in / not in an array |
| `$like` | SQL-style pattern, case-insensitive (not a regular expression) |
| `$exists` | `true`: not null/missing, `false`: null or missing |
| `$or` `$and` | top-level arrays of conditions, nestable |

### Sorting, paging, counting

```ts
await db.select('users', { role: 'admin' }, { orderBy: { score: 'desc', name: 'asc' }, limit: 20, offset: 40, fields: ['_id', 'name'] });
await db.selectOne('users', {}, { orderBy: { createdAt: 'desc' } }); // newest
await db.count('users', { age: { $gte: 18 } });  // number
await db.exists('users', { email: 'a@b.c' });     // boolean
```

Numbers sort numerically and `null`/missing values come last (on MongoDB, nulls follow its own ordering).

### Config per adapter

```ts
{ adapter: 'json',     config: { path: './data.json', saveInterval?: 500, pretty?: false } }
{ adapter: 'toon',     config: { path: './data.toon' } }
{ adapter: 'zpack',    config: { path: './data.zpack', autoFlush?: true, indexFields?: { users: ['email'] } } }
{ adapter: 'sqlite',   config: { path: './app.db', wal?: true } }
{ adapter: 'mysql',    config: { host, port, username, password, database } }
{ adapter: 'postgres', config: { host, port, username, password, database } }
{ adapter: 'mongodb',  config: { url, database } }
{ adapter: 'redis',    config: { host, port, password, keyPrefix? } }
```

### Caching

Add `cache` to any config. Reads are cached per table and invalidated on writes. If Redis is unreachable it falls back to memory.

```ts
createDatabase({
  adapter: 'postgres',
  config: { /* ... */, cache: { type: 'memory', max: 500, ttl: 60_000 } },
});
```

### Hooks

```ts
db.on('beforeInsert', (table, data) => { data.createdAt = Date.now(); });
```

Available hooks: `beforeInsert`, `afterInsert`, `beforeUpdate`, `afterUpdate`, `beforeDelete`, `afterDelete`.

### Seeder

```ts
import { DataSeeder } from 'dbweave';

await new DataSeeder(db).seed('users', 100, {
  email: { type: 'email' },
  age: { type: 'number', min: 18, max: 80 },
  role: { type: 'pick', values: ['admin', 'user'] },
});
```

### Migrations

```ts
import { MigrationManager } from 'dbweave';

const mm = new MigrationManager(db, { migrationsDir: './migrations' });
await mm.migrate();
await mm.rollback(1);
```

### Typed tables

`db.table<T>(name)` returns a typed handle over the same adapter, with no runtime cost. Field names, operand types, `orderBy` keys, `fields` projections (which narrow the result to `Pick<T, K>`) and numeric-only `increment` are all checked at compile time.

```ts
interface User { _id: number; name: string; age: number; email?: string }
const users = db.table<User>('users');

await users.insert({ name: 'Ann', age: 30 });
const adults = await users.select({ age: { $gte: 18 } }, { orderBy: { age: 'desc' } });
const names = await users.select({}, { fields: ['name'] }); // { name: string }[]
await users.increment({ age: 1 }, { name: 'Ann' });
// users.select({ age: { $like: '3%' } });  ← type error: $like is for strings
```

### Transactions

```ts
await db.transaction(async tx => {
  await tx.decrement('accounts', { balance: 100 }, { _id: from });
  await tx.increment('accounts', { balance: 100 }, { _id: to });
  if ((await tx.selectOne('accounts', { _id: from })).balance < 0) throw new Error('insufficient funds'); // rolls back
});
```

Everything done through `tx` commits together; if the callback throws, all of it rolls back and the error is rethrown. `after*` hooks fire only once the transaction commits. A nested `tx.transaction()` joins the open one.

| Adapter | How |
| --- | --- |
| PostgreSQL, MySQL | one pooled connection between `BEGIN` and `COMMIT`. On MySQL, tables and columns a transaction needs are created on a separate connection (MySQL DDL would commit the transaction), so they remain after a rollback. Adding a column to a table the same transaction already used is refused after a few seconds: write a row with that column first. |
| SQLite | `BEGIN IMMEDIATE` on the single connection |
| MongoDB | a session transaction; needs a replica set or sharded cluster |
| JSON, TOON | snapshot / restore in memory; nothing uncommitted is saved, even on exit |
| ZPack | writes go to the file behind a synced undo marker; a rollback, or the next open after a crash, cuts them off. `vacuum` is refused inside a transaction. Crash safety relies on syncing the directory; where the OS cannot (e.g. Windows) the marker is only as durable as the file system makes it. |
| Redis | not supported (Redis cannot roll back); throws. Single operations are already atomic. |

On SQLite, JSON, TOON and ZPack other operations wait until the transaction ends, so inside the callback use `tx`, never `db`: an operation on `db` there would wait for the transaction it is part of.

### Redis secondary indexes

Without an index, a Redis query that is not on `_id` loads every row of the table. List the fields you filter on and `$eq`, `$in` and plain-value lookups read only the matching ids:

```ts
import type { RedisDatabase } from 'dbweave';
const db = createDatabase({ adapter: 'redis', config: { url, indexes: { users: ['email', 'role'] } } });
await db.select('users', { role: { $in: ['admin', 'owner'] } }); // index lookup
await (db as RedisDatabase).reindex('users'); // after adding an index for existing rows
```

Indexes are updated in the same `MULTI` as the row (and inside the increment Lua script). Values are indexed by their string form (`String(v)`, Dates as ISO text), the same loose equality queries use, so arrays and objects are found too; `null` and missing values are not indexed, so those lookups fall back to a scan. `reindex` never leaves the index incomplete while it runs.

### TOON helpers

```ts
import { toonStringify, toonParse } from 'dbweave';
```

## CLI

The CLI reads `dbweave.config.json` from the current directory (override with `-c`). The file contains the same object you pass to `createDatabase`.

```bash
npx dbweave init           # create dbweave.config.json interactively
npx dbweave db --help      # stats, backup, import/export, seed
npx dbweave migration --help
npx dbweave cache --help
npx dbweave zpack --help
npx dbweave repl
```

## Development

```bash
npm test           # unit tests (file adapters, TOON, seeder)
npm run db:up      # start MySQL, Postgres, MongoDB, Redis in Docker
npm run test:db    # run every adapter against live databases
npm run bench      # build + time each adapter (needs db:up)
npm run db:down
```

## License

ISC
