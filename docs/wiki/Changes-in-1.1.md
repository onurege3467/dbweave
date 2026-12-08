# Changes in 1.1

## 1.2.1

- Fix (SQLite, MySQL): `increment`/`decrement` on a field that is NULL (or missing) left it NULL; it now starts from 0, as in the other adapters.
- Fix (MongoDB): `update` returned only the rows whose values changed; it now returns the rows the where matched, as the other adapters do.
- Tests: `tests/conformance.spec.ts` runs the same random write/query sequences on every adapter, with and without the cache, against a reference model (`npm run test:conformance`; CI runs 50 seeds per push and 300 nightly).
- Fix (MySQL): queries ran as cached prepared statements, which keep the parameter type of their first run. After `{ userID: 101 }`, a later `{ userID: 'u2' }` on the same column compared as a number, so `select` returned every non-numeric row and `delete`/`update` failed with "Truncated incorrect DOUBLE value". Parameters are now escaped by the client (`query`), so each call compares with its own value type.
- Fix: a cached query with a number value (e.g. `{ userID: 101 }`) was dropped by every write of a row whose field held text, whatever the text. Number and text now count as a match only when they compare equal numerically (`'101'`, `'101a'`, `'101.0'`).

## 1.2.0: row-level cache invalidation

- A write no longer clears its table's whole cache: only the cached queries it can change are dropped (see Caching and Hooks). When the table has cached queries, `update`/`delete`/`set`/`increment` read the affected rows first (up to 500), and `insert` reads the new row back by id. `bulkInsert` still clears the table.
- The Redis cache uses a new key namespace (`v2`); 1.1 entries are never read and expire by their TTL. The cache needs `EVAL` (Lua) on the Redis server.
- **Upgrading with a shared Redis cache:** 1.1 and 1.2 do not invalidate each other's entries. A 1.1 write does not drop 1.2 entries, and a 1.2 write does not drop 1.1 entries. A separate `keyPrefix` does not change this. While both versions can write to the same database, either stop every 1.1 process before starting 1.2, or run the mixed fleet without the cache (`cache` unset) and turn it on once only 1.2 is running.

1.1 is a drop-in upgrade. Behavior changes are listed so nothing surprises you.

## 1.1.1: hosted servers

- New `ssl` option on every network adapter; Neon, PlanetScale and other hosted servers that require TLS now connect.
- `url` / `uri` now work for mysql and postgres (they were ignored).
- MongoDB sends `username` / `password` from a host/port config; 1.1.0 connected without them.
- Redis (adapter and cache) sends `username`; the cache also accepts `url`.
- With a `url`, Redis no longer adds a separate `username` / `password`: put credentials in the URL. `ssl` on Mongo also overrides URL options that would skip certificate checks.

## Safer files

- **JSON and TOON never overwrite a file they could not read.** A corrupt or unreadable file is an error on every call, and the file is left untouched. Only a missing or empty file starts an empty database. (1.0 started with `{}` and could replace your data on the next save.)
- **JSON and TOON save atomically**: the data goes to a temp file that is renamed over the target, so a crash mid-save leaves the old file whole.

## ZPack format 2

- Values keep their types after reopen; 1.0 read everything back as text.
- No more 255-byte key/value or 64 KiB row limits.
- Compression has its own `compression` option; 1.0 tied it to `cache`.
- Updates rewrite the row under the same document id; 1.0 left the old version live in the file.
- `close()` throws when it fails instead of hiding the error.
- Old files still open and work. Run `vacuum()` to upgrade them. See [Adapters](Adapters#zpack).

## Hooks: one contract everywhere

- `afterUpdate` and `afterDelete` now run on SQLite, MySQL, PostgreSQL, MongoDB and Redis too (1.0 ran them only on the file adapters).
- JSON and TOON await `after*` hooks.
- ZPack `set` runs hooks, and `bulkInsert` gives `afterInsert` full rows with `_id` on every adapter.
- See [Caching and Hooks](Caching-and-Hooks#hooks).

## Other

- Redis `count()` without a condition is one `SCARD`.
- The Redis cache invalidates with a per-table version (`INCR`) instead of `KEYS` + `DEL`.
- Cache keys ignore object key order at every depth.
- The CLI no longer depends on `chalk`, `inquirer` or `ora`. dbweave now installs only `commander` and `lru-cache`.
