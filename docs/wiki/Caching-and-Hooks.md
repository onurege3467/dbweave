# Caching and Hooks

## Read cache

Add `cache` to any adapter's config:

```ts
createDatabase({
  adapter: 'postgres',
  config: { host, username, password, database, cache: { type: 'memory', max: 500, ttl: 60_000 } },
});
```

| Option | Default | Meaning |
|---|---|---|
| `type` | `'memory'` | `'memory'` (LRU per table) or `'redis'` |
| `max` | 500 | entries per table (memory) |
| `ttl` | 300000 | lifetime in ms |
| `host`, `port`, `password`, `db` | localhost:6379 | Redis cache server |
| `keyPrefix` | `'db_cache:'` | Redis key prefix |

- `select` and `selectOne` results are cached per table, keyed by `where` and options. Keys are built with object keys sorted at every depth, so `{ a, b }` and `{ b, a }` share an entry.
- **A write drops only the cached queries it can change.** Each cached query is stored with its `where`. Before an `update`, `delete`, `set`, `increment` or `decrement`, the cache reads the rows the write touches (only if the table has cached queries, at most 500 rows); after the write it drops the queries whose `where` matches one of those rows before or after the change, or the write's own `where`. `insert` and `bulkInsert` drop the queries the new rows match, and list queries such as `select('users')`. Other entries keep being served: updating `userID: 1` leaves the cached `userID: 2` alone, in this process and in every process sharing the Redis cache.
- The check errs towards dropping: text compares case- and trailing-space-insensitively (as MySQL's default collation does), `"1"` and `1` count as equal, and a `where` it cannot check exactly (`$gt`/`$lt` on text or dates, values JSON cannot hold) is always dropped.
- A write touching more than 500 rows, a failed row read, and transactions clear the whole table instead. The Redis cache never runs `KEYS`: a full clear moves the table to a new namespace in one command, and old entries expire by their TTL.
- A transaction clears every table it wrote to once it commits, before the held `after*` hooks run, and also after a rollback.
- A read that was in flight while the table was cleared does not store its (possibly stale) result.
- If the Redis cache server is unreachable, the cache falls back to memory.

## Hooks

```ts
db.on('beforeInsert', (table, row) => { row.createdAt = new Date(); });
db.on('afterInsert', async (table, row) => { await audit.log(table, row._id); });
```

| Hook | Data |
|---|---|
| `beforeInsert` | the row (mutations are saved) |
| `afterInsert` | the row with its `_id` |
| `beforeUpdate` | `{ data, where }` |
| `afterUpdate` | `{ affected }` |
| `beforeDelete` | the `where` |
| `afterDelete` | `{ affected }` |

- Hooks may be async; they are awaited in registration order.
- `after*` hooks are awaited: the write call resolves only after they finish, and a throwing hook rejects it (the write itself is already saved).
- `bulkInsert` runs `beforeInsert` and `afterInsert` once per row; `afterInsert` gets each row with its `_id`.
- `set` runs the insert hooks or the update hooks, depending on which it does.
- `increment` and `decrement` run no hooks.
- Every adapter follows this contract; a shared test suite checks it.
- Inside a transaction, `after*` hooks run only after commit, so they may use the database freely.

## Metrics

```ts
console.log(db.getMetrics()); // per-operation timings and cache hit/miss counts
```
