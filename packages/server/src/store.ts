import { BoardDoc, randomId, type DocState, type Op, type SeqOp } from '@tandem/core';

export interface Board {
  id: string;
  name: string;
  head: number;
  createdAt: string;
}

export interface Snapshot {
  seq: number;
  state: DocState;
}

export interface AppendResult {
  /** Newly committed ops with their assigned sequence numbers (contiguous, ascending). */
  committed: SeqOp[];
  /** Op ids that were already stored earlier (client retry); acknowledged but not re-broadcast. */
  duplicates: string[];
  head: number;
}

export class BoardNotFoundError extends Error {
  override readonly name = 'BoardNotFoundError';
  constructor(readonly boardId: string) {
    super(`board ${boardId} not found`);
  }
}

/**
 * Durable, per-board, totally ordered op log plus periodic snapshots.
 *
 * Contract for `appendOps`: sequence numbers for a board are contiguous and
 * become visible to readers in sequence order. That is what lets clients
 * resume from "the highest contiguous seq I have" without ever skipping an op.
 */
export interface OpStore {
  createBoard(name: string): Promise<Board>;
  listBoards(limit?: number): Promise<Board[]>;
  getBoard(id: string): Promise<Board | null>;
  appendOps(boardId: string, ops: Op[]): Promise<AppendResult>;
  opsSince(boardId: string, since: number, limit: number): Promise<SeqOp[]>;
  latestSnapshot(boardId: string): Promise<Snapshot | null>;
  saveSnapshot(boardId: string, snapshot: Snapshot): Promise<void>;
  close(): Promise<void>;
}

/** Materialise current board state: latest snapshot plus every op after it. */
export async function loadBoardState(store: OpStore, boardId: string, pageSize = 1000): Promise<Snapshot> {
  const snapshot = await store.latestSnapshot(boardId);
  const doc = snapshot ? BoardDoc.fromState(snapshot.state) : new BoardDoc();
  let seq = snapshot?.seq ?? 0;
  for (;;) {
    const page = await store.opsSince(boardId, seq, pageSize);
    for (const op of page) {
      const { seq: opSeq, ...plain } = op;
      doc.apply(plain as Op);
      seq = opSeq;
    }
    if (page.length < pageSize) break;
  }
  return { seq, state: doc.toState() };
}

export class MemoryStore implements OpStore {
  private readonly boards = new Map<string, Board>();
  private readonly logs = new Map<string, SeqOp[]>();
  private readonly opIds = new Map<string, Set<string>>();
  private readonly snapshots = new Map<string, Snapshot>();

  async createBoard(name: string): Promise<Board> {
    const board: Board = { id: randomId(), name, head: 0, createdAt: new Date().toISOString() };
    this.boards.set(board.id, board);
    this.logs.set(board.id, []);
    this.opIds.set(board.id, new Set());
    return { ...board };
  }

  async listBoards(limit = 100): Promise<Board[]> {
    return [...this.boards.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map((b) => ({ ...b }));
  }

  async getBoard(id: string): Promise<Board | null> {
    const board = this.boards.get(id);
    return board ? { ...board } : null;
  }

  async appendOps(boardId: string, ops: Op[]): Promise<AppendResult> {
    const board = this.boards.get(boardId);
    if (!board) throw new BoardNotFoundError(boardId);
    const log = this.logs.get(boardId) as SeqOp[];
    const seen = this.opIds.get(boardId) as Set<string>;
    const committed: SeqOp[] = [];
    const duplicates: string[] = [];
    for (const op of ops) {
      if (seen.has(op.opId)) {
        duplicates.push(op.opId);
        continue;
      }
      seen.add(op.opId);
      board.head += 1;
      const seqOp = { ...op, seq: board.head } as SeqOp;
      log.push(seqOp);
      committed.push(seqOp);
    }
    return { committed, duplicates, head: board.head };
  }

  async opsSince(boardId: string, since: number, limit: number): Promise<SeqOp[]> {
    const log = this.logs.get(boardId) ?? [];
    // seq n lives at index n-1 because sequences are contiguous from 1.
    return log.slice(since, since + limit);
  }

  async latestSnapshot(boardId: string): Promise<Snapshot | null> {
    return this.snapshots.get(boardId) ?? null;
  }

  async saveSnapshot(boardId: string, snapshot: Snapshot): Promise<void> {
    const current = this.snapshots.get(boardId);
    if (!current || snapshot.seq > current.seq) this.snapshots.set(boardId, snapshot);
  }

  async close(): Promise<void> {}
}
