// Loads the built package by its own name through both entry points.
import assert from 'node:assert';
import { createRequire } from 'node:module';
import { rmSync } from 'node:fs';

const esm = await import('dbweave');
const cjs = createRequire(import.meta.url)('dbweave');

assert.strictEqual(typeof esm.createDatabase, 'function');
assert.strictEqual(esm.default, cjs.default);
assert.strictEqual(esm.IDatabase, cjs.IDatabase, 'ESM and CJS must share one copy');
for (const k of Object.keys(cjs)) if (k !== '__esModule') assert.ok(k in esm, `ESM entry misses "${k}"`);

const db = esm.createDatabase({ adapter: 'json', config: { path: new URL('../dist/.smoke.json', import.meta.url).pathname } });
assert.ok(db instanceof cjs.IDatabase);
await db.close();
rmSync(new URL('../dist/.smoke.json', import.meta.url), { force: true });
console.log('smoke: ok');
