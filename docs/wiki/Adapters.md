# Adapters

| Adapter | Driver | Storage | Transactions |
|---|---|---|---|
| [json](#json) | none | one JSON file, held in memory | yes |
| [toon](#toon) | none | one TOON file, held in memory | yes |
| [zpack](#zpack) | none | append-only binary file | yes |
| [sqlite](#sqlite) | `sqlite3` | SQLite database file | yes |
| [mysql](#mysql) | `mysql2` | MySQL / MariaDB server | yes |
| [postgres](#postgres) | `pg` | PostgreSQL server | yes |
| [mongodb](#mongodb) | `mongodb` | MongoDB server | yes (replica set) |
| [redis](#redis) | `redis` | Redis server | no |

## json

```ts
{ adapter: 'json', config: { path: './data.json', saveInterval: 500, pretty: false } }
```

All data lives in memory and is written to the file `saveInterval` ms after the last change, on `close()`, and synchronously on process exit. Writes are queued, so concurrent calls never interleave. Best for small data sets (up to a few hundred thousand rows).

## toon

```ts
{ adapter: 'toon', config: { path: './data.toon', saveInterval: 500 } }
```

Same model as `json`, stored in TOON: a compact, human-readable format that writes tables as header + rows. `toonStringify` and `toonParse` are exported for use on their own.

## zpack

```ts
{ adapter: 'zpack', config: { path: './data.zpack', autoFlush: false, compression: false, indexFields: { users: ['email'] } } }
```

An append-only binary log with an index footer. Each row is one JSON document, so values keep their types (numbers, booleans, arrays, objects) across reopen, and keys, values and rows have no small size limits (a row can be up to 4 GiB).

- An update appends the row again under the same document id; `vacuum()` rewrites the file without old versions.
- `indexFields` keeps in-memory secondary indexes for fast equality lookups.
- `autoFlush: true` writes the index footer after every write (slower, but the file is always ready to open fast).
- `compression: true` deflates each new row. It is independent of `cache`, and a file can mix compressed and plain rows.
- A torn record at the end of the file (crash mid-write) is cut off on the next open.

**Format versions.** Files written by 1.1+ start with a `ZPK2` header (format 2). Files from 1.0 and earlier (format 1) still open: their values read back as text, new writes keep format 1 and are checked against its limits (255-byte keys and values, 64 KiB rows). `await db.vacuum()` (or `dbweave zpack vacuum`) upgrades a file to format 2; `await db.format()` tells which one is open.

## sqlite

```ts
{ adapter: 'sqlite', config: { path: './app.db', wal: true } }
```

WAL mode is on by default. Tables and columns are created on first write, as TEXT, with numeric reads and sorts handled by the query core. `bulkInsert` runs as one transaction. A raw `query(sql, params)` method is available.

## Hosted servers: TLS, URLs and credentials

Every network adapter (mysql, postgres, mongodb, redis, and the redis cache) takes the same connection options:

- `ssl`: `true` turns TLS on with certificate checks; an object is handed to the driver as its TLS options (`{ rejectUnauthorized: false }`, `{ ca }`, Mongo's `{ tlsCAFile }`). Hosted servers such as Neon, PlanetScale, Atlas and Upstash need it.
- `url` (or `uri`): a connection string used instead of host/port/credentials. For mysql and postgres the database is the one it names and is not created for you.
- `username` / `password`: sent by every adapter, Mongo and Redis included, when no `url` is given. A URL carries its own credentials; separate ones are not added to it.

```ts
{ adapter: 'postgres', config: { host: 'ep-xxx.neon.tech', port: 5432, username, password, database: 'app', ssl: true } }
{ adapter: 'postgres', config: { url: process.env.DATABASE_URL, ssl: true } }
```

## mysql

```ts
{ adapter: 'mysql', config: { host: 'localhost', port: 3306, username, password, database, poolSize: 15 } }
```

The database is created if it does not exist. New columns are TEXT. Uses a connection pool; `query(sql, params)` runs raw SQL and retries on "too many connections".

## postgres

```ts
{ adapter: 'postgres', config: { host: 'localhost', port: 5432, username, password, database, poolSize: 10 } }
```

The database is created if it does not exist. Column types come from the first value written (`INTEGER`, `DOUBLE PRECISION`, `BOOLEAN`, `TIMESTAMP`, `JSONB`, `TEXT`). A column first seen with `null`, or only in a read, is `TEXT`. `increment` still works on it, but numbers come back as text. `bulkInsert` is one statement per run of same-shaped rows, inside a transaction.

## mongodb

```ts
{ adapter: 'mongodb', config: { url: 'mongodb://localhost:27017', database: 'app' } }
```

`_id` is returned as a string and accepted as a string in queries. Values compare by type: `1` does not equal `"1"`. Transactions need a replica set (a single-node replica set is fine for development).

## redis

```ts
{ adapter: 'redis', config: { url: 'redis://localhost:6379', keyPrefix: 'app:', indexes: { users: ['email', 'role'] } } }
```

Each row is a JSON string. Every table keeps a set of its row ids, so no `KEYS` scans are needed. A query on `_id` reads one key. Other queries load the whole table unless a secondary index applies.

### Secondary indexes

List the fields you filter on in `indexes`. Plain values, `$eq` and `$in` on an indexed field then read only the matching ids. Indexes are written in the same `MULTI` as the row, and `increment` updates them atomically under `WATCH`. Values are indexed by their text form (Dates as ISO), so lookups follow the same loose equality as queries. Null and missing values are not indexed; those lookups fall back to a scan.

After adding an index for a table that already has rows, rebuild it:

```ts
import type { RedisDatabase } from 'dbweave';
await (db as RedisDatabase).reindex('users');
```

`reindex` adds missing entries first and only then removes stale ones, so queries stay correct while it runs.

## Writing your own

Extend `IDatabase` and implement its abstract methods. Run the shared suite in `tests/adapters.spec.ts` against it to check it matches the other adapters.
