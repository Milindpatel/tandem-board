import { buildApp } from './app.js';
import { RedisBus } from './bus.js';
import { loadConfig } from './config.js';
import { migrate } from './migrations.js';
import { PgStore } from './pg-store.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const healthChecks: Record<string, () => Promise<boolean>> = {};

  let store: PgStore | undefined;
  if (config.databaseUrl) {
    store = PgStore.connect(config.databaseUrl);
    await migrate(store.rawPool);
    const pool = store.rawPool;
    healthChecks.postgres = async () => (await pool.query('SELECT 1')).rowCount === 1;
  }

  let bus: RedisBus | undefined;
  if (config.redisUrl) {
    bus = new RedisBus(config.redisUrl);
    const redis = bus;
    healthChecks.redis = () => redis.ping();
  }

  const app = await buildApp({ config, store, bus, healthChecks });
  if (!store) app.server.log.warn('DATABASE_URL not set: using in-memory store (data is lost on restart)');
  if (!bus) app.server.log.warn('REDIS_URL not set: single-instance mode (no cross-instance fan-out)');

  const shutdown = async (signal: string) => {
    app.server.log.info({ signal }, 'shutting down');
    await app.server.close();
    await app.bus.close();
    await app.store.close();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  await app.server.listen({ port: config.port, host: config.host });
  app.server.log.info({ instance: config.instanceId }, 'tandem-board server ready');
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
