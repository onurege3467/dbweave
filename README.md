<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/onurege3467/dbweave/main/assets/logo-dark.svg">
    <img src="https://raw.githubusercontent.com/onurege3467/dbweave/main/assets/logo.svg" alt="dbweave" width="340">
  </picture>
</p>

<p align="center">
  <b>One API for eight storage backends.</b><br>
  JSON, SQLite, MySQL, PostgreSQL, MongoDB, Redis and two built-in file formats, with queries, transactions, caching, hooks, migrations and a CLI.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dbweave"><img src="https://img.shields.io/npm/v/dbweave.svg" alt="npm"></a>
  <a href="https://github.com/onurege3467/dbweave/actions/workflows/ci.yml"><img src="https://github.com/onurege3467/dbweave/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <img src="https://img.shields.io/node/v/dbweave.svg" alt="node">
  <img src="https://img.shields.io/npm/types/dbweave.svg" alt="types">
  <a href="LICENSE"><img src="https://img.shields.io/npm/l/dbweave.svg" alt="license"></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#queries">Queries</a> ·
  <a href="#transactions">Transactions</a> ·
  <a href="#adapters">Adapters</a> ·
  <a href="https://github.com/onurege3467/dbweave/wiki">Wiki</a>
</p>

---

```ts
import { createDatabase } from 'dbweave';

const db = createDatabase({ adapter: 'sqlite', config: { path: './app.db' } });

await db.insert('users', { name: 'Ann', age: 31, role: 'admin' });
const admins = await db.select('users', { role: 'admin', age: { $gte: 18 } }, { orderBy: { age: 'desc' }, limit: 10 });
```

Change `adapter` to `postgres`, `mongodb` or `json` and the code above runs unchanged.

## Why dbweave

- **One query language everywhere.** `$gt`, `$in`, `$like`, `$or`, sorting, paging and projection give the same results on every adapter, checked by one shared test suite.
- **Transactions** on PostgreSQL, MySQL, SQLite, MongoDB, JSON, TOON and ZPack, with one callback API.
- **Typed tables.** `db.table<User>('users')` checks field names, operand types and projections at compile time, with no runtime cost.
- **No schema setup.** SQL tables and columns are created the first time you write them.
- **Small.** Only the driver you use is installed; adapters load on demand. ESM and CommonJS.
- **Batteries included:** read cache (memory or Redis), lifecycle hooks, migrations, a data seeder, telemetry and a CLI.

## Quick start

```bash
npm install dbweave
npm install sqlite3        # only the driver for your adapter
```

| Adapter | Driver |
|---|---|
| `json`, `toon`, `zpack` | none |
| `sqlite` | `sqlite3` |
| `mysql` | `mysql2` |
| `postgres` | `pg` |
| `mongodb` | `mongodb` |
| `redis` (adapter or cache) | `redis` |

```ts
import createDatabase from 'dbweave';            // ESM
// const { createDatabase } = require('dbweave'); // CommonJS

const db = createDatabase({ adapter: 'json', config: { path: './data.json' } });

const id = await db.insert('users', { name: 'Alice', coins: 10 });
await db.increment('users', { coins: 5 }, { _id: id });
await db.set('users', { coins: 0 }, { name: 'Bob' });   // upsert
console.log(await db.selectOne('users', { name: 'Alice' }));
await db.close();
```

## API

Every adapter implements the same methods:

| Method | Returns |
|---|---|
| `select(table, where?, options?)` | `T[]` |
| `selectOne(table, where?, options?)` | `T \| null` |
| `count(table, where?)` / `exists(table, where?)` | `number` / `boolean` |
| `insert(table, data)` | the new id |
| `bulkInsert(table, rows)` | inserted count |
| `update(table, data, where)` | affected count |
| `set(table, data, where)` | upsert |
| `delete(table, where)` | affected count |
| `increment` / `decrement(table, fields, where)` | affected count |
| `transaction(fn)` | what `fn` returns |
| `table<T>(name)` | a typed table handle |
| `on(hook, fn)` | registers a hook |
| `getMetrics()` | timing and cache statistics |
| `close()` | — |

## Queries

```ts
await db.select('users', {
  age: { $gte: 18, $lt: 65 },
  role: { $in: ['admin', 'mod'] },
  name: { $like: 'a%' },
  $or: [{ banned: false }, { banned: { $exists: false } }],
}, { orderBy: { score: 'desc', name: 'asc' }, limit: 20, offset: 40, fields: ['_id', 'name'] });
```

| Operator | Meaning |
|---|---|
| `$eq` `$ne` | equal / not equal. A plain value means `$eq`; `1` equals `"1"` (except on MongoDB) |
| `$gt` `$gte` `$lt` `$lte` | numeric when the operand is a number (numeric text included), text order otherwise |
| `$in` `$nin` | in / not in an array; `null` in the list matches null or missing |
| `$like` | SQL pattern: `%` any run, `_` one character; case-insensitive, not a regex |
| `$exists` | `true`: has a non-null value; `false`: null or missing |
| `$or` `$and` | arrays of conditions, nestable |

Numbers sort numerically and `null` or missing values come last. Unknown operators throw instead of being ignored. More in [Querying](https://github.com/onurege3467/dbweave/wiki/Querying).

## Typed tables

```ts
interface User { _id: number; name: string; age: number; email?: string }
const users = db.table<User>('users');

await users.insert({ name: 'Ann', age: 30 });
const names = await users.select({ age: { $gte: 18 } }, { fields: ['name'] }); // { name: string }[]
await users.increment({ age: 1 }, { name: 'Ann' });
// users.select({ age: { $like: '3%' } })  ← type error: $like is for strings
```

## Transactions

```ts
await db.transaction(async tx => {
  await tx.decrement('accounts', { balance: 100 }, { _id: from });
  await tx.increment('accounts', { balance: 100 }, { _id: to });
  if ((await tx.selectOne('accounts', { _id: from })).balance < 0) throw new Error('insufficient funds'); // rolls back
});
```

Everything done through `tx` commits together. If the callback throws, all of it rolls back and the error is rethrown. `after*` hooks run only after the commit, and a nested `tx.transaction()` joins the open one. Inside the callback use `tx`, never `db`. On single-connection adapters, `db` waits for the transaction to end.

Redis does not support transactions, because it cannot roll back. How each adapter implements them is described in [Transactions](https://github.com/onurege3467/dbweave/wiki/Transactions).

## Adapters

```ts
{ adapter: 'json',     config: { path: './data.json', saveInterval?: 500, pretty?: false } }
{ adapter: 'toon',     config: { path: './data.toon', saveInterval?: 500 } }
{ adapter: 'zpack',    config: { path: './data.zpack', autoFlush?: false, compression?: false, indexFields?: { users: ['email'] } } }
{ adapter: 'sqlite',   config: { path: './app.db', wal?: true } }
{ adapter: 'mysql',    config: { host, port, username, password, database, poolSize? } }
{ adapter: 'postgres', config: { host, port, username, password, database, poolSize? } }
{ adapter: 'mongodb',  config: { url, database } }
{ adapter: 'redis',    config: { url | host, port, password, keyPrefix?, indexes?: { users: ['email'] } } }
```

| | Storage | Transactions | Good for |
|---|---|---|---|
| `json` | one JSON file, in memory | snapshot / restore | small apps, bots, prototypes |
| `toon` | one TOON file, in memory | snapshot / restore | human-readable compact data |
| `zpack` | append-only binary file | undo marker, crash-safe | embedded, write-heavy logs |
| `sqlite` | SQLite file | `BEGIN IMMEDIATE` | single-server apps |
| `mysql` / `postgres` | server | connection transaction | production backends |
| `mongodb` | server | session (replica set) | document data |
| `redis` | server | none (single ops atomic) | hot data, counters |

Per-adapter details: [Adapters](https://github.com/onurege3467/dbweave/wiki/Adapters).

### Tested versions

CI runs the full suite against these versions. Versions inside the supported range should work. A new major version of a driver is unsupported until it is listed here.

| Adapter | Supported range | Tested | Server |
|---|---|---|---|
| `sqlite` | `sqlite3` ^5.1.7 | 5.1.7 | bundled |
| `mysql` | `mysql2` ^3.14.1 | 3.26.1 | MySQL 8.4 |
| `postgres` | `pg` ^8.14.1 | 8.23.1 | PostgreSQL 16 |
| `mongodb` | `mongodb` ^6.12.0 | 6.22.0 | MongoDB 7 (replica set for transactions) |
| `redis` | `redis` ^4.7.0 | 4.7.1 | Redis 7 |

Supported Node.js versions: 18, 20 and 22. To avoid surprises from driver updates, pin the tested driver version, for example `npm i redis@4.7.1`.

## Caching, hooks and more

```ts
// read cache, invalidated on every write (also after transactions)
createDatabase({ adapter: 'postgres', config: { /* ... */, cache: { type: 'memory', max: 500, ttl: 60_000 } } });

// hooks: beforeInsert, afterInsert, beforeUpdate, afterUpdate, beforeDelete, afterDelete
db.on('beforeInsert', (table, row) => { row.createdAt = Date.now(); });

// seeder
import { DataSeeder } from 'dbweave';
await new DataSeeder(db).seed('users', 100, { email: { type: 'email' }, age: { type: 'number', min: 18, max: 80 } });

// migrations
import { MigrationManager } from 'dbweave';
await new MigrationManager(db, { migrationsDir: './migrations' }).migrate();
```

The [wiki](https://github.com/onurege3467/dbweave/wiki) covers [caching and hooks](https://github.com/onurege3467/dbweave/wiki/Caching-and-Hooks), [migrations and the seeder](https://github.com/onurege3467/dbweave/wiki/Migrations-and-Seeder), and [Redis indexes](https://github.com/onurege3467/dbweave/wiki/Adapters#redis).

## CLI

The CLI reads `dbweave.config.json` from the current directory. Use `-c` to point at another file. The file holds the same object you pass to `createDatabase`.

```bash
npx dbweave init                 # create dbweave.config.json interactively
npx dbweave db stats|backup|restore|export|import|seed|test
npx dbweave make migration <name>
npx dbweave migration migrate|rollback|status
npx dbweave cache stats|clear
npx dbweave zpack vacuum
npx dbweave repl
```

## Development

```bash
npm test           # unit tests (file adapters, query core, types)
npm run db:up      # MySQL, Postgres, MongoDB (replica set), Redis in Docker
npm run test:db    # every adapter against live databases
npm run bench      # time each adapter
npm run db:down
```

Releases are published from GitHub Actions with npm trusted publishing (provenance included) when a `v*` tag is pushed.

## License

[ISC](LICENSE)
