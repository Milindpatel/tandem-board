import { BoardDoc, type Card, type Column } from './doc.js';
import { keyForIndex } from './fractional-index.js';
import { HybridClock } from './hlc.js';
import { randomId } from './ids.js';
import type {
  CardFields,
  ClientMessage,
  ColumnFields,
  DocState,
  Op,
  Peer,
  PresenceUser,
  SeqOp,
  ServerMessage,
} from './schema.js';
import { MAX_OPS_PER_BATCH } from './schema.js';

export type ConnectionStatus = 'offline' | 'connecting' | 'syncing' | 'online';

export interface Transport {
  send(message: ClientMessage): void;
}

/** Everything a client needs to survive a reload with unsynced edits. */
export interface PersistedClientState {
  version: 1;
  state: DocState;
  pending: Op[];
  lastSeq: number;
  clock: string;
}

export interface SyncClientOptions {
  actor: string;
  user: PresenceUser;
  now?: () => number;
  restore?: PersistedClientState | null;
}

export interface SyncError {
  code: string;
  message: string;
}

/**
 * Offline-first sync engine. Transport-agnostic and isomorphic: the browser
 * wires it to a WebSocket, the integration tests to the `ws` package.
 *
 * Local edits are applied optimistically and queued in an outbox until the
 * server acknowledges them. Because ops are idempotent CRDT writes, the whole
 * outbox is simply re-sent after every reconnect.
 *
 * The server assigns each committed op a per-board sequence number. The client
 * tracks the highest *contiguous* sequence it has applied and resumes from it,
 * buffering out-of-order deliveries and requesting a replay if a gap appears.
 */
export class SyncClient {
  readonly doc = new BoardDoc();
  readonly actor: string;
  private readonly clock: HybridClock;
  private user: PresenceUser;
  private transport: Transport | null = null;
  private readonly pending = new Map<string, Op>();
  private readonly inflight = new Set<string>();
  private lastSeq = 0;
  private readonly aheadSeqs = new Set<number>();
  private resyncRequested = false;
  private statusValue: ConnectionStatus = 'offline';
  private peersValue: Peer[] = [];
  private clientIdValue: string | null = null;
  private serverHead = 0;
  private readonly listeners = new Set<() => void>();
  private tick = 0;
  readonly errors: SyncError[] = [];

  constructor(options: SyncClientOptions) {
    this.actor = options.actor;
    this.user = options.user;
    this.clock = new HybridClock(options.actor, options.now);
    const restored = options.restore;
    if (restored && restored.version === 1) {
      this.doc.merge(restored.state);
      for (const op of restored.pending) this.pending.set(op.opId, op);
      this.lastSeq = restored.lastSeq;
      this.clock.restore(restored.clock);
    }
  }

  // ---------------------------------------------------------------------------
  // Observable state (shaped for React's useSyncExternalStore)
  // ---------------------------------------------------------------------------

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Changes whenever anything observable changes. */
  get snapshotVersion(): number {
    return this.tick;
  }

  get status(): ConnectionStatus {
    return this.statusValue;
  }
  get peers(): Peer[] {
    return this.peersValue;
  }
  get clientId(): string | null {
    return this.clientIdValue;
  }
  get pendingCount(): number {
    return this.pending.size;
  }
  get syncedSeq(): number {
    return this.lastSeq;
  }
  get head(): number {
    return this.serverHead;
  }

  persist(): PersistedClientState {
    return {
      version: 1,
      state: this.doc.toState(),
      pending: [...this.pending.values()],
      lastSeq: this.lastSeq,
      clock: this.clock.peek(),
    };
  }

  // ---------------------------------------------------------------------------
  // Connection lifecycle
  // ---------------------------------------------------------------------------

  /** Call when the transport is open. Sends hello and replays the outbox. */
  connect(transport: Transport): void {
    this.transport = transport;
    this.inflight.clear();
    this.resyncRequested = false;
    this.aheadSeqs.clear();
    this.setStatus('syncing');
    transport.send({ t: 'hello', actor: this.actor, since: this.lastSeq, user: this.user });
    this.flush();
  }

  /** Call when the transport closes. Edits keep working locally. */
  disconnect(): void {
    this.transport = null;
    this.inflight.clear();
    this.peersValue = [];
    this.clientIdValue = null;
    this.setStatus('offline');
  }

  markConnecting(): void {
    if (this.statusValue === 'offline') this.setStatus('connecting');
  }

  setFocus(cardId: string | null): void {
    this.transport?.send({ t: 'presence', focus: cardId });
  }

  receive(message: ServerMessage): void {
    switch (message.t) {
      case 'welcome':
        this.clientIdValue = message.clientId;
        this.serverHead = message.head;
        if (this.lastSeq > message.head) {
          // Server history is behind us (e.g. database restored). Start over; the
          // CRDT merge keeps our data and the outbox re-sends local edits.
          this.lastSeq = 0;
        }
        this.maybeOnline();
        break;
      case 'snapshot':
        this.doc.merge(message.state);
        if (message.seq > this.lastSeq) this.lastSeq = message.seq;
        this.advanceContiguous();
        this.notify();
        break;
      case 'ops':
        this.applyRemote(message.ops);
        break;
      case 'ack':
        for (const opId of message.opIds) {
          this.pending.delete(opId);
          this.inflight.delete(opId);
        }
        this.flush();
        this.maybeOnline();
        this.notify();
        break;
      case 'presence':
        this.peersValue = message.peers;
        this.notify();
        break;
      case 'error':
        this.errors.push({ code: message.code, message: message.message });
        if (this.errors.length > 20) this.errors.shift();
        if (message.code === 'rate_limited') {
          // The batch was refused as a whole, not rejected: re-send it after a pause.
          this.inflight.clear();
          setTimeout(() => this.flush(), 1000);
        } else if (message.opIds) {
          // Rejected ops will never be accepted; drop them from the outbox so the
          // queue does not wedge. They remain applied locally until overwritten.
          for (const opId of message.opIds) {
            this.pending.delete(opId);
            this.inflight.delete(opId);
          }
        }
        this.notify();
        break;
      case 'pong':
        break;
    }
  }

  // ---------------------------------------------------------------------------
  // Mutations
  // ---------------------------------------------------------------------------

  addColumn(title: string, index?: number): string {
    const id = randomId();
    const keys = this.doc.columns().map((c) => c.position);
    this.emitColumn(id, { title, position: keyForIndex(keys, index ?? keys.length), deleted: false });
    return id;
  }

  renameColumn(id: string, title: string): void {
    this.emitColumn(id, { title });
  }

  moveColumn(id: string, toIndex: number): void {
    const others = this.doc.columns().filter((c) => c.id !== id);
    this.emitColumn(id, {
      position: keyForIndex(
        others.map((c) => c.position),
        toIndex,
      ),
    });
  }

  deleteColumn(id: string): void {
    this.emitColumn(id, { deleted: true });
  }

  addCard(columnId: string, title: string, index?: number): string {
    const id = randomId();
    const keys = this.doc.cards(columnId).map((c) => c.position);
    this.emitCard(id, {
      columnId,
      title,
      description: '',
      color: 'none',
      position: keyForIndex(keys, index ?? keys.length),
      deleted: false,
    });
    return id;
  }

  updateCard(id: string, patch: Partial<Pick<CardFields, 'title' | 'description' | 'color'>>): void {
    this.emitCard(id, patch);
  }

  /** Move a card to `toIndex` within `columnId` (same or different column) as one atomic op. */
  moveCard(id: string, columnId: string, toIndex: number): void {
    const siblings = this.doc.cards(columnId).filter((c) => c.id !== id);
    this.emitCard(id, {
      columnId,
      position: keyForIndex(
        siblings.map((c) => c.position),
        toIndex,
      ),
    });
  }

  deleteCard(id: string): void {
    this.emitCard(id, { deleted: true });
  }

  columns(): Column[] {
    return this.doc.columns();
  }

  cards(columnId: string): Card[] {
    return this.doc.cards(columnId);
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private emitColumn(id: string, set: Partial<ColumnFields>): void {
    this.emit({ opId: randomId(16), actor: this.actor, ts: this.clock.now(), kind: 'column', id, set });
  }

  private emitCard(id: string, set: Partial<CardFields>): void {
    this.emit({ opId: randomId(16), actor: this.actor, ts: this.clock.now(), kind: 'card', id, set });
  }

  private emit(op: Op): void {
    this.doc.apply(op);
    this.pending.set(op.opId, op);
    this.flush();
    this.notify();
  }

  private flush(): void {
    if (!this.transport) return;
    const batch: Op[] = [];
    for (const op of this.pending.values()) {
      if (this.inflight.has(op.opId)) continue;
      batch.push(op);
      if (batch.length === MAX_OPS_PER_BATCH) break;
    }
    if (batch.length === 0) return;
    for (const op of batch) this.inflight.add(op.opId);
    this.transport.send({ t: 'ops', ops: batch });
    if (this.statusValue === 'online') this.setStatus('syncing');
  }

  private applyRemote(ops: SeqOp[]): void {
    for (const op of ops) {
      try {
        this.clock.receive(op.ts);
      } catch {
        // A peer with a skewed clock; the server already bounded drift, so keep the data.
      }
      const { seq, ...plain } = op;
      this.doc.apply(plain as Op);
      if (seq > this.lastSeq) this.aheadSeqs.add(seq);
    }
    this.advanceContiguous();
    if (this.aheadSeqs.size > 0 && !this.resyncRequested && this.transport) {
      // Out-of-order delivery (e.g. two server instances publishing concurrently)
      // or a dropped message: ask the server to replay from our contiguous point.
      this.resyncRequested = true;
      this.transport.send({ t: 'sync', since: this.lastSeq });
    }
    this.maybeOnline();
    this.notify();
  }

  private advanceContiguous(): void {
    for (const seq of [...this.aheadSeqs]) if (seq <= this.lastSeq) this.aheadSeqs.delete(seq);
    while (this.aheadSeqs.delete(this.lastSeq + 1)) this.lastSeq++;
    if (this.lastSeq > this.serverHead) this.serverHead = this.lastSeq;
    if (this.aheadSeqs.size === 0) this.resyncRequested = false;
  }

  private maybeOnline(): void {
    if (!this.transport || this.clientIdValue === null) return;
    const caughtUp = this.lastSeq >= this.serverHead && this.aheadSeqs.size === 0;
    this.setStatus(caughtUp && this.inflight.size === 0 ? 'online' : 'syncing');
  }

  private setStatus(status: ConnectionStatus): void {
    if (this.statusValue === status) return;
    this.statusValue = status;
    this.notify();
  }

  private notify(): void {
    this.tick++;
    for (const listener of this.listeners) listener();
  }
}
