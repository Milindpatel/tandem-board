import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { testConfig } from '../src/config.js';

describe('HTTP API (in-memory store)', () => {
  let app: App;

  beforeEach(async () => {
    app = await buildApp({ config: testConfig({ instanceId: 'test' }) });
  });
  afterEach(async () => {
    await app.server.close();
  });

  it('creates, lists and fetches boards', async () => {
    const created = await app.server.inject({ method: 'POST', url: '/api/boards', payload: { name: '  Roadmap  ' } });
    expect(created.statusCode).toBe(201);
    const board = created.json<{ id: string; name: string; head: number }>();
    expect(board).toMatchObject({ name: 'Roadmap', head: 0 });

    const list = await app.server.inject({ url: '/api/boards' });
    expect(list.json<{ boards: unknown[] }>().boards).toHaveLength(1);

    const one = await app.server.inject({ url: `/api/boards/${board.id}` });
    expect(one.json()).toMatchObject({ id: board.id });
  });

  it('validates input', async () => {
    const empty = await app.server.inject({ method: 'POST', url: '/api/boards', payload: { name: '   ' } });
    expect(empty.statusCode).toBe(400);
    expect(empty.json()).toMatchObject({ error: 'validation_failed' });
    const badId = await app.server.inject({ url: '/api/boards/../etc' });
    expect(badId.statusCode).toBe(404);
    const weird = await app.server.inject({ url: '/api/boards/a!b' });
    expect(weird.statusCode).toBe(400);
    const missing = await app.server.inject({ url: '/api/boards/doesnotexist' });
    expect(missing.statusCode).toBe(404);
  });

  it('exposes materialised state, the op log, health and metrics', async () => {
    const board = (await app.server.inject({ method: 'POST', url: '/api/boards', payload: { name: 'B' } })).json<{
      id: string;
    }>();
    const state = await app.server.inject({ url: `/api/boards/${board.id}/state` });
    expect(state.json()).toMatchObject({ seq: 0, columns: [] });
    const ops = await app.server.inject({ url: `/api/boards/${board.id}/ops?since=0&limit=10` });
    expect(ops.json()).toEqual({ ops: [], next: null });
    const badQuery = await app.server.inject({ url: `/api/boards/${board.id}/ops?limit=99999` });
    expect(badQuery.statusCode).toBe(400);

    const health = await app.server.inject({ url: '/healthz' });
    expect(health.json()).toMatchObject({ status: 'ok', instance: 'test' });
    const metrics = await app.server.inject({ url: '/metrics' });
    expect(metrics.body).toContain('tandem_ops_committed_total 0');
    expect(metrics.body).toContain('tandem_sessions_active 0');
  });

  it('reports degraded health when a dependency check fails', async () => {
    const degraded = await buildApp({ config: testConfig(), healthChecks: { redis: async () => false } });
    const res = await degraded.server.inject({ url: '/healthz' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ status: 'degraded', checks: { redis: false } });
    await degraded.server.close();
  });
});
