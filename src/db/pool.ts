import pg from 'pg';

// bigint (int8) columns hold micro-dollars and token counts. Every value used by
// the platform fits in a JavaScript safe integer, so parse them as numbers.
pg.types.setTypeParser(20, (v) => Number(v));
// Keep `date` columns as YYYY-MM-DD strings instead of local-time Date objects.
pg.types.setTypeParser(1082, (v) => v);

export type Db = pg.Pool;
export type Queryable = pg.Pool | pg.PoolClient;

/**
 * The database URL: DATABASE_URL when set, otherwise built from the standard libpq variables
 * (PGHOST, PGPORT, PGUSER, PGPASSWORD, PGDATABASE), which is how Docker Compose passes it.
 */
export function databaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.DATABASE_URL) return env.DATABASE_URL;
  if (!env.PGHOST) return undefined;
  const u = new URL('postgres://localhost');
  u.hostname = env.PGHOST;
  u.port = env.PGPORT ?? '5432';
  u.username = env.PGUSER ?? 'postgres';
  if (env.PGPASSWORD) u.password = env.PGPASSWORD;
  u.pathname = '/' + (env.PGDATABASE ?? env.PGUSER ?? 'postgres');
  return u.toString();
}

export function createPool(connectionString = databaseUrl()): pg.Pool {
  if (!connectionString)
    throw Object.assign(new Error('DATABASE_URL is not set'), { code: 'no_database' });
  const pool = new pg.Pool({ connectionString, options: '-c search_path=platform', max: 10 });
  // An idle client can be dropped by the server (restart, admin command). pg emits that on the
  // pool; without a listener it would crash the process. The next query opens a new client.
  pool.on('error', () => undefined);
  return pool;
}

/** Runs fn inside one transaction on a dedicated client. */
export async function withTx<T>(db: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try {
    await c.query('begin');
    const r = await fn(c);
    await c.query('commit');
    return r;
  } catch (e) {
    await c.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}
