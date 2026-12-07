# Getting Started

## Install

```bash
npm install dbweave
```

Then install the driver for the adapter you use. File adapters (`json`, `toon`, `zpack`) need none.

```bash
npm install sqlite3   # sqlite
npm install mysql2    # mysql
npm install pg        # postgres
npm install mongodb   # mongodb
npm install redis     # redis adapter, or the Redis cache
```

Adapters load on demand, so a missing driver for an adapter you never create costs nothing. Node.js 18 or newer is required.

## ESM and CommonJS

```ts
import createDatabase from 'dbweave';               // ESM default export
import { createDatabase, Table } from 'dbweave';    // ESM named exports
const { createDatabase } = require('dbweave');      // CommonJS
```

Both entry points load the same copy of the library, so `instanceof` checks and shared state work across them.

## Your first database

```ts
const db = createDatabase({ adapter: 'json', config: { path: './data/app.json' } });

const id = await db.insert('users', { name: 'Ann', age: 30 });
await db.update('users', { age: 31 }, { _id: id });
const ann = await db.selectOne('users', { name: 'Ann' });
await db.close();
```

- Tables (and SQL columns) are created the first time you write to them.
- Every row gets an `_id`: an auto-increment number on SQL and file adapters, a string ObjectId on MongoDB, and a generated string on Redis unless you pass `_id` or `id`.
- Always `close()` when done. File adapters save on close, and network adapters release their pools.

## Configuration

`createDatabase({ adapter, config })` takes the adapter name and its config. All configs accept an optional `cache` (see [Caching and Hooks](Caching-and-Hooks)).

```ts
{ adapter: 'json',     config: { path, saveInterval?: 500, pretty?: false } }
{ adapter: 'toon',     config: { path, saveInterval?: 500 } }
{ adapter: 'zpack',    config: { path, autoFlush?: false, compression?: false, indexFields?: { table: ['field'] } } }
{ adapter: 'sqlite',   config: { path, wal?: true } }
{ adapter: 'mysql',    config: { host?, port?, username, password, database, poolSize?: 15 } }
{ adapter: 'postgres', config: { host?, port?, username, password, database, poolSize?: 10 } }
{ adapter: 'mongodb',  config: { url | uri | host+port, database } }
{ adapter: 'redis',    config: { url | host+port, password?, database?, keyPrefix?: 'app:', indexes? } }
```

Keep credentials out of code: read them from environment variables (`process.env.PG_PASSWORD`) or a config file that is not committed.

## Next

- [Querying](Querying): filtering, sorting and paging.
- [Typed Tables](Typed-Tables): compile-time checked queries.
- [Transactions](Transactions): atomic multi-step writes.
