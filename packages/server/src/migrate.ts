import pg from 'pg';
import { loadConfig } from './config.js';
import { migrate } from './migrations.js';

const config = loadConfig();
if (!config.databaseUrl) {
  console.error('DATABASE_URL is required to run migrations');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 1 });
try {
  const applied = await migrate(pool);
  console.log(applied.length ? `applied migrations: ${applied.join(', ')}` : 'database is up to date');
} finally {
  await pool.end();
}
