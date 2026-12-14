import pg from 'pg';

export const DATABASE_URL = process.env.TEST_DATABASE_URL;
export const REDIS_URL = process.env.TEST_REDIS_URL;
export const hasInfra = Boolean(DATABASE_URL && REDIS_URL);

if (!hasInfra) {
  console.warn('Integration tests skipped: set TEST_DATABASE_URL and TEST_REDIS_URL (see README).');
}

/** Drop and recreate the public schema so each suite starts from a clean database. */
export async function resetDatabase(url: string): Promise<void> {
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');
  } finally {
    await pool.end();
  }
}
