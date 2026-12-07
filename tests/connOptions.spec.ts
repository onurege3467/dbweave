// The options each network adapter hands its driver: TLS, connection URLs and credentials.
const calls: Record<string, any[]> = { pg: [], mysqlConn: [], mysqlPool: [], mongo: [], redis: [] };

jest.mock('pg', () => ({
  Pool: function (o: any) {
    calls.pg.push(o);
    return { query: async () => ({ rows: [] }), end: async () => {} };
  },
}));
jest.mock('mysql2/promise', () => {
  const m = {
    createConnection: async (o: any) => {
      calls.mysqlConn.push(o);
      return { query: async () => [[]], end: async () => {} };
    },
    createPool: (o: any) => { calls.mysqlPool.push(o); return { query: async () => [[]] }; },
  };
  return { __esModule: true, default: m, ...m };
});
jest.mock('mongodb', () => ({
  MongoClient: function (uri: string, o: any) {
    calls.mongo.push({ uri, ...o });
    return { connect: async () => {}, db: () => ({}) };
  },
  ObjectId: class {},
}));
jest.mock('redis', () => ({
  createClient: (o: any) => {
    calls.redis.push(o);
    return { on: () => {}, connect: async () => {} };
  },
  WatchError: class extends Error {},
}));

import { PostgreSQLDatabase } from '../src/adapters/pg';
import { MySQLDatabase } from '../src/adapters/mysql';
import { MongoDBDatabase } from '../src/adapters/mongodb';
import { RedisDatabase } from '../src/adapters/redis';
import { CacheWrapper } from '../src/core/cacheWrapper';
import type { DatabaseOptions } from '../src/core/types';

const flush = () => new Promise(r => setImmediate(r));
beforeEach(() => { for (const k in calls) calls[k] = []; });

describe('connection options', () => {
  test('pg: ssl reaches both pools', async () => {
    new PostgreSQLDatabase({ host: 'h', port: 5432, username: 'u', password: 'p', database: 'd', ssl: true });
    await flush();
    expect(calls.pg).toHaveLength(2);
    expect(calls.pg.every(o => o.ssl === true)).toBe(true);
    expect(calls.pg[1]).toMatchObject({ host: 'h', user: 'u', password: 'p', database: 'd' });
  });

  test('pg: ssl options object is passed as is', async () => {
    new PostgreSQLDatabase({ host: 'h', database: 'd', ssl: { rejectUnauthorized: false } });
    await flush();
    expect(calls.pg[1].ssl).toEqual({ rejectUnauthorized: false });
  });

  test('pg: without ssl no TLS option is set', async () => {
    new PostgreSQLDatabase({ host: 'h', database: 'd' });
    await flush();
    expect(calls.pg[1].ssl).toBeUndefined();
  });

  test('pg: a URL is used as connectionString and skips CREATE DATABASE', async () => {
    new PostgreSQLDatabase({ url: 'postgresql://u:p@h/d?sslmode=require', database: 'ignored', ssl: true });
    await flush();
    expect(calls.pg).toHaveLength(1);
    expect(calls.pg[0]).toMatchObject({ connectionString: 'postgresql://u:p@h/d', ssl: true });
    expect(calls.pg[0].host).toBeUndefined();
  });

  test('pg: an explicit ssl wins over the URL\'s TLS parameters, other parameters stay', async () => {
    new PostgreSQLDatabase({ url: 'postgresql://u:p@h/d?sslmode=require&application_name=x&sslrootcert=/a', ssl: { ca: 'CA' } });
    await flush();
    expect(calls.pg[0]).toEqual({ connectionString: 'postgresql://u:p@h/d?application_name=x', ssl: { ca: 'CA' }, max: 10 });
  });

  test('pg: a URL without ssl leaves TLS to the URL', async () => {
    new PostgreSQLDatabase({ uri: 'postgresql://h/d' });
    await flush();
    expect('ssl' in calls.pg[0]).toBe(false);
  });

  test('mysql: ssl true becomes an options object on both connections', async () => {
    new MySQLDatabase({ host: 'h', username: 'u', password: 'p', database: 'd', ssl: true });
    await flush();
    expect(calls.mysqlConn[0]).toMatchObject({ host: 'h', user: 'u', ssl: { verifyIdentity: true } });
    expect(calls.mysqlConn[0].database).toBeUndefined();
    expect(calls.mysqlPool[0]).toMatchObject({ host: 'h', database: 'd', ssl: { verifyIdentity: true } });
  });

  test('mysql: no ssl sets none', async () => {
    new MySQLDatabase({ host: 'h', database: 'd' });
    await flush();
    expect('ssl' in calls.mysqlPool[0]).toBe(false);
  });

  test('mysql: a URL is used as uri and skips CREATE DATABASE', async () => {
    new MySQLDatabase({ url: 'mysql://u:p@h/d', ssl: { rejectUnauthorized: true } });
    await flush();
    expect(calls.mysqlConn).toHaveLength(0);
    expect(calls.mysqlPool[0]).toMatchObject({ uri: 'mysql://u:p@h/d', ssl: { rejectUnauthorized: true } });
  });

  test('mongodb: host/port config sends its credentials', () => {
    new MongoDBDatabase({ host: 'h', port: 27017, username: 'u', password: 'p', database: 'd' });
    expect(calls.mongo[0]).toMatchObject({ uri: 'mongodb://h:27017', auth: { username: 'u', password: 'p' } });
  });

  test('mongodb: a URL keeps its own credentials', () => {
    new MongoDBDatabase({ url: 'mongodb+srv://u:p@c/x', username: 'other', password: 'x' });
    expect(calls.mongo[0].auth).toBeUndefined();
  });

  test('mongodb: ssl turns tls on and passes options', () => {
    new MongoDBDatabase({ host: 'h', ssl: { tlsCAFile: '/ca.pem' } });
    expect(calls.mongo[0]).toMatchObject({ tls: true, tlsCAFile: '/ca.pem' });
  });

  test('redis adapter: username and tls are passed', async () => {
    const db = new RedisDatabase({ host: 'h', username: 'default', password: 'p', ssl: true });
    await (db as any)._ensureConnection();
    expect(calls.redis[0]).toMatchObject({ username: 'default', password: 'p', socket: { host: 'h', tls: true } });
  });

  test('redis adapter and cache: uri works like url', async () => {
    const db = new RedisDatabase({ uri: 'redis://h:1' });
    await (db as any)._ensureConnection();
    new CacheWrapper({} as any, { type: 'redis', uri: 'redis://h:2' });
    await flush();
    expect(calls.redis.map(o => o.url)).toEqual(['redis://h:1', 'redis://h:2']);
  });

  test('redis adapter: no ssl, no tls', async () => {
    const db = new RedisDatabase({ host: 'h' });
    await (db as any)._ensureConnection();
    expect(calls.redis[0].socket.tls).toBeUndefined();
  });

  test('redis cache: url, username and tls are passed', async () => {
    new CacheWrapper({} as any, { type: 'redis', url: 'rediss://u:p@h:6380', username: 'u', ssl: { servername: 'h' } });
    await flush();
    expect(calls.redis[0]).toMatchObject({ url: 'rediss://u:p@h:6380', socket: { tls: true, servername: 'h' } });
    expect('username' in calls.redis[0]).toBe(false); // the URL's credentials only
  });

  test('pg: sslnegotiation from the URL survives an explicit ssl', async () => {
    new PostgreSQLDatabase({ url: 'postgresql://h/d?sslmode=require&sslnegotiation=direct', ssl: true });
    await flush();
    expect(calls.pg[0]).toMatchObject({ connectionString: 'postgresql://h/d', ssl: true, sslnegotiation: 'direct' });
  });

  test('mongodb: ssl turns off URL options that skip certificate checks', () => {
    new MongoDBDatabase({ url: 'mongodb://h/?tlsAllowInvalidCertificates=true', ssl: true });
    expect(calls.mongo[0]).toMatchObject({ tls: true, tlsAllowInvalidCertificates: false, tlsAllowInvalidHostnames: false });
    expect('tlsInsecure' in calls.mongo[0]).toBe(false);
    calls.mongo = [];
    new MongoDBDatabase({ url: 'mongodb://h', ssl: { tlsAllowInvalidHostnames: true } }); // an explicit opt-out stays
    expect(calls.mongo[0].tlsAllowInvalidHostnames).toBe(true);
  });

  test('mongodb: the real driver accepts every ssl form the adapter builds', () => {
    const { MongoClient } = jest.requireActual('mongodb');
    const forms: any[] = [true, { tlsCAFile: __filename }, { tlsAllowInvalidHostnames: true }, { tlsInsecure: true }];
    for (const ssl of forms) {
      calls.mongo = [];
      // tlsInsecure next to the URL's granular flag is the user's own conflict, which the driver rightly refuses
      new MongoDBDatabase({ url: ssl.tlsInsecure ? 'mongodb://h' : 'mongodb://h/?tlsAllowInvalidCertificates=true', ssl });
      const { uri, ...o } = calls.mongo[0];
      const c = new MongoClient(uri, o); // throws on conflicting TLS options
      if (ssl === true) expect(c.options).toMatchObject({ tls: true, rejectUnauthorized: true }); // the URL's opt-out is overridden
    }
    // a URL that opts out with tlsInsecure is overridden the same way instead of throwing
    calls.mongo = [];
    new MongoDBDatabase({ url: 'mongodb://h/?tlsInsecure=true', ssl: true });
    const { uri, ...o } = calls.mongo[0];
    expect(new MongoClient(uri, o).options).toMatchObject({ tls: true, rejectUnauthorized: true, tlsInsecure: false });
    // a URL tlsInsecure next to a granular flag in ssl is a conflict: a clear error naming both, not the driver's
    expect(() => new MongoDBDatabase({ url: 'mongodb://h/?tlsInsecure=true', ssl: { tlsAllowInvalidHostnames: true } }))
      .toThrow(/URL's tlsInsecure cannot be combined with ssl\.tlsAllowInvalidHostnames/);
    // the suggested fix works with the real driver
    calls.mongo = [];
    new MongoDBDatabase({ url: 'mongodb://h', ssl: { tlsAllowInvalidHostnames: true } });
    const r = calls.mongo[0];
    expect(() => new MongoClient(r.uri, (({ uri: _u, ...x }) => x)(r))).not.toThrow();
  });

  test('redis adapter and cache: a URL is not mixed with host/port', async () => {
    const db = new RedisDatabase({ url: 'rediss://u:p@new-host', host: 'old', port: 7000 });
    await (db as any)._ensureConnection();
    new CacheWrapper({} as any, { type: 'redis', uri: 'redis://new-host', host: 'old', port: 7000 });
    await flush();
    for (const o of calls.redis) { expect(o.socket.host).toBeUndefined(); expect(o.socket.port).toBeUndefined(); }
  });

  test('redis adapter: with a URL no separate credentials are sent', async () => {
    const db = new RedisDatabase({ url: 'rediss://new-host', username: 'old', password: 'old-secret' });
    await (db as any)._ensureConnection();
    expect(calls.redis[0].username).toBeUndefined();
    expect(calls.redis[0].password).toBeUndefined();
  });

  test('redis cache: a malformed URL falls back to memory instead of rejecting', async () => {
    const redis = require('redis');
    const orig = redis.createClient;
    redis.createClient = () => { throw new TypeError('Invalid URL'); };
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const inner = { select: async () => [{ a: 1 }] } as any;
      const c = new CacheWrapper(inner, { type: 'redis', url: 'not a url' });
      await flush(); await flush();
      expect(unhandled).not.toHaveBeenCalled();
      expect(await c.select('t')).toEqual([{ a: 1 }]);
    } finally { redis.createClient = orig; process.off('unhandledRejection', unhandled); }
  });

  test('types: every connection option is accepted in createDatabase options', () => {
    // compile-time check (ts-jest type-checks this file): an unknown key would fail the suite
    const opts: DatabaseOptions[] = [
      { adapter: 'postgres', config: { url: 'postgresql://h/d', ssl: { ca: 'x' } } },
      { adapter: 'mysql', config: { uri: 'mysql://h/d', ssl: true } },
      { adapter: 'mongodb', config: { host: 'h', username: 'u', password: 'p', ssl: true } },
      { adapter: 'redis', config: { uri: 'rediss://h', username: 'u', ssl: true } },
      { adapter: 'json', config: { path: 'x.json', cache: { type: 'redis', url: 'rediss://h', uri: 'rediss://h', username: 'u', password: 'p', db: 1, keyPrefix: 'k:', connectTimeout: 1000, ssl: { servername: 'h' } } } },
    ];
    expect(opts).toHaveLength(5);
  });
});
