import { IDatabase } from './core/IDatabase';
import { DatabaseOptions } from './core/types';
import CacheWrapper from './core/cacheWrapper';
import MigrationManager from './core/migration';
import { DataSeeder } from './core/seeder';

// Adapters are loaded on demand so only the chosen driver has to be installed.
const adapters: Record<string, () => any> = {
  mysql: () => require('./adapters/mysql').default,
  sqlite: () => require('./adapters/sqlite').default,
  mongodb: () => require('./adapters/mongodb').default,
  postgres: () => require('./adapters/pg').default,
  json: () => require('./adapters/json').default,
  redis: () => require('./adapters/redis').default,
  zpack: () => require('./adapters/zpack').default,
  toon: () => require('./adapters/toon').default,
};

/** Creates a database instance for the given adapter. */
export function createDatabase(options: DatabaseOptions): IDatabase {
  const { adapter, config } = options;

  if (!adapter || !adapters[adapter]) {
    throw new Error(`Unsupported adapter: ${adapter}. Supported: ${Object.keys(adapters).join(', ')}`);
  }

  if (!config) {
    throw new Error(`Adapter '${adapter}' requires a config object.`);
  }

  const DatabaseClass = adapters[adapter]();
  const dbInstance = new DatabaseClass(config);

  if ((config as any).cache) {
    const wrapper = new CacheWrapper(dbInstance, (config as any).cache);
    return new Proxy(wrapper, {
      get: (target, prop) => {
        if (prop in target) {
          const val = (target as any)[prop];
          return typeof val === 'function' ? val.bind(target) : val;
        }
        if (prop in (target as any).db) {
          const val = (target as any).db[prop];
          return typeof val === 'function' ? val.bind((target as any).db) : val;
        }
        return undefined;
      }
    }) as unknown as IDatabase;
  }

  return dbInstance as IDatabase;
}

export { IDatabase, MigrationManager, DataSeeder, CacheWrapper };
export { ZPackDatabase } from './adapters/zpack';
export type { RedisDatabase } from './adapters/redis';
export { stringify as toonStringify, parse as toonParse } from './core/toonFormat';
export * from './core/types';
export type { Where, SelectOptions, SortDirection, Operator } from './core/query';
export { Table } from './core/table';
export type { WhereOf, FieldOps, TypedSelectOptions, InsertOf, NumericKeys, NumericPatch } from './core/table';
export type { HookType, HookFunction } from './core/IDatabase';
export type { SeederField, SeederSchema } from './core/seeder';
export default createDatabase;
