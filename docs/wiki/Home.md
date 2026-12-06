<p align="center"><img src="https://raw.githubusercontent.com/onurege3467/dbweave/main/assets/logo.svg" alt="dbweave" width="300"></p>

**dbweave** gives JSON, SQLite, MySQL, PostgreSQL, MongoDB, Redis, ZPack and TOON one API: the same `select`, `insert`, `update`, `transaction` and query operators everywhere, checked by one shared test suite.

## Pages

| Page | What it covers |
|---|---|
| [Getting Started](Getting-Started) | install, first database, configuration |
| [Querying](Querying) | operators, sorting, paging, projection, equality rules |
| [Typed Tables](Typed-Tables) | `db.table<T>()` and what it checks |
| [Transactions](Transactions) | the callback API and how each adapter implements it |
| [Adapters](Adapters) | every adapter's config, storage and limits |
| [Caching and Hooks](Caching-and-Hooks) | read cache, lifecycle hooks, metrics |
| [Migrations and Seeder](Migrations-and-Seeder) | schema migrations and fake data |
| [CLI](CLI) | the `dbweave` command |
| [Upgrading to 1.0](Upgrading-to-1.0) | behavior that changed |

## At a glance

```ts
import { createDatabase } from 'dbweave';

const db = createDatabase({ adapter: 'postgres', config: { host: 'localhost', username: 'app', password: 'secret', database: 'app' } });

await db.transaction(async tx => {
  const id = await tx.insert('orders', { user: 7, total: 42 });
  await tx.decrement('users', { credit: 42 }, { _id: 7 });
});

const recent = await db.select('orders', { total: { $gte: 10 } }, { orderBy: { _id: 'desc' }, limit: 20 });
```
