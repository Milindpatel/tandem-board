import { randomId } from '@tandem/core';
import { z } from 'zod';

const configSchema = z.object({
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  HOST: z.string().default('0.0.0.0'),
  DATABASE_URL: z.string().optional(),
  REDIS_URL: z.string().optional(),
  INSTANCE_ID: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,32}$/)
    .optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  SNAPSHOT_EVERY: z.coerce.number().int().min(10).default(500),
  MAX_CLOCK_DRIFT_MS: z.coerce.number().int().min(1000).default(60_000),
  OPS_PER_SECOND: z.coerce.number().positive().default(50),
  OPS_BURST: z.coerce.number().int().positive().default(200),
  CATCHUP_PAGE_SIZE: z.coerce.number().int().min(10).max(5000).default(1000),
  PRESENCE_TTL_MS: z.coerce.number().int().min(1000).default(30_000),
  WEB_DIST: z.string().optional(),
});

export interface Config {
  port: number;
  host: string;
  databaseUrl: string | undefined;
  redisUrl: string | undefined;
  instanceId: string;
  logLevel: string;
  snapshotEvery: number;
  maxClockDriftMs: number;
  opsPerSecond: number;
  opsBurst: number;
  catchupPageSize: number;
  presenceTtlMs: number;
  webDist: string | undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${details}`);
  }
  const c = parsed.data;
  return {
    port: c.PORT,
    host: c.HOST,
    databaseUrl: c.DATABASE_URL || undefined,
    redisUrl: c.REDIS_URL || undefined,
    instanceId: c.INSTANCE_ID ?? `srv-${randomId(6)}`,
    logLevel: c.LOG_LEVEL,
    snapshotEvery: c.SNAPSHOT_EVERY,
    maxClockDriftMs: c.MAX_CLOCK_DRIFT_MS,
    opsPerSecond: c.OPS_PER_SECOND,
    opsBurst: c.OPS_BURST,
    catchupPageSize: c.CATCHUP_PAGE_SIZE,
    presenceTtlMs: c.PRESENCE_TTL_MS,
    webDist: c.WEB_DIST || undefined,
  };
}

export function testConfig(overrides: Partial<Config> = {}): Config {
  return { ...loadConfig({ LOG_LEVEL: 'silent' }), ...overrides };
}
