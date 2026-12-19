import pg from 'pg';
import { config } from '../config.js';
import { logger } from './logger.js';

// BIGINT (int8) comes back as a string by default. Our amounts fit safely in a JS number
// (max ~9e15 cents), so parse them; refuse values that would lose precision.
pg.types.setTypeParser(20, (v) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error(`int8 value ${v} exceeds safe integer range`);
  return n;
});

export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: 20,
  idleTimeoutMillis: 30_000,
  statement_timeout: 10_000,
});

pool.on('error', (err) => logger.error({ err }, 'idle postgres client error'));

export type Db = pg.Pool | pg.PoolClient;

/** Run fn inside a transaction; commit on success, roll back on any error. */
export async function withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
