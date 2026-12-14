import {
  clientMessageSchema,
  decodeTimestamp,
  isWithinDrift,
  MAX_OPS_PER_BATCH,
  opSchema,
  randomId,
  type ClientMessage,
  type Op,
  type Peer,
  type PresenceUser,
  type SeqOp,
  type ServerMessage,
} from '@tandem/core';
import type { Bus, BusHandler } from './bus.js';
import type { Config } from './config.js';
import type { Metrics } from './metrics.js';
import { TokenBucket } from './rate-limit.js';
import { loadBoardState, type OpStore } from './store.js';

export interface Logger {
  debug(obj: object, msg?: string): void;
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/** Minimal socket surface so the hub is testable without a real WebSocket. */
export interface Connection {
  send(data: string): void;
  close(code: number, reason: string): void;
}

type BusMessage =
  | { type: 'ops'; origin: string; ops: SeqOp[] }
  | { type: 'presence'; origin: string; peers: Peer[] }
  | { type: 'presence-request'; origin: string };

interface Session {
  clientId: string;
  boardId: string;
  conn: Connection;
  actor: string | null;
  user: PresenceUser | null;
  focus: string | null;
  bucket: TokenBucket;
  /** While replaying history, live ops are buffered so the client sees them in order. */
  catchingUp: boolean;
  buffered: SeqOp[];
  sentSeq: number;
  closed: boolean;
  /** Serialises message handling per connection so ops are appended in arrival order. */
  queue: Promise<void>;
}

interface Room {
  boardId: string;
  sessions: Set<Session>;
  remotePresence: Map<string, { peers: Peer[]; expiresAt: number }>;
  handler: BusHandler;
  ready: Promise<void>;
}

const channelFor = (boardId: string) => `board:${boardId}`;

export interface HubDeps {
  store: OpStore;
  bus: Bus;
  config: Config;
  metrics: Metrics;
  logger?: Logger;
  now?: () => number;
}

/**
 * Per-instance coordinator for live board sessions.
 *
 * Write path: validate -> append to the op log (assigns seq) -> ack sender ->
 * publish committed ops on the bus -> every instance forwards them to its local
 * sockets. The database is the source of truth; the bus is a best-effort
 * accelerator, and clients repair any gap by asking for a replay.
 */
export class Hub {
  private readonly rooms = new Map<string, Room>();
  private readonly compacting = new Set<string>();
  private readonly log: Logger;
  private readonly now: () => number;
  private heartbeat: NodeJS.Timeout | null = null;
  private readonly count: {
    opsCommitted: (n?: number) => void;
    opsDuplicate: (n?: number) => void;
    opsRejected: (n?: number, labels?: Record<string, string>) => void;
    snapshots: (n?: number) => void;
    busErrors: (n?: number) => void;
  };

  constructor(private readonly deps: HubDeps) {
    this.log = deps.logger ?? silentLogger;
    this.now = deps.now ?? Date.now;
    const m = deps.metrics;
    this.count = {
      opsCommitted: m.counter('tandem_ops_committed_total', 'Ops durably appended to the log'),
      opsDuplicate: m.counter('tandem_ops_duplicate_total', 'Retried ops acknowledged without re-append'),
      opsRejected: m.counter('tandem_ops_rejected_total', 'Ops rejected by validation, by reason'),
      snapshots: m.counter('tandem_snapshots_total', 'Board snapshots written by compaction'),
      busErrors: m.counter('tandem_bus_errors_total', 'Failed publishes to the fan-out bus'),
    };
    m.gauge('tandem_rooms_active', 'Boards with at least one local socket', () => this.rooms.size);
    m.gauge('tandem_sessions_active', 'Open WebSocket sessions on this instance', () => this.sessionCount());
  }

  start(): void {
    const every = Math.max(1000, Math.floor(this.deps.config.presenceTtlMs / 3));
    this.heartbeat = setInterval(() => this.presenceHeartbeat(), every);
    this.heartbeat.unref();
  }

  async stop(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const room of [...this.rooms.values()]) {
      for (const s of [...room.sessions]) s.conn.close(1001, 'server shutting down');
      await this.leaveRoom(room, null);
    }
  }

  sessionCount(): number {
    let n = 0;
    for (const r of this.rooms.values()) n += r.sessions.size;
    return n;
  }

  /** Attach a socket to a board. The caller must have verified the board exists. */
  async connect(boardId: string, conn: Connection): Promise<{ onMessage(raw: string): void; onClose(): void }> {
    const session: Session = {
      clientId: randomId(10),
      boardId,
      conn,
      actor: null,
      user: null,
      focus: null,
      bucket: new TokenBucket(this.deps.config.opsPerSecond, this.deps.config.opsBurst, this.now),
      catchingUp: true,
      buffered: [],
      sentSeq: 0,
      closed: false,
      queue: Promise.resolve(),
    };
    const room = this.roomFor(boardId);
    room.sessions.add(session);
    await room.ready;

    return {
      onMessage: (raw: string) => {
        session.queue = session.queue
          .then(() => this.handleMessage(session, raw))
          .catch((err: unknown) => {
            this.log.error({ err, boardId, clientId: session.clientId }, 'message handling failed');
            this.send(session, { t: 'error', code: 'internal', message: 'internal error' });
          });
      },
      onClose: () => {
        session.closed = true;
        room.sessions.delete(session);
        if (room.sessions.size === 0) {
          void this.leaveRoom(room, session);
        } else if (session.user) {
          void this.publishPresence(room);
        }
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Message handling
  // ---------------------------------------------------------------------------

  private async handleMessage(session: Session, raw: string): Promise<void> {
    if (session.closed) return;
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      this.send(session, { t: 'error', code: 'bad_message', message: 'message is not valid JSON' });
      return;
    }
    const parsed = clientMessageSchema.safeParse(json);
    if (!parsed.success) {
      const partial = partitionOps(json);
      if (partial) {
        // One malformed op must not sink a whole batch: reject it, keep the rest.
        this.count.opsRejected(partial.invalid.length, { reason: 'schema' });
        this.send(session, {
          t: 'error',
          code: 'bad_message',
          message: partial.firstIssue,
          ...(partial.invalid.length > 0 ? { opIds: partial.invalid } : {}),
        });
        if (partial.valid.length > 0) await this.onOps(session, partial.valid);
        return;
      }
      const issue = parsed.error.issues[0];
      this.count.opsRejected(1, { reason: 'schema' });
      this.send(session, {
        t: 'error',
        code: 'bad_message',
        message: issue ? `${issue.path.join('.') || 'message'}: ${issue.message}` : 'invalid message',
      });
      return;
    }
    const msg: ClientMessage = parsed.data;
    switch (msg.t) {
      case 'hello':
        return this.onHello(session, msg);
      case 'ops':
        return this.onOps(session, msg.ops);
      case 'sync':
        if (!session.actor) return this.notReady(session);
        return this.replay(session, msg.since, false);
      case 'presence':
        if (!session.actor) return this.notReady(session);
        session.focus = msg.focus;
        return this.publishPresence(this.roomFor(session.boardId));
      case 'ping':
        this.send(session, { t: 'pong' });
        return;
    }
  }

  private async onHello(session: Session, msg: Extract<ClientMessage, { t: 'hello' }>): Promise<void> {
    session.actor = msg.actor;
    session.user = msg.user;
    const board = await this.deps.store.getBoard(session.boardId);
    this.send(session, { t: 'welcome', clientId: session.clientId, head: board?.head ?? 0 });
    await this.replay(session, msg.since, true);
    await this.publishPresence(this.roomFor(session.boardId));
  }

  /** Stream history after `since` (snapshot + ops when far behind), then release buffered live ops. */
  private async replay(session: Session, since: number, allowSnapshot: boolean): Promise<void> {
    session.catchingUp = true;
    const { store, config } = this.deps;
    let cursor = since;
    if (allowSnapshot) {
      const snapshot = await store.latestSnapshot(session.boardId);
      if (snapshot && snapshot.seq - since > config.catchupPageSize) {
        this.send(session, { t: 'snapshot', seq: snapshot.seq, state: snapshot.state });
        cursor = snapshot.seq;
      }
    }
    for (;;) {
      const page = await store.opsSince(session.boardId, cursor, config.catchupPageSize);
      if (page.length > 0) {
        this.send(session, { t: 'ops', ops: page });
        cursor = (page[page.length - 1] as SeqOp).seq;
      }
      if (page.length < config.catchupPageSize) break;
    }
    session.sentSeq = Math.max(session.sentSeq, cursor);
    const live = session.buffered.filter((op) => op.seq > cursor);
    session.buffered = [];
    session.catchingUp = false;
    if (live.length > 0) this.deliver(session, live);
  }

  private async onOps(session: Session, ops: Op[]): Promise<void> {
    if (!session.actor) return this.notReady(session);
    if (!session.bucket.tryTake(ops.length)) {
      this.count.opsRejected(ops.length, { reason: 'rate_limited' });
      this.send(session, { t: 'error', code: 'rate_limited', message: 'too many ops, slow down' });
      return;
    }

    const valid: Op[] = [];
    const spoofed: string[] = [];
    const drifted: string[] = [];
    const now = this.now();
    for (const op of ops) {
      if (op.actor !== session.actor || decodeTimestamp(op.ts).node !== session.actor) spoofed.push(op.opId);
      else if (!isWithinDrift(op.ts, now, this.deps.config.maxClockDriftMs)) drifted.push(op.opId);
      else valid.push(op);
    }
    if (spoofed.length > 0) {
      this.count.opsRejected(spoofed.length, { reason: 'actor_mismatch' });
      this.send(session, {
        t: 'error',
        code: 'actor_mismatch',
        message: 'op actor/clock node must match the connection actor',
        opIds: spoofed,
      });
    }
    if (drifted.length > 0) {
      this.count.opsRejected(drifted.length, { reason: 'clock_drift' });
      this.send(session, {
        t: 'error',
        code: 'clock_drift',
        message: `op timestamp is more than ${this.deps.config.maxClockDriftMs}ms in the future`,
        opIds: drifted,
      });
    }
    if (valid.length === 0) return;

    const result = await this.deps.store.appendOps(session.boardId, valid);
    const before = result.head - result.committed.length;
    this.count.opsCommitted(result.committed.length);
    this.count.opsDuplicate(result.duplicates.length);
    this.send(session, { t: 'ack', opIds: valid.map((op) => op.opId) });

    if (result.committed.length > 0) {
      const message: BusMessage = { type: 'ops', origin: this.deps.config.instanceId, ops: result.committed };
      try {
        await this.deps.bus.publish(channelFor(session.boardId), JSON.stringify(message));
      } catch (err) {
        // Ops are durable; deliver locally and let remote clients repair via replay.
        this.count.busErrors();
        this.log.warn({ err, boardId: session.boardId }, 'bus publish failed; delivering locally only');
        this.onBusMessage(this.roomFor(session.boardId), message);
      }
    }

    const every = this.deps.config.snapshotEvery;
    if (Math.floor(result.head / every) > Math.floor(before / every)) void this.compact(session.boardId);
  }

  /** Fold the op log into a snapshot so late joiners and cold loads stay fast. */
  async compact(boardId: string): Promise<void> {
    if (this.compacting.has(boardId)) return;
    this.compacting.add(boardId);
    try {
      const snapshot = await loadBoardState(this.deps.store, boardId, this.deps.config.catchupPageSize);
      await this.deps.store.saveSnapshot(boardId, snapshot);
      this.count.snapshots();
      this.log.info({ boardId, seq: snapshot.seq }, 'snapshot written');
    } catch (err) {
      this.log.error({ err, boardId }, 'compaction failed');
    } finally {
      this.compacting.delete(boardId);
    }
  }

  // ---------------------------------------------------------------------------
  // Rooms, fan-out and presence
  // ---------------------------------------------------------------------------

  private roomFor(boardId: string): Room {
    const existing = this.rooms.get(boardId);
    if (existing) return existing;
    const created: Room = {
      boardId,
      sessions: new Set(),
      remotePresence: new Map(),
      handler: (raw) => this.onBusMessage(created, parseBusMessage(raw)),
      ready: Promise.resolve(),
    };
    created.ready = this.deps.bus
      .subscribe(channelFor(boardId), created.handler)
      .then(() =>
        this.deps.bus.publish(
          channelFor(boardId),
          JSON.stringify({ type: 'presence-request', origin: this.deps.config.instanceId } satisfies BusMessage),
        ),
      )
      .catch((err: unknown) => {
        this.count.busErrors();
        this.log.warn({ err, boardId }, 'bus subscribe failed; room is local-only');
      });
    this.rooms.set(boardId, created);
    return created;
  }

  private async leaveRoom(room: Room, _last: Session | null): Promise<void> {
    if (room.sessions.size > 0 || this.rooms.get(room.boardId) !== room) return;
    this.rooms.delete(room.boardId);
    const { bus, config } = this.deps;
    try {
      await bus.publish(
        channelFor(room.boardId),
        JSON.stringify({ type: 'presence', origin: config.instanceId, peers: [] } satisfies BusMessage),
      );
      await bus.unsubscribe(channelFor(room.boardId), room.handler);
    } catch (err) {
      this.log.warn({ err, boardId: room.boardId }, 'failed to leave bus channel');
    }
  }

  private onBusMessage(room: Room, msg: BusMessage | null): void {
    if (!msg) return;
    switch (msg.type) {
      case 'ops':
        for (const s of room.sessions) {
          if (s.closed || !s.actor) continue;
          if (s.catchingUp) s.buffered.push(...msg.ops);
          else this.deliver(s, msg.ops);
        }
        break;
      case 'presence':
        if (msg.origin === this.deps.config.instanceId) return;
        if (msg.peers.length === 0) room.remotePresence.delete(msg.origin);
        else
          room.remotePresence.set(msg.origin, {
            peers: msg.peers,
            expiresAt: this.now() + this.deps.config.presenceTtlMs,
          });
        this.broadcastPresence(room);
        break;
      case 'presence-request':
        if (msg.origin !== this.deps.config.instanceId && room.sessions.size > 0) void this.publishPresence(room);
        break;
    }
  }

  private deliver(session: Session, ops: SeqOp[]): void {
    // Deliveries can arrive out of order across instances. Forward everything
    // (ops are idempotent) and let the client detect and repair real gaps.
    for (const op of ops) if (op.seq > session.sentSeq) session.sentSeq = op.seq;
    this.send(session, { t: 'ops', ops });
  }

  private localPeers(room: Room): Peer[] {
    const peers: Peer[] = [];
    for (const s of room.sessions) {
      if (!s.actor || !s.user || s.closed) continue;
      peers.push({ clientId: s.clientId, actor: s.actor, user: s.user, focus: s.focus });
    }
    return peers;
  }

  private async publishPresence(room: Room): Promise<void> {
    const peers = this.localPeers(room);
    this.broadcastPresence(room);
    try {
      await this.deps.bus.publish(
        channelFor(room.boardId),
        JSON.stringify({ type: 'presence', origin: this.deps.config.instanceId, peers } satisfies BusMessage),
      );
    } catch (err) {
      this.count.busErrors();
      this.log.warn({ err, boardId: room.boardId }, 'presence publish failed');
    }
  }

  private broadcastPresence(room: Room): void {
    const now = this.now();
    const peers = this.localPeers(room);
    for (const [origin, entry] of room.remotePresence) {
      if (entry.expiresAt < now) room.remotePresence.delete(origin);
      else peers.push(...entry.peers);
    }
    peers.sort((a, b) => a.clientId.localeCompare(b.clientId));
    for (const s of room.sessions) if (s.actor && !s.closed) this.send(s, { t: 'presence', peers });
  }

  private presenceHeartbeat(): void {
    for (const room of this.rooms.values()) void this.publishPresence(room);
  }

  // ---------------------------------------------------------------------------

  private notReady(session: Session): void {
    this.send(session, { t: 'error', code: 'not_ready', message: 'send hello first' });
  }

  private send(session: Session, message: ServerMessage): void {
    if (session.closed) return;
    try {
      session.conn.send(JSON.stringify(message));
    } catch (err) {
      this.log.debug({ err, clientId: session.clientId }, 'send failed');
    }
  }
}

function parseBusMessage(raw: string): BusMessage | null {
  try {
    const msg = JSON.parse(raw) as BusMessage;
    return typeof msg === 'object' && msg !== null && typeof msg.type === 'string' ? msg : null;
  } catch {
    return null;
  }
}

/**
 * For an `ops` envelope that failed validation, split ops into valid and
 * invalid so the client can drop exactly the bad ones from its outbox.
 */
function partitionOps(json: unknown): { valid: Op[]; invalid: string[]; firstIssue: string } | null {
  if (typeof json !== 'object' || json === null) return null;
  const { t, ops } = json as { t?: unknown; ops?: unknown };
  if (t !== 'ops' || !Array.isArray(ops) || ops.length === 0 || ops.length > MAX_OPS_PER_BATCH) return null;
  const valid: Op[] = [];
  const invalid: string[] = [];
  let firstIssue = 'invalid op';
  for (const candidate of ops) {
    const result = opSchema.safeParse(candidate);
    if (result.success) {
      valid.push(result.data);
      continue;
    }
    if (invalid.length === 0) {
      const issue = result.error.issues[0];
      if (issue) firstIssue = `op.${issue.path.join('.')}: ${issue.message}`;
    }
    const opId =
      typeof candidate === 'object' && candidate !== null ? (candidate as { opId?: unknown }).opId : undefined;
    if (typeof opId === 'string') invalid.push(opId);
  }
  return { valid, invalid, firstIssue };
}
