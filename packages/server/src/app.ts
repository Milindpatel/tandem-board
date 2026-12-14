import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import { BoardDoc, ENTITY_ID_PATTERN } from '@tandem/core';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import { InMemoryBus, type Bus } from './bus.js';
import type { Config } from './config.js';
import { Hub } from './hub.js';
import { Metrics } from './metrics.js';
import { loadBoardState, MemoryStore, type OpStore } from './store.js';

export interface AppDeps {
  config: Config;
  store?: OpStore;
  bus?: Bus;
  /** Extra readiness probes, e.g. Redis ping. */
  healthChecks?: Record<string, () => Promise<boolean>>;
}

export interface App {
  server: FastifyInstance;
  hub: Hub;
  store: OpStore;
  bus: Bus;
  metrics: Metrics;
}

const createBoardBody = z.object({
  name: z
    .string()
    .transform((s) => s.trim())
    .pipe(z.string().min(1, 'name is required').max(120)),
});
const boardParams = z.object({ id: z.string().regex(ENTITY_ID_PATTERN, 'invalid board id') });
const opsQuery = z.object({
  since: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
});

const MAX_WS_PAYLOAD = 256 * 1024;

export async function buildApp(deps: AppDeps): Promise<App> {
  const { config } = deps;
  const store = deps.store ?? new MemoryStore();
  const bus = deps.bus ?? new InMemoryBus();
  const metrics = new Metrics();
  const server = Fastify({
    logger: config.logLevel === 'silent' ? false : { level: config.logLevel },
    bodyLimit: 64 * 1024,
  });
  const hub = new Hub({ store, bus, config, metrics, logger: server.log });

  await server.register(fastifyWebsocket, { options: { maxPayload: MAX_WS_PAYLOAD } });

  server.setErrorHandler((err, request, reply) => {
    if (err instanceof z.ZodError) {
      return reply.status(400).send({
        error: 'validation_failed',
        issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) request.log.error({ err }, 'request failed');
    const message = status >= 500 ? 'internal error' : err instanceof Error ? err.message : 'bad request';
    return reply.status(status).send({ error: status >= 500 ? 'internal_error' : 'bad_request', message });
  });

  server.get('/healthz', async (_req, reply) => {
    const checks: Record<string, boolean> = {};
    for (const [name, check] of Object.entries(deps.healthChecks ?? {})) {
      checks[name] = await check().catch(() => false);
    }
    const ok = Object.values(checks).every(Boolean);
    return reply.status(ok ? 200 : 503).send({ status: ok ? 'ok' : 'degraded', instance: config.instanceId, checks });
  });

  server.get('/metrics', async (_req, reply) => reply.type('text/plain; version=0.0.4').send(metrics.render()));

  server.get('/api/boards', async () => ({ boards: await store.listBoards(100) }));

  server.post('/api/boards', async (req, reply) => {
    const { name } = createBoardBody.parse(req.body ?? {});
    const board = await store.createBoard(name);
    return reply.status(201).send(board);
  });

  server.get('/api/boards/:id', async (req, reply) => {
    const { id } = boardParams.parse(req.params);
    const board = await store.getBoard(id);
    if (!board) return reply.status(404).send({ error: 'not_found', message: 'board not found' });
    return board;
  });

  /** Materialised board, rebuilt from snapshot + log. Handy for debugging and server-side rendering. */
  server.get('/api/boards/:id/state', async (req, reply) => {
    const { id } = boardParams.parse(req.params);
    const board = await store.getBoard(id);
    if (!board) return reply.status(404).send({ error: 'not_found', message: 'board not found' });
    const snapshot = await loadBoardState(store, id, config.catchupPageSize);
    const doc = BoardDoc.fromState(snapshot.state);
    return {
      board,
      seq: snapshot.seq,
      digest: doc.digest(),
      columns: doc.columns().map((c) => ({ ...c, cards: doc.cards(c.id) })),
    };
  });

  /** Audit trail: the raw op log, paginated by sequence number. */
  server.get('/api/boards/:id/ops', async (req, reply) => {
    const { id } = boardParams.parse(req.params);
    const { since, limit } = opsQuery.parse(req.query);
    if (!(await store.getBoard(id))) return reply.status(404).send({ error: 'not_found', message: 'board not found' });
    const ops = await store.opsSince(id, since, limit);
    return { ops, next: ops.length === limit ? (ops[ops.length - 1]?.seq ?? null) : null };
  });

  server.get('/ws/boards/:id', { websocket: true }, (socket, req) => {
    const params = boardParams.safeParse(req.params);
    if (!params.success) {
      socket.close(4400, 'invalid board id');
      return;
    }
    const boardId = params.data.id;
    // Buffer frames that arrive while we look up the board and join the room.
    const early: string[] = [];
    let handlers: { onMessage(raw: string): void; onClose(): void } | null = null;
    let closed = false;
    socket.on('message', (data: Buffer, isBinary: boolean) => {
      if (isBinary) {
        socket.close(4415, 'binary frames not supported');
        return;
      }
      const raw = data.toString('utf8');
      if (handlers) handlers.onMessage(raw);
      else early.push(raw);
    });
    socket.on('close', () => {
      closed = true;
      handlers?.onClose();
    });
    void (async () => {
      try {
        if (!(await store.getBoard(boardId))) {
          socket.close(4404, 'board not found');
          return;
        }
        const h = await hub.connect(boardId, {
          send: (d) => {
            if (socket.readyState === socket.OPEN) socket.send(d);
          },
          close: (code, reason) => socket.close(code, reason),
        });
        if (closed) {
          h.onClose();
          return;
        }
        handlers = h;
        for (const raw of early.splice(0)) h.onMessage(raw);
      } catch (err) {
        req.log.error({ err, boardId }, 'websocket setup failed');
        socket.close(1011, 'internal error');
      }
    })();
  });

  const webDist = config.webDist ? resolve(config.webDist) : undefined;
  if (webDist && existsSync(webDist)) {
    await server.register(fastifyStatic, { root: webDist, wildcard: false });
    server.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/') && !req.url.startsWith('/ws/')) {
        return reply.sendFile('index.html');
      }
      return reply.status(404).send({ error: 'not_found', message: 'route not found' });
    });
  }

  hub.start();
  server.addHook('onClose', async () => {
    await hub.stop();
  });

  return { server, hub, store, bus, metrics };
}
