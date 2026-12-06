import * as database from '../src';
import fs from 'fs';
import path from 'path';

describe('dbweave', () => {
  const ZPACK_FILE = './test_suite.zpack';

  // Cleanup after all tests
  afterAll(async () => {
    if (fs.existsSync(ZPACK_FILE)) fs.unlinkSync(ZPACK_FILE);
    if (fs.existsSync(ZPACK_FILE + '.tmp')) fs.unlinkSync(ZPACK_FILE + '.tmp');
  });

  describe('💾 Database: ZPack Adapter', () => {
    let db: any;

    beforeAll(async () => {
      db = database.createDatabase({
        adapter: 'zpack',
        config: {
          path: ZPACK_FILE, // Updated to use 'path'
          autoFlush: true,
          cache: { type: 'memory' }
        }
      });
    });

    test('should insert and select data with hooks', async () => {
      let hookTriggered = false;
      db.on('beforeInsert', (table: string, data: any) => {
        data.hooked = "true";
        hookTriggered = true;
      });

      const id = await db.insert('users', { name: 'Onur', age: "25" });
      const user = await db.selectOne('users', { _id: id });

      expect(id).toBeDefined();
      expect(user.name).toBe('Onur');
      expect(user.hooked).toBe("true");
      expect(hookTriggered).toBe(true);
    }, 30000);

    test('should handle secondary indexing correctly', async () => {
      const indexedDb = database.createDatabase({
        adapter: 'zpack',
        config: {
          path: './indexed.zpack', // Updated to use 'path'
          indexFields: { 'products': ['sku'] }
        }
      });

      await indexedDb.insert('products', { name: 'Keyboard', sku: 'KBD-001' });
      const found = await indexedDb.selectOne('products', { sku: 'KBD-001' });

      expect(found.name).toBe('Keyboard');
      await indexedDb.close();
      if (fs.existsSync('./indexed.zpack')) fs.unlinkSync('./indexed.zpack');
    });

    test('should perform atomic increment', async () => {
      const id = await db.insert('stats', { views: 10 });
      await db.increment('stats', { views: 5 }, { _id: id });
      const updated = await db.selectOne('stats', { _id: id });
      expect(Number(updated.views)).toBe(15);
    }, 30000);

    test('should record telemetry metrics', () => {
      const metrics = db.getMetrics();
      expect(metrics.database.totalOperations).toBeGreaterThan(0);
      expect(metrics.cache.misses).toBeGreaterThan(0);
    });

    test('should vacuum the database', async () => {
      const ids = [];
      for (let i = 0; i < 10; i++) ids.push(await db.insert('tmp', { d: 'x'.repeat(100) }));
      for (const id of ids) await db.delete('tmp', { _id: id });

      const sizeBefore = fs.statSync(ZPACK_FILE).size;
      await db.vacuum();
      const sizeAfter = fs.statSync(ZPACK_FILE).size;

      expect(sizeAfter).toBeLessThan(sizeBefore);
    }, 30000);

    afterAll(async () => {
      await db.close();
    }, 30000);
  });

  describe('💾 Database: TOON Native Adapter', () => {
    const TOON_FILE = './test_suite.toon';
    let tdb: any;

    beforeAll(() => {
      tdb = database.createDatabase({
        adapter: 'toon',
        config: { path: TOON_FILE } // Updated to use 'path'
      });
    });

    test('should insert and select data in TOON format', async () => {
      const id = await tdb.insert('orders', { product: 'Elite Laptop', price: 2500 });
      await tdb.insert('orders', { product: 'Mechanical Keyboard', price: 150 });
      const order = await tdb.selectOne('orders', { _id: id });


      expect(id).toBeDefined();
      expect(order.product).toBe('Elite Laptop');

      // Ensure data is flushed to disk
      await tdb.close();
      const content = fs.readFileSync(TOON_FILE, 'utf-8');
      expect(content).toContain('orders: [2]{_id,product,price}:');
    });

    afterAll(async () => {
      await tdb.close();
      if (fs.existsSync(TOON_FILE)) fs.unlinkSync(TOON_FILE);
    });
  });

  describe('🧪 Data Seeder', () => {
    const seedFile = path.join(fs.mkdtempSync(path.join(require('os').tmpdir(), 'dbweave-seed-')), 'seed.json');
    afterAll(() => fs.rmSync(path.dirname(seedFile), { recursive: true, force: true }));

    test('should seed mock data based on schema', async () => {
      const seederDb = database.createDatabase({
        adapter: 'json',
        config: { path: seedFile }
      });

      const seeder = new database.DataSeeder(seederDb);
      const count = await seeder.seed('test_table', 5, {
        email: { type: 'email' },
        age: { type: 'number', min: 18, max: 60 },
        active: { type: 'boolean' }
      });

      const rows = await seederDb.select('test_table');
      expect(count).toBe(5);
      expect(rows.length).toBe(5);
      expect(rows[0].email).toContain('@');

      await seederDb.close();
    });
  });
});
