// Usage: npm run build && node bench/run.js [adapter ...]
// Uses the same databases as `npm run db:up` (.env.test).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDatabase } = require('../dist');

const N = Number(process.env.BENCH_N || 1000);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dbweave-bench-'));
const configs = {
  json: { path: path.join(tmp, 'b.json') },
  zpack: { path: path.join(tmp, 'b.zpack') },
  sqlite: { path: path.join(tmp, 'b.sqlite') },
  mysql: { host: '127.0.0.1', port: 3407, username: 'root', password: 'dbweave', database: 'dbweave_bench' },
  postgres: { host: '127.0.0.1', port: 5433, username: 'dbweave', password: 'dbweave', database: 'dbweave_bench' },
  mongodb: { uri: 'mongodb://127.0.0.1:27018', database: 'dbweave_bench' },
  redis: { url: 'redis://127.0.0.1:6380' },
};

async function time(label, fn) {
  const t = process.hrtime.bigint();
  await fn();
  const ms = Number(process.hrtime.bigint() - t) / 1e6;
  return [label, Math.round(ms)];
}

(async () => {
  const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(configs);
  const rows = [];
  for (const name of names) {
    const db = createDatabase({ adapter: name, config: configs[name] });
    const t = 'bench_' + Date.now();
    const r = { adapter: name };
    const ids = [];
    for (const [k, v] of [
      await time('insert', async () => { for (let i = 0; i < N; i++) ids.push(await db.insert(t, { n: i, name: 'u' + i })); }),
      await time('selectOne', async () => { for (let i = 0; i < N; i++) await db.selectOne(t, { n: i }); }),
      await time('update', async () => { for (let i = 0; i < N; i++) await db.update(t, { name: 'x' }, { n: i }); }),
      await time('increment', async () => { for (let i = 0; i < N; i++) await db.increment(t, { n: 1 }, { _id: ids[i] }); }),
      await time('bulkInsert', () => db.bulkInsert(t, Array.from({ length: N * 5 }, (_, i) => ({ n: i, name: 'b' + i })))),
    ]) r[k] = v;
    await db.delete(t, {}).catch(() => {});
    await db.close();
    rows.push(r);
  }
  console.log(`N=${N} (ms, lower is better)`);
  console.table(rows);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(0);
})();
