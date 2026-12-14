import { encodeTimestamp, type Op } from '@tandem/core';
import { beforeEach, describe, expect, it } from 'vitest';
import { InMemoryBus } from '../src/bus.js';
import { MemoryStore, loadBoardState } from '../src/store.js';
import { clientOn, makeHub, rawConnect, settle, user } from './helpers.js';

const NOW = 1_800_000_000_000;

function columnOp(actor: string, opId: string, overrides: Partial<Op> = {}): Op {
  return {
    opId,
    actor,
    ts: encodeTimestamp({ wall: NOW, counter: 0, node: actor }),
    kind: 'column',
    id: 'column_01',
    set: { title: 'Todo', position: 'V', deleted: false },
    ...overrides,
  } as Op;
}

describe('Hub', () => {
  let store: MemoryStore;
  let bus: InMemoryBus;
  let boardId: string;

  beforeEach(async () => {
    store = new MemoryStore();
    bus = new InMemoryBus();
    boardId = (await store.createBoard('Test')).id;
  });

  it('two clients on one instance converge on concurrent edits', async () => {
    const hub = makeHub(store, bus);
    const a = await clientOn(hub, boardId, 'alice');
    const b = await clientOn(hub, boardId, 'bob');
    await settle();
    const col = a.client.addColumn('Todo');
    await settle();
    a.client.addCard(col, 'from alice');
    b.client.addCard(col, 'from bob');
    b.client.renameColumn(col, 'Doing');
    await settle();
    expect(a.client.doc.digest()).toBe(b.client.doc.digest());
    expect(a.client.columns()[0]?.title).toBe('Doing');
    expect(a.client.cards(col)).toHaveLength(2);
    expect(a.client.status).toBe('online');
    expect(b.client.pendingCount).toBe(0);
    // The durable log reproduces exactly what clients see.
    const durable = await loadBoardState(store, boardId);
    expect(durable.seq).toBe(4);
  });

  it('fans out across instances sharing a bus (simulated cluster)', async () => {
    const hub1 = makeHub(store, bus, { instanceId: 'one' });
    const hub2 = makeHub(store, bus, { instanceId: 'two' });
    const a = await clientOn(hub1, boardId, 'alice');
    const b = await clientOn(hub2, boardId, 'bob');
    await settle();
    expect(a.client.peers.map((p) => p.actor).sort()).toEqual(['alice', 'bob']);
    const col = a.client.addColumn('Shared');
    await settle();
    b.client.addCard(col, 'cross-instance');
    await settle();
    expect(a.client.cards(col).map((c) => c.title)).toEqual(['cross-instance']);
    expect(a.client.doc.digest()).toBe(b.client.doc.digest());
  });

  it('replays missed history to a client that was offline and flushes its outbox', async () => {
    const hub = makeHub(store, bus);
    const a = await clientOn(hub, boardId, 'alice');
    const b = await clientOn(hub, boardId, 'bob');
    const col = a.client.addColumn('Todo');
    await settle();

    b.disconnect();
    a.client.addCard(col, 'while bob was away');
    b.client.addCard(col, 'bob offline edit');
    b.client.renameColumn(col, 'Renamed offline');
    await settle();
    expect(b.client.pendingCount).toBe(2);

    await b.connect();
    await settle();
    expect(b.client.pendingCount).toBe(0);
    expect(b.client.doc.digest()).toBe(a.client.doc.digest());
    expect(
      a.client
        .cards(col)
        .map((c) => c.title)
        .sort(),
    ).toEqual(['bob offline edit', 'while bob was away']);
  });

  it('serves a snapshot to far-behind joiners once compaction has run', async () => {
    const hub = makeHub(store, bus, { snapshotEvery: 10, catchupPageSize: 10 });
    const a = await clientOn(hub, boardId, 'alice');
    const col = a.client.addColumn('Todo');
    for (let i = 0; i < 30; i++) a.client.addCard(col, `card ${i}`);
    await settle(60);
    const snap = await store.latestSnapshot(boardId);
    expect(snap?.seq).toBeGreaterThanOrEqual(20);

    const late = await rawConnect(hub, boardId);
    late.send({ t: 'hello', actor: 'late', since: 0, user: user('late') });
    await settle();
    expect(late.of('snapshot')).toHaveLength(1);
    const replayed = late.of('ops').flatMap((m) => m.ops);
    expect(replayed[0]?.seq).toBe((snap?.seq ?? 0) + 1);
    expect(replayed.at(-1)?.seq).toBe(31);
  });

  it('acks duplicate (retried) ops without re-appending or re-broadcasting them', async () => {
    const hub = makeHub(store, bus, {}, () => NOW);
    const conn = await rawConnect(hub, boardId);
    conn.send({ t: 'hello', actor: 'alice', since: 0, user: user('alice') });
    const op = columnOp('alice', 'op_dup_00001');
    conn.send({ t: 'ops', ops: [op] });
    conn.send({ t: 'ops', ops: [op] });
    await settle();
    expect(conn.of('ack')).toHaveLength(2);
    expect(conn.of('ops').flatMap((m) => m.ops)).toHaveLength(1);
    expect((await store.getBoard(boardId))?.head).toBe(1);
  });

  it('rejects ops whose actor or clock node does not match the connection', async () => {
    const hub = makeHub(store, bus, {}, () => NOW);
    const conn = await rawConnect(hub, boardId);
    conn.send({ t: 'hello', actor: 'alice', since: 0, user: user('alice') });
    conn.send({
      t: 'ops',
      ops: [
        columnOp('mallory', 'op_spoof_001'),
        columnOp('alice', 'op_spoof_002', { ts: encodeTimestamp({ wall: NOW, counter: 0, node: 'zed' }) }),
        columnOp('alice', 'op_valid_003'),
      ],
    });
    await settle();
    const [err] = conn.of('error');
    expect(err).toMatchObject({ code: 'actor_mismatch', opIds: ['op_spoof_001', 'op_spoof_002'] });
    expect(conn.of('ack')[0]?.opIds).toEqual(['op_valid_003']);
  });

  it('rejects ops stamped too far in the future', async () => {
    const hub = makeHub(store, bus, { maxClockDriftMs: 5_000 }, () => NOW);
    const conn = await rawConnect(hub, boardId);
    conn.send({ t: 'hello', actor: 'alice', since: 0, user: user('alice') });
    const future = columnOp('alice', 'op_future_01', {
      ts: encodeTimestamp({ wall: NOW + 60_000, counter: 0, node: 'alice' }),
    });
    conn.send({ t: 'ops', ops: [future] });
    await settle();
    expect(conn.of('error')[0]).toMatchObject({ code: 'clock_drift', opIds: ['op_future_01'] });
    expect((await store.getBoard(boardId))?.head).toBe(0);
  });

  it('rejects only the malformed ops of a batch', async () => {
    const hub = makeHub(store, bus, {}, () => NOW);
    const conn = await rawConnect(hub, boardId);
    conn.send({ t: 'hello', actor: 'alice', since: 0, user: user('alice') });
    const bad = { ...columnOp('alice', 'op_bad_00001'), set: { title: '' } };
    conn.send({ t: 'ops', ops: [bad, columnOp('alice', 'op_good_0001')] });
    await settle();
    expect(conn.of('error')[0]).toMatchObject({ code: 'bad_message', opIds: ['op_bad_00001'] });
    expect(conn.of('ack')[0]?.opIds).toEqual(['op_good_0001']);
  });

  it('requires hello before ops and reports invalid JSON', async () => {
    const hub = makeHub(store, bus, {}, () => NOW);
    const conn = await rawConnect(hub, boardId);
    conn.send({ t: 'ops', ops: [columnOp('alice', 'op_early_001')] });
    conn.send('{not json');
    conn.send({ t: 'teleport' });
    await settle();
    expect(conn.of('error').map((e) => e.code)).toEqual(['not_ready', 'bad_message', 'bad_message']);
  });

  it('rate limits bursts per connection', async () => {
    const hub = makeHub(store, bus, { opsPerSecond: 1, opsBurst: 3 }, () => NOW);
    const conn = await rawConnect(hub, boardId);
    conn.send({ t: 'hello', actor: 'alice', since: 0, user: user('alice') });
    const ops = [1, 2, 3, 4].map((i) => columnOp('alice', `op_rate_000${i}`));
    conn.send({ t: 'ops', ops });
    await settle();
    expect(conn.of('error')[0]?.code).toBe('rate_limited');
    expect((await store.getBoard(boardId))?.head).toBe(0);
  });

  it('tracks presence and focus, and removes peers on disconnect', async () => {
    const hub = makeHub(store, bus);
    const a = await clientOn(hub, boardId, 'alice');
    const b = await clientOn(hub, boardId, 'bob');
    await settle();
    b.client.setFocus('card_12345');
    await settle();
    expect(a.client.peers.find((p) => p.actor === 'bob')?.focus).toBe('card_12345');
    b.disconnect();
    await settle();
    expect(a.client.peers.map((p) => p.actor)).toEqual(['alice']);
  });

  it('replays on an explicit sync request', async () => {
    const hub = makeHub(store, bus, {}, () => NOW);
    const conn = await rawConnect(hub, boardId);
    conn.send({ t: 'hello', actor: 'alice', since: 0, user: user('alice') });
    conn.send({ t: 'ops', ops: [columnOp('alice', 'op_sync_0001'), columnOp('alice', 'op_sync_0002')] });
    await settle();
    conn.received.length = 0;
    conn.send({ t: 'sync', since: 1 });
    await settle();
    expect(conn.of('ops').flatMap((m) => m.ops.map((o) => o.seq))).toEqual([2]);
  });
});
