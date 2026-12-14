import { BoardDoc, encodeTimestamp, type Op } from '@tandem/core';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, MIGRATIONS } from '../src/migrations.js';
import { PgStore } from '../src/pg-store.js';
import { BoardNotFoundError, loadBoardState } from '../src/store.js';
import { DATABASE_URL, hasInfra, resetDatabase } from './int-env.js';

let counter = 0;
function op(actor: string, title: string): Op {
  counter += 1;
  return {
    opId: `op_${actor}_${String(counter).padStart(6, '0')}`,
    actor,
    ts: encodeTimestamp({ wall: 1_700_000_000_000 + counter, counter: 0, node: actor }),
    kind: 'column',
    id: `column_${String(counter % 5).padStart(3, '0')}`,
    set: { title, position: 'V', deleted: false },
  } as Op;
}

describe.skipIf(!hasInfra)('PgStore (PostgreSQL)', () => {
  let store: PgStore;

  beforeAll(async () => {
    await resetDatabase(DATABASE_URL as string);
    store = PgStore.connect(DATABASE_URL as string, 20);
  });
  afterAll(async () => {
    await store?.close();
  });

  it('runs migrations exactly once even when instances boot concurrently', async () => {
    const pools = [1, 2, 3].map(() => new pg.Pool({ connectionString: DATABASE_URL, max: 2 }));
    const results = await Promise.all(pools.map((p) => migrate(p)));
    await Promise.all(pools.map((p) => p.end()));
    const applied = results.flat().sort();
    expect(applied).toEqual(MIGRATIONS.map((m) => m.id));
    expect(await migrate(store.rawPool)).toEqual([]);
  });

  it('assigns gap-free, ordered sequence numbers under concurrent writers', async () => {
    const board = await store.createBoard('concurrency');
    const batches = Array.from({ length: 25 }, (_, i) => [op(`w${i}`, 'a'), op(`w${i}`, 'b'), op(`w${i}`, 'c')]);
    const results = await Promise.all(batches.map((b) => store.appendOps(board.id, b)));
    const seqs = results.flatMap((r) => r.committed.map((o) => o.seq)).sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: 75 }, (_, i) => i + 1));
    for (const r of results) {
      const own = r.committed.map((o) => o.seq);
      expect(own).toEqual([...own].sort((a, b) => a - b));
      expect(own[2]! - own[0]!).toBe(2); // each batch is contiguous
    }
    expect((await store.getBoard(board.id))?.head).toBe(75);
    const page = await store.opsSince(board.id, 70, 100);
    expect(page.map((o) => o.seq)).toEqual([71, 72, 73, 74, 75]);
  });

  it('is idempotent for retried op ids, including duplicates inside one batch', async () => {
    const board = await store.createBoard('idempotency');
    const a = op('alice', 'x');
    const b = op('alice', 'y');
    const first = await store.appendOps(board.id, [a, a, b]);
    expect(first.committed.map((o) => o.opId)).toEqual([a.opId, b.opId]);
    const retry = await store.appendOps(board.id, [a, b]);
    expect(retry.committed).toEqual([]);
    expect(retry.duplicates).toEqual([a.opId, b.opId]);
    expect(retry.head).toBe(2);
  });

  it('round-trips op payloads and rebuilds state from snapshot + tail', async () => {
    const board = await store.createBoard('snapshots');
    const ops = Array.from({ length: 12 }, (_, i) => op('alice', `t${i}`));
    await store.appendOps(board.id, ops.slice(0, 8));
    const mid = await loadBoardState(store, board.id, 3);
    await store.saveSnapshot(board.id, mid);
    await store.appendOps(board.id, ops.slice(8));

    const rebuilt = await loadBoardState(store, board.id, 3);
    const expected = new BoardDoc();
    ops.forEach((o) => expected.apply(o));
    expect(rebuilt.seq).toBe(12);
    expect(BoardDoc.fromState(rebuilt.state).digest()).toBe(expected.digest());

    const stored = await store.opsSince(board.id, 0, 1);
    expect(stored[0]).toEqual({ ...ops[0], seq: 1 });
  });

  it('keeps only the two most recent snapshots', async () => {
    const board = await store.createBoard('retention');
    for (const seq of [10, 20, 30]) await store.saveSnapshot(board.id, { seq, state: { entities: [] } });
    const { rows } = await store.rawPool.query('SELECT seq FROM snapshots WHERE board_id = $1 ORDER BY seq', [
      board.id,
    ]);
    expect(rows.map((r: { seq: string }) => Number(r.seq))).toEqual([20, 30]);
    expect((await store.latestSnapshot(board.id))?.seq).toBe(30);
  });

  it('rejects appends to unknown boards', async () => {
    await expect(store.appendOps('nonexistent', [op('a', 'x')])).rejects.toBeInstanceOf(BoardNotFoundError);
  });
});
