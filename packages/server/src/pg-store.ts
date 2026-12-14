import { randomId, type DocState, type Op, type SeqOp } from '@tandem/core';
import pg from 'pg';
import { BoardNotFoundError, type AppendResult, type Board, type OpStore, type Snapshot } from './store.js';

interface BoardRow {
  id: string;
  name: string;
  head_seq: string;
  created_at: Date;
}

interface OpRow {
  seq: string;
  payload: Op;
}

const toBoard = (r: BoardRow): Board => ({
  id: r.id,
  name: r.name,
  head: Number(r.head_seq),
  createdAt: r.created_at.toISOString(),
});

export class PgStore implements OpStore {
  constructor(private readonly pool: pg.Pool) {}

  static connect(connectionString: string, max = 10): PgStore {
    return new PgStore(new pg.Pool({ connectionString, max }));
  }

  get rawPool(): pg.Pool {
    return this.pool;
  }

  async createBoard(name: string): Promise<Board> {
    const { rows } = await this.pool.query<BoardRow>(
      'INSERT INTO boards (id, name) VALUES ($1, $2) RETURNING id, name, head_seq, created_at',
      [randomId(), name],
    );
    return toBoard(rows[0] as BoardRow);
  }

  async listBoards(limit = 100): Promise<Board[]> {
    const { rows } = await this.pool.query<BoardRow>(
      'SELECT id, name, head_seq, created_at FROM boards ORDER BY created_at DESC LIMIT $1',
      [limit],
    );
    return rows.map(toBoard);
  }

  async getBoard(id: string): Promise<Board | null> {
    const { rows } = await this.pool.query<BoardRow>(
      'SELECT id, name, head_seq, created_at FROM boards WHERE id = $1',
      [id],
    );
    return rows[0] ? toBoard(rows[0]) : null;
  }

  /**
   * Appends in one transaction while holding the board row lock. Writers to the
   * same board are serialised, so sequence numbers are gap-free and commit in
   * order: a reader can never observe seq N+1 before seq N. Writers to
   * different boards do not contend.
   */
  async appendOps(boardId: string, ops: Op[]): Promise<AppendResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await client.query<{ head_seq: string }>('SELECT head_seq FROM boards WHERE id = $1 FOR UPDATE', [
        boardId,
      ]);
      if (!locked.rows[0]) throw new BoardNotFoundError(boardId);
      let head = Number(locked.rows[0].head_seq);

      // De-duplicate retries: within the batch and against already-stored ops.
      const unique = new Map<string, Op>();
      for (const op of ops) if (!unique.has(op.opId)) unique.set(op.opId, op);
      const existing = await client.query<{ op_id: string }>(
        'SELECT op_id FROM ops WHERE board_id = $1 AND op_id = ANY($2::text[])',
        [boardId, [...unique.keys()]],
      );
      const existingIds = new Set(existing.rows.map((r) => r.op_id));
      const duplicates = ops.filter((op) => existingIds.has(op.opId)).map((op) => op.opId);
      const fresh = [...unique.values()].filter((op) => !existingIds.has(op.opId));

      const committed: SeqOp[] = fresh.map((op) => ({ ...op, seq: ++head }) as SeqOp);
      if (committed.length > 0) {
        await client.query(
          `INSERT INTO ops (board_id, seq, op_id, actor, hlc, kind, entity_id, payload)
           SELECT $1, s, o, a, h, k, e, p
           FROM unnest($2::bigint[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::jsonb[])
             AS t(s, o, a, h, k, e, p)`,
          [
            boardId,
            committed.map((op) => op.seq),
            committed.map((op) => op.opId),
            committed.map((op) => op.actor),
            committed.map((op) => op.ts),
            committed.map((op) => op.kind),
            committed.map((op) => op.id),
            committed.map(({ seq: _seq, ...op }) => JSON.stringify(op)),
          ],
        );
        await client.query('UPDATE boards SET head_seq = $2 WHERE id = $1', [boardId, head]);
      }
      await client.query('COMMIT');
      return { committed, duplicates, head };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async opsSince(boardId: string, since: number, limit: number): Promise<SeqOp[]> {
    const { rows } = await this.pool.query<OpRow>(
      'SELECT seq, payload FROM ops WHERE board_id = $1 AND seq > $2 ORDER BY seq LIMIT $3',
      [boardId, since, limit],
    );
    return rows.map((r) => ({ ...r.payload, seq: Number(r.seq) }) as SeqOp);
  }

  async latestSnapshot(boardId: string): Promise<Snapshot | null> {
    const { rows } = await this.pool.query<{ seq: string; state: DocState }>(
      'SELECT seq, state FROM snapshots WHERE board_id = $1 ORDER BY seq DESC LIMIT 1',
      [boardId],
    );
    return rows[0] ? { seq: Number(rows[0].seq), state: rows[0].state } : null;
  }

  async saveSnapshot(boardId: string, snapshot: Snapshot): Promise<void> {
    await this.pool.query(
      `INSERT INTO snapshots (board_id, seq, state) VALUES ($1, $2, $3)
       ON CONFLICT (board_id, seq) DO NOTHING`,
      [boardId, snapshot.seq, JSON.stringify(snapshot.state)],
    );
    // Keep the two most recent snapshots; older ones are never read.
    await this.pool.query(
      `DELETE FROM snapshots WHERE board_id = $1 AND seq < (
         SELECT seq FROM snapshots WHERE board_id = $1 ORDER BY seq DESC OFFSET 1 LIMIT 1)`,
      [boardId],
    );
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
