# Migrations and Seeder

## Migrations

```ts
import { MigrationManager } from 'dbweave';

const mm = new MigrationManager(db, { migrationsDir: './migrations', migrationsTable: 'migrations' });
mm.createMigration('add_admin_user');  // writes ./migrations/<timestamp>_add_admin_user.ts
await mm.migrate();                    // runs every pending migration in file-name order
await mm.rollback(1);                  // undoes the last one
```

A migration file exports `up` and `down`:

```ts
import type { IDatabase } from 'dbweave';

export const up = async (db: IDatabase) => {
  await db.insert('users', { name: 'admin', role: 'admin' });
};

export const down = async (db: IDatabase) => {
  await db.delete('users', { name: 'admin' });
};
```

Executed migrations are recorded in the `migrations` table. Files are loaded with `require`: plain `.js` works anywhere. For `.ts` files, run under a TypeScript loader such as `tsx` or `ts-node`.

The CLI wraps the same API: `npx dbweave make migration <name>`, then `npx dbweave migration migrate`.

## Seeder

```ts
import { DataSeeder } from 'dbweave';

await new DataSeeder(db).seed('users', 100, {
  name:  { type: 'string', length: 8 },
  email: { type: 'email' },
  age:   { type: 'number', min: 18, max: 80 },
  role:  { type: 'pick', values: ['admin', 'user', 'guest'] },
  vip:   { type: 'boolean' },
  joined:{ type: 'date' },
});
```

| Type | Generates |
|---|---|
| `string` | random letters and digits (`length`, default 8) |
| `number` | integer between `min` and `max` (default 0–1000) |
| `email` | a random address |
| `id` | a random id string |
| `date` | a random date |
| `boolean` | `true` or `false` |
| `pick` | one of `values` |

Rows are written with `bulkInsert`, so hooks run for each of them.
