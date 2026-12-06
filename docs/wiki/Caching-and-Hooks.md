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

- `select` and `selectOne` results are cached per table, keyed by `where` and options.
- Every write to a table (`insert`, `update`, `set`, `delete`, `bulkInsert`, `increment`, `decrement`) clears that table's cache, even if it changed 0 rows.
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
- `bulkInsert` runs `beforeInsert` and `afterInsert` once per row.
- Inside a transaction, `after*` hooks run only after commit, so they may use the database freely.

## Metrics

```ts
console.log(db.getMetrics()); // per-operation timings and cache hit/miss counts
```
