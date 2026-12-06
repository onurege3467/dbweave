# CLI

```bash
npx dbweave --help
```

The CLI reads `dbweave.config.json` from the current directory; pass `-c <file>` to use another. The file holds the same object you pass to `createDatabase`:

```json
{ "adapter": "sqlite", "config": { "path": "./app.db" } }
```

`npx dbweave init` creates it interactively.

| Command | Does |
|---|---|
| `dbweave init` | create a config file |
| `dbweave db test` | check the connection |
| `dbweave db stats` | tables, row counts and metrics |
| `dbweave db seed` | insert fake rows (see [Seeder](Migrations-and-Seeder#seeder)) |
| `dbweave db backup` / `restore` | dump to and load from a file |
| `dbweave db export` / `import` | a table as JSON or CSV |
| `dbweave make migration <name>` | create a migration file |
| `dbweave migration migrate` / `rollback` / `status` | [migrations](Migrations-and-Seeder) |
| `dbweave cache stats` / `clear` | the read cache |
| `dbweave zpack vacuum` | compact a ZPack file |
| `dbweave repl` | an interactive shell with `db` in scope |

Every command has `--help` for its options.
