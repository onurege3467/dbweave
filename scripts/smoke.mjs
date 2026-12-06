// Loads the built package by its own name through both entry points.
import assert from 'node:assert';
import { createRequire } from 'node:module';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const esm = await import('dbweave');
const cjs = createRequire(import.meta.url)('dbweave');

assert.strictEqual(typeof esm.createDatabase, 'function');
assert.strictEqual(esm.default, cjs.default);
assert.strictEqual(esm.IDatabase, cjs.IDatabase, 'ESM and CJS must share one copy');
for (const k of Object.keys(cjs)) if (k !== '__esModule') assert.ok(k in esm, `ESM entry misses "${k}"`);

const file = fileURLToPath(new URL('../dist/.smoke.json', import.meta.url)); // a real path on Windows and with spaces too
const db = esm.createDatabase({ adapter: 'json', config: { path: file } });
assert.ok(db instanceof cjs.IDatabase);
await db.close();
rmSync(file, { force: true });
console.log('smoke: ok');
