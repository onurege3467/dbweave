import dotenv from 'dotenv'
import path from 'path';
import fs from 'fs';
import createDatabase, { IDatabase } from '../src';
import { DatabaseOptions } from '../src';
dotenv.config({ path: process.env.DOTENV_PATH || '.env' });
// Test edilecek adaptörlerin listesini hazırla
const adaptersToTest: { name: string; options: DatabaseOptions; setup?: () => Promise<void>; teardown?: () => Promise<void> }[] = [];

// Helper to cast config safely for tests
const createOption = (adapter: any, config: any): DatabaseOptions => ({ adapter, config } as any);

// 1. MySQL Configuration
if (process.env.TEST_MYSQL_ENABLED === 'true') {
  if (process.env.MYSQL_USER) {
    adaptersToTest.push({
      name: 'MySQL',
      options: createOption('mysql', {
        host: process.env.MYSQL_HOST,
        port: Number(process.env.MYSQL_PORT),
        username: process.env.MYSQL_USER,
        password: process.env.MYSQL_PASSWORD,
        database: process.env.MYSQL_DB,
        poolSize: 5,
      })
    });
  } else {
    console.warn('⚠ MySQL enabled but MYSQL_USER is missing. Skipping MySQL tests.');
  }
}

// 2. PostgreSQL Configuration
if (process.env.TEST_POSTGRES_ENABLED === 'true') {
  if (process.env.PG_USER) {
    adaptersToTest.push({
      name: 'PostgreSQL',
      options: createOption('postgres', {
        host: process.env.PG_HOST,
        port: Number(process.env.PG_PORT),
        username: process.env.PG_USER,
        password: process.env.PG_PASSWORD,
        database: process.env.PG_DB,
        poolSize: 50, // Increased for concurrent tests
      })
    });
  } else {
    console.warn('⚠ PostgreSQL enabled but PG_USER is missing. Skipping PostgreSQL tests.');
  }
}

// 3. MongoDB Configuration
if (process.env.TEST_MONGODB_ENABLED === 'true') {
  if (process.env.MONGO_URI) {
    adaptersToTest.push({
      name: 'MongoDB',
      options: createOption('mongodb', {
        uri: process.env.MONGO_URI,
        collection: 'test_collection'
      })
    });
  } else {
    console.warn('⚠ MongoDB enabled but MONGO_URI is missing. Skipping MongoDB tests.');
  }
}

// 4. Redis Configuration
if (process.env.TEST_REDIS_ENABLED === 'true') {
  if (process.env.REDIS_URI) {
    adaptersToTest.push({
      name: 'Redis',
      options: createOption('redis', {
        url: process.env.REDIS_URI
      })
    });
  } else {
    console.warn('⚠ Redis enabled but REDIS_URI is missing. Skipping Redis tests.');
  }
}

// 5. SQLite Configuration
if (process.env.TEST_SQLITE_ENABLED === 'true') {
  const sqlitePath = process.env.SQLITE_FILE || './test.sqlite';
  adaptersToTest.push({
    name: 'SQLite',
    options: createOption('sqlite', {
      path: sqlitePath
    }),
    teardown: async () => {
      if (fs.existsSync(sqlitePath)) fs.unlinkSync(sqlitePath);
    }
  });
}

// 6. JSON Database Configuration
if (process.env.TEST_JSON_ENABLED === 'true') {
  const jsonPath = process.env.JSON_DB_FILE || './test_db.json';
  adaptersToTest.push({
    name: 'JSON Database',
    options: createOption('json', {
      path: jsonPath
    }),
    teardown: async () => {
      if (fs.existsSync(jsonPath)) fs.unlinkSync(jsonPath);
    }
  });
}

// 7. ZPack Configuration
if (process.env.TEST_ZPACK_ENABLED === 'true') {
  const zpackPath = process.env.ZPACK_FILE || './test_db.zpack';
  adaptersToTest.push({
    name: 'ZPack',
    options: createOption('zpack', {
      path: zpackPath
    }),
    teardown: async () => {
      if (fs.existsSync(zpackPath)) fs.unlinkSync(zpackPath);
    }
  });
}

// --- MASTER TEST SUITE ---
describe('Database Adapters Integration Tests', () => {
  jest.setTimeout(120000); // 120s global timeout for DB tests

  if (adaptersToTest.length === 0) {
    console.warn('⚠ No database adapters enabled in .env. Skipping DB tests.');
    it('should skip if no adapters enabled', () => {
      expect(true).toBe(true);
    });
    return;
  }

  adaptersToTest.forEach(({ name, options, setup, teardown }) => {
    describe(`Adapter: ${name}`, () => {
      let db: IDatabase;
      const testTable = 'users_test_' + Date.now() + '_' + Math.floor(Math.random() * 1000);

      beforeAll(async () => {
        if (setup) await setup();

        // Veritabanı bağlantısını oluştur
        try {
          db = createDatabase(options);
          // Bağlantı testi için (bazı adaptörler lazy connect olabilir, bu yüzden explicit connect yoksa bir işlem yaparız)
        } catch (error) {
          console.error(`Failed to init ${name}:`, error);
          throw error;
        }
      });

      afterAll(async () => {
        try {
          if (db) await db.close();
          if (teardown) await teardown();
        } catch (error: any) {
          console.warn(`[${name}] Teardown warning:`, error.message);
        }
      });

      beforeEach(async () => {
        // Her testten önce tabloyu temizle
        try {
          await db.delete(testTable, {});
        } catch (e) {
          // Tablo yoksa veya bağlantı gittiyse hata verebilir
        }
      }, 20000); // Increased setup timeout

      it('should insert a new record', async () => {
        const user = { name: 'Onur', age: 25, email: 'onur@example.com' };
        await db.insert(testTable, user);

        const result = await db.selectOne(testTable, { name: 'Onur' });
        expect(result).toBeDefined();
        expect(result).toMatchObject({ name: 'Onur', age: 25 });
      });

      it('should select multiple records', async () => {
        await db.bulkInsert(testTable, [
          { name: 'A', age: 20 },
          { name: 'B', age: 30 },
          { name: 'A', age: 40 }
        ]);

        const results = await db.select(testTable, { name: 'A' });
        expect(results).toHaveLength(2);
        const ages = results.map((r: any) => r.age).sort();
        expect(ages).toEqual([20, 40]); // JSON DB sayıları string tutabilir mi? Kontrol et
      });

      it('should update a record', async () => {
        await db.insert(testTable, { name: 'OldName', age: 50 });

        const updateCount = await db.update(testTable, { name: 'NewName' }, { name: 'OldName' });

        // Not: Bazı NoSQL/JSON adaptörleri count dönmeyebilir, implementation detayına göre değişir.
        // Ama veri değişmeli.

        const updated = await db.selectOne(testTable, { name: 'NewName' });
        expect(updated).toBeDefined();
        expect(updated?.age).toBe(50);

        const old = await db.selectOne(testTable, { name: 'OldName' });
        expect(old).toBeNull();
      });

      it('should delete a record', async () => {
        await db.insert(testTable, { name: 'ToDelete' });
        await db.delete(testTable, { name: 'ToDelete' });

        const check = await db.selectOne(testTable, { name: 'ToDelete' });
        expect(check).toBeNull();
      });

      it('should increment a value', async () => {
        await db.insert(testTable, { name: 'Gamer', score: 10 });
        await db.increment(testTable, { score: 5 }, { name: 'Gamer' });

        const result = await db.selectOne(testTable, { name: 'Gamer' });
        expect(Number(result?.score)).toBe(15);
      });

      it('should decrement a value', async () => {
        await db.insert(testTable, { name: 'Gamer2', score: 10 });
        await db.decrement(testTable, { score: 3 }, { name: 'Gamer2' });

        const result = await db.selectOne(testTable, { name: 'Gamer2' });
        expect(Number(result?.score)).toBe(7);
      });

      it('should handle set (upsert) operation', async () => {
        // Case 1: Insert because not exists
        await db.set(testTable, { id: 999, val: 'created' }, { id: 999 });
        const created = await db.selectOne(testTable, { id: 999 });
        expect(created?.val).toBe('created');

        // Case 2: Update because exists
        await db.set(testTable, { val: 'updated' }, { id: 999 });
        const updated = await db.selectOne(testTable, { id: 999 });
        expect(updated?.val).toBe('updated');
      });

      // ZPack gibi bazı adaptörler bulk insert desteklemeyebilir, ama interface'de var.
      it('should support bulk insert', async () => {
        const users = [];
        for (let i = 0; i < 10; i++) users.push({ id: i, type: 'bot' });

        await db.bulkInsert(testTable, users);

        const all = await db.select(testTable, { type: 'bot' });
        expect(all.length).toBeGreaterThanOrEqual(10);
      });

      it('should keep every column when bulk rows have different shapes', async () => {
        await db.bulkInsert(testTable, [{ kind: 'shape', label: 'A' }, { kind: 'shape', label: 'B', extra: 'x' }]);
        const rows = await db.select(testTable, { kind: 'shape' });
        expect(rows).toHaveLength(2);
        expect(rows.find((r: any) => r.label === 'B').extra).toBe('x');
      });

      it('should support query operators', async () => {
        await db.bulkInsert(testTable, [
          { kind: 'op', name: 'Alice', age: 30, role: 'admin' },
          { kind: 'op', name: 'bob', age: 9, role: 'user', tag: 'x' },
          { kind: 'op', name: 'Carol', age: 45, role: 'guest' },
        ]);
        const names = async (where: any) => (await db.select(testTable, { kind: 'op', ...where })).map((r: any) => r.name).sort();
        expect(await names({ age: { $gt: 10 } })).toEqual(['Alice', 'Carol']);
        expect(await names({ age: { $gte: 9, $lt: 31 } })).toEqual(['Alice', 'bob']);
        expect(await names({ role: { $ne: 'admin' } })).toEqual(['Carol', 'bob']);
        expect(await names({ role: { $in: ['admin', 'user'] } })).toEqual(['Alice', 'bob']);
        expect(await names({ role: { $nin: ['admin'] } })).toEqual(['Carol', 'bob']);
        expect(await names({ tag: { $exists: true } })).toEqual(['bob']);
        expect(await names({ name: { $like: 'a%' } })).toEqual(['Alice']);
        expect(await names({ $or: [{ role: 'admin' }, { age: { $gt: 40 } }] })).toEqual(['Alice', 'Carol']);
        expect(await db.update(testTable, { role: 'senior' }, { kind: 'op', age: { $gte: 30 } })).toBe(2);
        expect(await db.delete(testTable, { kind: 'op', age: { $lt: 10 } })).toBe(1);
        expect(await names({})).toEqual(['Alice', 'Carol']);
      });

      it('should sort, page, project, count and check existence', async () => {
        await db.bulkInsert(testTable, [
          { kind: 'pg', name: 'c', score: 10 },
          { kind: 'pg', name: 'a', score: 9 },
          { kind: 'pg', name: 'd', score: 100 },
          { kind: 'pg', name: 'b', score: 9 },
        ]);
        const w = { kind: 'pg' };
        const names = (rows: any[]) => rows.map(r => r.name);
        // numeric order even where columns are TEXT (10 after 9, 100 last)
        expect(names(await db.select(testTable, w, { orderBy: { score: 'asc', name: 'asc' } }))).toEqual(['a', 'b', 'c', 'd']);
        expect(names(await db.select(testTable, w, { orderBy: { score: 'desc', name: 'desc' } }))).toEqual(['d', 'c', 'b', 'a']);
        expect(names(await db.select(testTable, w, { orderBy: 'name', limit: 2, offset: 1 }))).toEqual(['b', 'c']);
        expect(names(await db.select(testTable, w, { orderBy: 'name', offset: 3 }))).toEqual(['d']);
        const [projected] = await db.select(testTable, w, { orderBy: 'name', limit: 1, fields: ['name'] });
        expect(projected).toEqual({ name: 'a' });
        expect((await db.selectOne(testTable, w, { orderBy: { score: 'desc' } })).name).toBe('d');
        expect(await db.count(testTable, w)).toBe(4);
        expect(await db.count(testTable, { kind: 'pg', score: { $gt: 9 } })).toBe(2);
        expect(await db.exists(testTable, { kind: 'pg', name: 'b' })).toBe(true);
        expect(await db.exists(testTable, { kind: 'pg', name: 'zzz' })).toBe(false);
      });

      it('should run insert hooks for bulk rows', async () => {
        const seen: any[] = [];
        const before = (_t: string, row: any) => { if (row.kind === 'hooked') row.stamped = 'yes'; };
        const after = (_t: string, row: any) => { if (row.kind === 'hooked') seen.push(row); };
        db.on('beforeInsert', before);
        db.on('afterInsert', after);
        await db.bulkInsert(testTable, [{ kind: 'hooked' }, { kind: 'hooked' }]);
        const rows = await db.select(testTable, { kind: 'hooked' });
        expect(rows).toHaveLength(2);
        expect(rows.every((r: any) => r.stamped === 'yes')).toBe(true);
        expect(seen).toHaveLength(2);
        const hooks = (db as any).hooks ?? (db as any).db?.hooks;
        hooks.beforeInsert.splice(hooks.beforeInsert.indexOf(before), 1);
        hooks.afterInsert.splice(hooks.afterInsert.indexOf(after), 1);
      });

      describe('Same results on every adapter', () => {
        const t = testTable + '_rv';
        const names = async (where: any) => (await db.select(t, where, { orderBy: 'k' })).map((r: any) => r.k);

        beforeEach(async () => {
          await db.delete(t, {}).catch(() => {});
          await db.bulkInsert(t, [{ k: 'a', tag: 'a', age: '9' }, { k: 'b', tag: 'b', age: '20' }, { k: 'c', tag: null, age: 'abc' }]);
        });

        it('treats null in $in / $nin like the in-memory matcher', async () => {
          expect(await names({ tag: { $in: [null] } })).toEqual(['c']);
          expect(await names({ tag: { $in: [null, 'a'] } })).toEqual(['a', 'c']);
          expect(await names({ tag: { $nin: [null, 'a'] } })).toEqual(['b']);
          expect(await names({ tag: { $nin: ['a'] } })).toEqual(['b', 'c']);
        });

        it('stores null as null, not as the text "null"', async () => {
          expect(await names({ tag: null })).toEqual(['c']);
          expect(await names({ tag: 'null' })).toEqual([]);
          expect(await names({ tag: { $exists: false } })).toEqual(['c']);
        });

        if (name !== 'MongoDB') { // MongoDB compares by type: a number operand never matches text
          it('compares numeric text numerically, never treating other text as 0', async () => {
            expect(await names({ age: { $gt: 10 } })).toEqual(['b']);
            expect(await names({ age: { $lt: 10 } })).toEqual(['a']);
            expect(await names({ age: { $gt: -1 } })).toEqual(['a', 'b']);
          });
        }

        it('returns nothing for limit 0 and rejects an empty fields list', async () => {
          expect(await db.select(t, {}, { limit: 0 })).toEqual([]);
          await expect(db.select(t, {}, { fields: [] })).rejects.toThrow(/fields/);
        });
      });

      describe('Transactions', () => {
        const txTable = testTable + '_tx';
        const hookLog: string[] = [];
        let hooked = false;

        beforeEach(async () => {
          if (!hooked) { db.on('afterInsert', (t, d) => { if (t === txTable) hookLog.push(d.name); }); hooked = true; }
          await db.delete(txTable, {}).catch(() => {});
          // the table exists before any transaction (MySQL commits implicitly on DDL)
          await db.insert(txTable, { name: 'seed', n: 1 });
          hookLog.length = 0;
        });

        if (name === 'Redis') {
          it('rejects transactions explicitly', async () => {
            await expect(db.transaction(async () => 1)).rejects.toThrow(/does not support transactions/);
          });
          return;
        }

        it('commits every write together and runs after* hooks only after commit', async () => {
          const res = await db.transaction(async tx => {
            await tx.insert(txTable, { name: 'a', n: 2 });
            await tx.bulkInsert(txTable, [{ name: 'b', n: 3 }, { name: 'c', n: 4 }]);
            await tx.increment(txTable, { n: 10 }, { name: 'seed' });
            expect(await tx.count(txTable)).toBe(4); // reads inside see the transaction's own writes
            expect(hookLog).toEqual([]);
            return 'done';
          });
          expect(res).toBe('done');
          expect(hookLog).toEqual(['a', 'b', 'c']);
          expect(await db.count(txTable)).toBe(4);
          expect(Number((await db.selectOne(txTable, { name: 'seed' })).n)).toBe(11);
        });

        it('rolls everything back when the callback throws', async () => {
          await expect(db.transaction(async tx => {
            await tx.insert(txTable, { name: 'a', n: 2 });
            await tx.bulkInsert(txTable, [{ name: 'b', n: 3 }]);
            await tx.update(txTable, { name: 'renamed' }, { name: 'seed' });
            await tx.transaction(async inner => { await inner.increment(txTable, { n: 5 }, { name: 'renamed' }); }); // nested joins
            throw new Error('boom');
          })).rejects.toThrow('boom');
          expect(hookLog).toEqual([]);
          const rows = await db.select(txTable);
          expect(rows.map((r: any) => [r.name, Number(r.n)])).toEqual([['seed', 1]]);
          // the adapter keeps working normally afterwards
          await db.insert(txTable, { name: 'after', n: 9 });
          expect(await db.count(txTable)).toBe(2);
        });

        it('runs transactions one after another without mixing', async () => {
          await Promise.all([1, 2, 3].map(i => db.transaction(async tx => {
            const before = await tx.count(txTable);
            await tx.insert(txTable, { name: 'p' + i, n: before });
          })));
          expect(await db.count(txTable)).toBe(4);
          if (['SQLite', 'JSON Database', 'TOON', 'ZPack'].includes(name)) {
            // serialized: each transaction saw the one before it
            const ns = (await db.select(txTable, { name: { $like: 'p%' } })).map((r: any) => Number(r.n)).sort();
            expect(ns).toEqual([1, 2, 3]);
          }
        });

        it('lets an after* hook use the database once the transaction committed', async () => {
          const ht = txTable + '_h';
          await db.insert(ht, { name: 'seed' });
          const seen: number[] = [];
          db.on('afterInsert', async (table) => { if (table === ht) seen.push(await db.count(ht)); });
          await db.transaction(async tx => { await tx.insert(ht, { name: 'x' }); });
          expect(seen).toEqual([2]);
          await db.delete(ht, {});
        }, 15000);

        if (name === 'SQLite') {
          it('rolls back when COMMIT itself fails, leaving no open transaction', async () => {
            const q = (sql: string) => (db as any).query(sql);
            await q('PRAGMA foreign_keys = ON');
            await q('CREATE TABLE IF NOT EXISTS fk_parent (id INTEGER PRIMARY KEY)');
            await q('CREATE TABLE IF NOT EXISTS fk_child (pid INTEGER REFERENCES fk_parent(id) DEFERRABLE INITIALLY DEFERRED)');
            await expect(db.transaction(async tx => { await (tx as any).query('INSERT INTO fk_child (pid) VALUES (99)'); })).rejects.toThrow(/FOREIGN KEY/);
            expect(await q('SELECT COUNT(*) AS n FROM fk_child')).toEqual([{ n: 0 }]);
            await db.transaction(async tx => { await tx.insert(txTable, { name: 'ok', n: 1 }); }); // BEGIN works again
            expect(await db.count(txTable, { name: 'ok' })).toBe(1);
            await q('PRAGMA foreign_keys = OFF');
          });
        }

        it('can use a table again after a rolled-back transaction created it', async () => {
          const nt = txTable + '_new';
          await expect(db.transaction(async tx => { await tx.insert(nt, { name: 'x' }); throw new Error('undo'); })).rejects.toThrow('undo');
          await db.transaction(async tx => { await tx.insert(nt, { name: 'y' }); });
          expect((await db.select(nt)).map((r: any) => r.name)).toEqual(['y']);
          await db.delete(nt, {});
        });

        if (name === 'MySQL') {
          it('refuses (instead of hanging) a new column on a table the transaction already used', async () => {
            await expect(db.transaction(async tx => {
              await tx.insert(txTable, { name: 'a', n: 2 });
              await tx.insert(txTable, { name: 'b', brand_new_col: 'x' });
            })).rejects.toThrow(/inside a transaction that already used it/);
            expect(await db.count(txTable)).toBe(1); // the first insert rolled back too
          }, 30000);
        }

        if (name === 'SQLite') {
          it('keeps concurrent bulk inserts apart (one failing batch does not take the other down)', async () => {
            const circular: any = { name: 'bad' }; circular.self = circular;
            const good = [1, 2, 3].map(i => ({ name: 'g' + i, n: i }));
            const res = await Promise.allSettled([db.bulkInsert(txTable, good), db.bulkInsert(txTable, [{ name: 'b1', n: 1 }, circular])]);
            expect(res.map(r => r.status)).toEqual(['fulfilled', 'rejected']);
            expect(await db.count(txTable)).toBe(4);
          });
        }

        if (name === 'ZPack') {
          it('refuses vacuum inside a transaction', async () => {
            await expect(db.transaction(async tx => { await (tx as any).vacuum(); })).rejects.toThrow(/vacuum/);
            expect(await db.count(txTable)).toBe(1);
          });
        }
      });

      describe('🔥 Advanced & Stress Tests', () => {

        it('should handle atomic concurrent increments (Race Condition Check)', async () => {
          // Bu test, veritabanının aynı anda gelen isteklere karşı kilitleme/sıralama yeteneğini ölçer.
          const raceKey = 'racer';
          await db.insert(testTable, { name: raceKey, count: 0 });

          // 20 tane paralel istek oluştur
          const promises = [];
          for (let i = 0; i < 20; i++) {
            promises.push(db.increment(testTable, { count: 1 }, { name: raceKey }));
          }

          await Promise.all(promises);

          const result = await db.selectOne(testTable, { name: raceKey });
          // Eğer locking mekanizması çalışmazsa sayı 20'den az çıkar.
          expect(Number(result.count)).toBe(20);
        });

        it('should handle complex data types correctly', async () => {
          const complexData = {
            name: "Complex Guy",
            isActive: true,
            emptyVal: null,
            metadata: { role: "admin", level: 99 }, // Nested JSON
            tags: ["a", "b", "c"], // Array
            notes: "Line 1\nLine 2 with \"quotes\" and 'single' and emoji 🚀",
            createdAt: new Date()
          };

          await db.insert(testTable, complexData);
          const result = await db.selectOne(testTable, { name: "Complex Guy" });

          expect(result).toBeDefined();
          // SQLite/MySQL 1/0 dönebilir
          expect(!!result.isActive).toBe(true);
          expect(result.emptyVal).toBeNull();

          // JSON/Array bazen string olarak dönebilir, parse etmek gerekebilir
          // (Adaptörlerin çoğu bunu otomatik yapmalı ama yapmıyorsa kontrol edelim)
          let metadata = result.metadata;
          if (typeof metadata === 'string') metadata = JSON.parse(metadata);
          expect(metadata).toEqual({ role: "admin", level: 99 });

          // Tarih kontrolü (Timezone farkı olabileceği için gün/ay/yıl kontrolü daha güvenli)
          const resultDate = new Date(result.createdAt);
          expect(resultDate.getFullYear()).toBe(complexData.createdAt.getFullYear());
          expect(resultDate.getDate()).toBe(complexData.createdAt.getDate());

          // Özel karakterler
          expect(result.notes).toContain("emoji 🚀");
          expect(result.notes).toContain('"quotes"');
        });

        it('should handle gracefully when operating on non-existent records', async () => {
          // ... (no change needed here, logic is fine)
          const nonExistent = { _id: 9999999, name: "Ghost" };
          const s = await db.selectOne(testTable, { name: "Ghost" });
          expect(s).toBeNull();
          const u = await db.update(testTable, { age: 100 }, { name: "Ghost" });
          expect(u).toBe(0);
          const d = await db.delete(testTable, { name: "Ghost" });
          expect(d).toBe(0);
          const i = await db.increment(testTable, { age: 1 }, { name: "Ghost" });
          expect(i).toBe(0);
        });

        it('should handle large batch operations (Stress Test)', async () => {
          const batchSize = 100;
          const dataset = [];
          for (let i = 0; i < batchSize; i++) {
            dataset.push({
              batch_id: 'stress_test',
              idx: i, // 'index' was reserved word
              data: 'x'.repeat(50)
            });
          }

          const start = Date.now();
          await db.bulkInsert(testTable, dataset);
          const duration = Date.now() - start;

          console.log(`[${name}] Inserted ${batchSize} records in ${duration}ms`);

          const results = await db.select(testTable, { batch_id: 'stress_test' });
          expect(results.length).toBe(batchSize);
        }, 60000); // 60s timeout

        it('should handle atomic concurrent increments (Race Condition Check)', async () => {
          const raceKey = 'racer';
          await db.insert(testTable, { name: raceKey, count: 0 });

          const promises = [];
          const concurrency = name === 'MySQL' ? 5 : 10; // MySQL is sensitive to connection limits

          for (let i = 0; i < concurrency; i++) {
            promises.push(db.increment(testTable, { count: 1 }, { name: raceKey }));
          }

          await Promise.all(promises);

          const result = await db.selectOne(testTable, { name: raceKey });
          expect(Number(result.count)).toBe(concurrency);
        }, 60000); // 60s timeout
      });
    });
  });
});
