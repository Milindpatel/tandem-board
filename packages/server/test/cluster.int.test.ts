import { SyncClient, type ServerMessage } from '@tandem/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { buildApp, type App } from '../src/app.js';
import { RedisBus } from '../src/bus.js';
import { testConfig } from '../src/config.js';
import { migrate } from '../src/migrations.js';
import { PgStore } from '../src/pg-store.js';
import { DATABASE_URL, hasInfra, REDIS_URL, resetDatabase } from './int-env.js';

interface Node {
  app: App;
  url: string;
}

async function startNode(instanceId: string): Promise<Node> {
  const store = PgStore.connect(DATABASE_URL as string);
  await migrate(store.rawPool);
  const bus = new RedisBus(REDIS_URL as string, `tandem-test-${process.pid}:`);
  const app = await buildApp({
    config: testConfig({ instanceId, snapshotEvery: 25, catchupPageSize: 20 }),
    store,
    bus,
    healthChecks: { redis: () => bus.ping() },
  });
  await app.server.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.server.address();
  if (!address || typeof address === 'string') throw new Error('no address');
  return { app, url: `http://127.0.0.1:${address.port}` };
}

async function stopNode(node: Node): Promise<void> {
  await node.app.server.close();
  await node.app.bus.close();
  await node.app.store.close();
}

/** SyncClient over a real WebSocket, with explicit offline/online control. */
function wsClient(node: Node, boardId: string, actor: string) {
  const client = new SyncClient({ actor, user: { name: actor, color: '#123456' } });
  let socket: WebSocket | null = null;
  const online = () =>
    new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${node.url.replace('http', 'ws')}/ws/boards/${boardId}`);
      socket = ws;
      ws.on('open', () => {
        client.connect({ send: (m) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m)) });
        resolve();
      });
      ws.on('message', (data) => client.receive(JSON.parse(String(data)) as ServerMessage));
      ws.on('close', () => client.disconnect());
      ws.on('error', reject);
    });
  const offline = () =>
    new Promise<void>((resolve) => {
      const ws = socket;
      if (!ws || ws.readyState === ws.CLOSED) return resolve();
      ws.once('close', () => resolve());
      ws.close();
    });
  return { client, online, offline };
}

async function until(predicate: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe.skipIf(!hasInfra)('two-instance cluster over PostgreSQL + Redis + WebSockets', () => {
  let n1: Node;
  let n2: Node;

  beforeAll(async () => {
    await resetDatabase(DATABASE_URL as string);
    [n1, n2] = await Promise.all([startNode('node-1'), startNode('node-2')]);
  });
  afterAll(async () => {
    await Promise.all([n1, n2].filter(Boolean).map(stopNode));
  });

  it('reports healthy dependencies', async () => {
    const res = await fetch(`${n1.url}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ok', checks: { redis: true } });
  });

  it('converges concurrent and offline edits across instances and matches the durable log', async () => {
    const created = await fetch(`${n1.url}/api/boards`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Cluster' }),
    });
    const { id: boardId } = (await created.json()) as { id: string };

    const alice = wsClient(n1, boardId, 'alice');
    const bob = wsClient(n2, boardId, 'bob');
    const carol = wsClient(n2, boardId, 'carol');
    await Promise.all([alice.online(), bob.online(), carol.online()]);
    await until(() => alice.client.peers.length === 3, 'presence across instances');

    const todo = alice.client.addColumn('Todo');
    const done = alice.client.addColumn('Done');
    await until(() => bob.client.columns().length === 2 && carol.client.columns().length === 2, 'columns replicated');

    // Carol drops off the network and keeps working.
    await carol.offline();
    for (let i = 0; i < 15; i++) carol.client.addCard(todo, `carol ${i}`);
    carol.client.renameColumn(done, 'Shipped (carol)');

    // Meanwhile Alice and Bob edit concurrently through different instances.
    const shared = bob.client.addCard(todo, 'shared card');
    for (let i = 0; i < 15; i++) {
      alice.client.addCard(done, `alice ${i}`);
      bob.client.addCard(todo, `bob ${i}`);
    }
    await until(() => alice.client.doc.card(shared) !== undefined, 'alice sees bob card');
    alice.client.updateCard(shared, { title: 'edited by alice', color: 'green' });
    bob.client.moveCard(shared, done, 0);
    bob.client.renameColumn(done, 'Shipped (bob)');

    await carol.online();
    const everyone = [alice, bob, carol];
    await until(
      () => everyone.every((p) => p.client.pendingCount === 0 && p.client.status === 'online'),
      'all outboxes flushed',
    );
    const head = Math.max(...everyone.map((p) => p.client.head));
    await until(() => everyone.every((p) => p.client.syncedSeq === head), 'all replicas at head');

    const digests = new Set(everyone.map((p) => p.client.doc.digest()));
    expect(digests.size).toBe(1);

    const sharedCard = alice.client.doc.card(shared);
    expect(sharedCard).toMatchObject({ title: 'edited by alice', color: 'green', columnId: done });
    expect(alice.client.cards(todo)).toHaveLength(15 + 15);
    expect(alice.client.cards(done)).toHaveLength(15 + 1);
    // Bob's rename has the later HLC than Carol's offline rename.
    expect(alice.client.columns().find((c) => c.id === done)?.title).toBe('Shipped (bob)');

    // The server's materialised state (snapshot + log, read via the *other* instance) agrees.
    const state = (await (await fetch(`${n2.url}/api/boards/${boardId}/state`)).json()) as {
      seq: number;
      digest: string;
    };
    expect(state.seq).toBe(head);
    expect(state.digest).toBe(alice.client.doc.digest());
    expect(head).toBe(2 + 15 + 1 + 1 + 30 + 1 + 1 + 1);

    await Promise.all(everyone.map((p) => p.offline()));
  });

  it('closes sockets for unknown boards with 4404', async () => {
    const code = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${n1.url.replace('http', 'ws')}/ws/boards/doesnotexist`);
      ws.on('close', (c) => resolve(c));
    });
    expect(code).toBe(4404);
  });

  it('exports Prometheus metrics with committed op counts', async () => {
    const body = await (await fetch(`${n1.url}/metrics`)).text();
    expect(body).toMatch(/tandem_ops_committed_total \d+/);
    expect(body).toContain('# TYPE tandem_sessions_active gauge');
  });
});
