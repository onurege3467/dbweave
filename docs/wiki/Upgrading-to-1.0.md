# Upgrading to 1.0

dbweave 1.0 is the first release under this name (the project grew out of `zerohelper`). These are the behaviors to know if you used a pre-release build.

## Queries

- **One query core.** Every adapter now runs `where` through the same parser. Unknown operators (`$regex`, `$elemMatch`, …) throw instead of being passed to the database.
- **`null` only matches `null`.** `{ tag: null }` finds null or missing values, never the text `"null"`.
- **Numeric comparisons ignore non-numbers.** `{ age: { $gt: 10 } }` no longer treats `"abc"` as `0`.
- **`$in` / `$nin` with `null`** behave the same in SQL as in memory.
- **`fields: []` throws** on every adapter. Omit `fields` to get whole rows.
- **`limit: 0`** returns no rows everywhere (MongoDB used to treat it as "no limit").
- **Sorting** is a total order: numbers first (numerically), then text, then null/missing.

## Storage

- **Dates on MySQL and SQLite** are written as full ISO text (`2026-01-01T10:00:00.123Z`). Date filters still find rows written in the old `2026-01-01 10:00:00` form.
- **Redis keys** are `<prefix>r:<table>:<id>` for rows and `<prefix>i:<table>` for id sets, with table and field names URL-encoded. Run `reindex(table)` after adding `indexes`.
- **ZPack `null`** is stored as a missing field, not the text `"null"`.

## New

- `transaction()` on every adapter except Redis. See [Transactions](Transactions).
- `db.table<T>()` typed tables. See [Typed Tables](Typed-Tables).
- `count`, `exists`, `orderBy`, `limit`, `offset`, `fields`.
- Redis secondary indexes.
- ESM entry point next to CommonJS.
