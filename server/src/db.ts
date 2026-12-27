import fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { config } from './config.ts';
import { SCHEMA } from './schema.ts';

export type Row = Record<string, any>;

export interface Queryable {
  query<T = Row>(sql: string, params?: unknown[]): Promise<T[]>;
}
export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  kind: 'postgres' | 'pglite';
}

/** Real Postgres when DATABASE_URL is set, otherwise Postgres compiled to WASM. Same SQL either way. */
export async function openDb(opts: { url?: string; dir?: string; memory?: boolean } = {}): Promise<Db> {
  const url = opts.url ?? config.databaseUrl;
  if (url && !opts.memory) return openPostgres(url);
  return openPglite(opts.memory ? undefined : (opts.dir ?? config.pgliteDir));
}

async function openPostgres(url: string): Promise<Db> {
  const pool = new pg.Pool({ connectionString: url, max: 10, connectionTimeoutMillis: 15_000, keepAlive: true });
  pool.on('error', (err) => console.error('[db] idle client error', err.message));
  await pool.query(SCHEMA);
  return {
    kind: 'postgres',
    query: async (sql, params) => (await pool.query(sql, params)).rows as any,
    async tx(fn) {
      const client = await pool.connect();
      // While a client is checked out the pool stops listening for its errors. Without this listener, a
      // connection dropped between two queries (a database restart, a network blip) would crash the process.
      let broken: Error | undefined;
      const onError = (err: Error) => { broken = err; };
      client.on('error', onError);
      try {
        await client.query('BEGIN');
        const out = await fn({ query: async (sql, params) => (await client.query(sql, params)).rows as any });
        await client.query('COMMIT');
        return out;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.off('error', onError);
        client.release(broken);
      }
    },
    close: () => pool.end(),
  };
}

async function openPglite(dir?: string): Promise<Db> {
  if (dir) fs.mkdirSync(dir, { recursive: true });
  const db = dir ? new PGlite(dir) : new PGlite();
  await db.exec(SCHEMA);
  return {
    kind: 'pglite',
    query: async (sql, params) => (await db.query(sql, params as any[])).rows as any,
    tx: (fn) =>
      db.transaction((t) =>
        fn({ query: async (sql, params) => (await t.query(sql, params as any[])).rows as any }),
      ) as Promise<any>,
    close: () => db.close(),
  };
}
