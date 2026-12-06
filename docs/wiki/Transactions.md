# Transactions

```ts
const orderId = await db.transaction(async tx => {
  const id = await tx.insert('orders', { user: 7, total: 42 });
  await tx.decrement('users', { credit: 42 }, { _id: 7 });
  const user = await tx.selectOne('users', { _id: 7 });
  if (user.credit < 0) throw new Error('not enough credit'); // everything above is undone
  return id;
});
```

## Rules

- Everything done through `tx` commits together. If the callback throws, all of it rolls back and the error is rethrown.
- `transaction` resolves to the callback's return value.
- Reads through `tx` see the transaction's own writes.
- `after*` hooks (`afterInsert`, …) are held and run only once the transaction has committed. `before*` hooks run immediately.
- `tx.transaction(fn)` inside a transaction joins the open one; there are no savepoint-level nested transactions.
- **Use `tx` inside the callback, never `db`.** On SQLite, JSON, TOON and ZPack every other operation waits until the transaction ends. A call on `db` from inside the callback would wait for the transaction it belongs to and never finish.
- A failing `COMMIT` (for example a deferred foreign key on SQLite) rolls back, and the error is thrown.
- The read cache is cleared for every table the transaction wrote, before the held hooks run.

## Per adapter

| Adapter | Mechanism | Notes |
|---|---|---|
| PostgreSQL | one pooled client, `BEGIN` / `COMMIT` | Tables and columns created inside are transactional too. If a statement fails, Postgres aborts the transaction; dbweave reports this as an error instead of a silent rollback. |
| MySQL | one pooled connection | MySQL commits implicitly on DDL, so tables and columns the transaction needs are created on a separate connection and remain after a rollback. Adding a column to a table the same transaction already wrote to is refused after 5 seconds: write a row with that column before the transaction. |
| SQLite | `BEGIN IMMEDIATE` on the single connection | Other operations, raw `query()` included, wait for the transaction. Inside it, use `tx.query()` for raw SQL. |
| MongoDB | a session transaction | Needs a replica set or a sharded cluster; a standalone server rejects it. |
| JSON, TOON | snapshot and restore in memory | Nothing uncommitted is written to disk, even if the process exits mid-transaction. |
| ZPack | writes appended behind an undo marker (`<file>.tx`) | Rollback truncates the file back; the next open after a crash does the same. `vacuum` is refused inside a transaction. Durability relies on syncing the directory; where the OS cannot (Windows), the marker is only as durable as the file system makes it. |
| Redis | not supported | Redis cannot roll back, so `transaction` throws. Each single operation is atomic on its own. |

## Isolation

SQL servers use their default isolation level (Postgres: read committed, MySQL: repeatable read). Single-connection and in-memory adapters run transactions one after another, so they are serializable.
