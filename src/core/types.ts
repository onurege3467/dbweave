export interface BaseConfig {
  cache?: CacheConfig;
}

export interface NetworkConfig extends BaseConfig {
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  database?: string;
  url?: string;
  uri?: string;
  poolSize?: number;
  /**
   * TLS. `true` turns it on with the driver's defaults (certificates verified); an object is passed to
   * the driver as its TLS options, e.g. `{ rejectUnauthorized: false }` or `{ ca: '...' }`. Hosted
   * servers (Neon, PlanetScale, Atlas, Upstash, ...) usually require it.
   */
  ssl?: boolean | Record<string, any>;
}

export interface FileConfig extends BaseConfig {
  path: string;
}

export interface MySQLConfig extends NetworkConfig {}
export interface PostgreSQLConfig extends NetworkConfig {}
export interface SQLiteConfig extends FileConfig {
  /** WAL journal + synchronous=NORMAL: much faster writes. Default true. */
  wal?: boolean;
}
export interface MongoDBConfig extends NetworkConfig {}
export interface RedisConfig extends NetworkConfig {
  keyPrefix?: string;
  /** Secondary indexes per table, e.g. `{ users: ['email', 'role'] }`. Used for `$eq` / `$in` lookups. */
  indexes?: Record<string, string[]>;
}

export interface JsonConfig extends FileConfig {
  saveInterval?: number;
  /** Indent the saved file (slower, larger). Default false. */
  pretty?: boolean;
}

export interface ZPackConfig extends FileConfig {
  /** Write the index footer after every write (slower writes, instant reopen). */
  autoFlush?: boolean;
  /** In-memory secondary indexes for equality lookups: `{ users: ['email'] }`. */
  indexFields?: Record<string, string[]>;
  /** Deflate each new document. Independent of `cache`; files stay readable either way. */
  compression?: boolean;
}

export interface ToonConfig extends FileConfig {
  saveInterval?: number;
}

export interface CacheConfig {
  type: 'memory' | 'redis';
  ttl?: number;
  max?: number;
  /** Redis cache connection; `url` / `uri` win over host/port. */
  host?: string;
  port?: number;
  url?: string;
  uri?: string;
  username?: string;
  password?: string;
  /** Redis logical database number. */
  db?: number;
  keyPrefix?: string;
  connectTimeout?: number;
  /** TLS: `true`, or the driver's TLS options. */
  ssl?: boolean | Record<string, any>;
}

export type DatabaseOptions =
  | { adapter: 'mysql'; config: MySQLConfig }
  | { adapter: 'sqlite'; config: SQLiteConfig }
  | { adapter: 'mongodb'; config: MongoDBConfig }
  | { adapter: 'postgres'; config: PostgreSQLConfig }
  | { adapter: 'json'; config: JsonConfig }
  | { adapter: 'redis'; config: RedisConfig }
  | { adapter: 'zpack'; config: ZPackConfig }
  | { adapter: 'toon'; config: ToonConfig };

export type AdapterType = DatabaseOptions['adapter'];
