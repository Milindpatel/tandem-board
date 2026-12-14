# tandem-board

[![CI](https://github.com/Milindpatel/tandem-board/actions/workflows/ci.yml/badge.svg)](https://github.com/Milindpatel/tandem-board/actions/workflows/ci.yml)

**A real-time collaborative kanban board that keeps working offline and scales horizontally.** Every edit is a
field-level CRDT write stamped with a hybrid logical clock, so replicas converge no matter the order, duplication or
delay of messages. Clients apply edits optimistically and queue them in a persistent outbox. Stateless WebSocket servers
append ops to a gap-free PostgreSQL log and fan them out to every other instance over Redis. It's a small, end-to-end
example of the sync architecture behind tools like Linear, Figma and Notion: the convergence and multi-instance
guarantees are covered by property-based tests and by integration tests against real infrastructure.

## Features

- **Conflict-free editing.** Each field of each column or card is an LWW register ordered by a
  [hybrid logical clock](https://cse.buffalo.edu/tech-reports/2014-04.pdf). Concurrent edits to different fields of the
  same card both survive, and a move is a single atomic `{columnId, position}` write.
- **Offline-first client.** Edits apply instantly, persist (state, outbox and clock) to `localStorage`, survive reloads
  and replay idempotently on reconnect. The UI has a _Simulate offline_ toggle to show this.
- **Fractional indexing** for ordering, so moving a card writes one key instead of renumbering the list. Appends and
  prepends step a digit, so keys grow about one character every 60 inserts.
- **Gap-free per-board op log.** Sequence numbers are assigned under the board's row lock, so they commit in order. Clients
  resume from _the highest contiguous seq they hold_, buffer out-of-order deliveries and ask for a replay when a gap
  appears.
- **Horizontal scale-out.** Any number of instances share PostgreSQL and Redis pub/sub. Presence (who's here and which
  card they're looking at) is aggregated across instances, and an instance's peers expire after a TTL if it dies.
- **Snapshot compaction.** Every _N_ ops the log is folded into a snapshot. Far-behind or new clients get the snapshot
  plus the tail instead of the whole history.
- **Defensive server.** Zod-validated protocol with per-op rejection (one bad op doesn't sink its batch), actor/clock
  spoofing checks, a clock-drift guard, per-connection token-bucket rate limiting, payload limits, and migrations made
  safe for concurrent boots with an advisory lock.
- **Operability.** `/healthz` with dependency checks, Prometheus `/metrics`, structured logs, an audit API for the raw op
  log, and graceful shutdown.
- **Runs with zero infrastructure.** Without `DATABASE_URL`/`REDIS_URL` the server uses an in-memory store and bus, so
  you can try it with one command.

## Architecture

```mermaid
flowchart LR
  subgraph Browser A
    UA[React UI] --> SA[SyncClient<br/>CRDT doc · HLC · outbox]
    SA <--> LS[(localStorage)]
  end
  subgraph Browser B
    UB[React UI] --> SB[SyncClient]
  end
  SA <-- WebSocket --> I1
  SB <-- WebSocket --> I2
  subgraph "Server instance 1"
    I1[Fastify + Hub<br/>validate · rate-limit · presence]
  end
  subgraph "Server instance 2"
    I2[Fastify + Hub]
  end
  I1 -- "append (row lock → seq)" --> PG[(PostgreSQL<br/>boards · ops · snapshots)]
  I2 -- append --> PG
  I1 <-- "pub/sub board:&lt;id&gt;" --> R[(Redis)]
  I2 <-- pub/sub --> R
```

**Write path:** client applies the op locally → sends it → hub validates (schema, actor, drift, rate) → `appendOps`
assigns `seq` in one transaction → hub acks the sender → publishes the committed ops to `board:<id>` → every instance
forwards them to its local sockets (including the sender, which advances its resume point).

**Read/recovery path:** on `hello {since}` the hub sends `welcome {head}`, then a snapshot if the client is more than one
page behind, then op pages. Live ops that arrive during the replay are buffered and released afterwards so the client
sees them in order. Any remaining reordering (two instances publishing concurrently) is repaired by the client's gap
detector, which sends `sync {since}`.

| Package           | What it contains                                                                                                                                      |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core`   | Isomorphic engine: HLC, fractional index, `BoardDoc` CRDT, Zod wire protocol, transport-agnostic `SyncClient`                                         |
| `packages/server` | Fastify HTTP + WebSocket server, `Hub` (rooms, fan-out, presence, compaction), `PgStore`/`MemoryStore`, `RedisBus`/`InMemoryBus`, migrations, metrics |
| `packages/web`    | Vite + React 19 client: board list, drag-and-drop board, card editor, presence avatars, connection status                                             |

## Tech stack

TypeScript 6 · Node.js 22 · Fastify 5 + @fastify/websocket · PostgreSQL 17 (`pg`) · Redis 7 (`ioredis`) · Zod 4 ·
React 19 · Vite 8 · Vitest 5 + fast-check · ESLint 10 + typescript-eslint · Prettier · Docker Compose · GitHub Actions

## Quick start

**Try it with no dependencies** (in-memory, single instance):

```bash
npm install
npm run build
WEB_DIST=packages/web/dist npm start      # http://localhost:3000
```

**Full cluster with Docker** (PostgreSQL, Redis and two app instances):

```bash
docker compose up --build
# open http://localhost:3001 and http://localhost:3002 side by side, on the same board
```

**Local development** (hot reload; needs Postgres and Redis, e.g. `docker compose up postgres redis`):

```bash
cp .env.example .env              # then export the variables, or set them in your shell
npm install
npm run build -w @tandem/core
npm run dev:server                # API + WebSocket on :3000
npm run dev:web                   # Vite on :5173, proxies /api and /ws to :3000
```

Things to try: open the same board in two windows, tick **Simulate offline** in one, make conflicting edits in both
(rename the same column, drag the same card to different columns), then untick it. Both windows converge, and the status
pill shows the queued-op count draining.

### HTTP API

| Method & path                         | Description                                                         |
| ------------------------------------- | ------------------------------------------------------------------- |
| `POST /api/boards` `{name}`           | Create a board                                                      |
| `GET /api/boards`                     | List recent boards                                                  |
| `GET /api/boards/:id`                 | Board metadata, including `head` (latest seq)                       |
| `GET /api/boards/:id/state`           | Materialised board (snapshot + log), with a state `digest`          |
| `GET /api/boards/:id/ops?since&limit` | Raw op log, paginated (audit trail)                                 |
| `GET /ws/boards/:id`                  | WebSocket sync endpoint (protocol in `packages/core/src/schema.ts`) |
| `GET /healthz`, `GET /metrics`        | Readiness with dependency checks; Prometheus metrics                |

## Testing

```bash
npm run lint             # ESLint + Prettier check
npm run typecheck        # tsc across all packages
npm run test:unit        # core + server unit tests (no infrastructure needed)

# integration tests need real PostgreSQL and Redis:
docker compose up -d postgres redis
docker compose exec postgres createdb -U tandem tandem_test
TEST_DATABASE_URL=postgres://tandem:tandem@localhost:5432/tandem_test \
TEST_REDIS_URL=redis://localhost:6379 npm run test:integration
```

What the suites prove:

- **CRDT convergence (property-based):** fast-check generates random op sets from three actors. Applying them in any
  shuffled order with duplicates, or merging two partial replicas, always yields the same state digest.
- **Fractional index ordering (property-based):** any sequence of random inserts stays strictly ordered.
- **Sync engine:** outbox and ack handling, resend on reconnect, contiguous-seq tracking and gap-triggered replays,
  merging a snapshot without losing local edits, reload persistence.
- **Hub:** a two-instance cluster simulated on a shared in-memory bus, offline catch-up, snapshot serving, duplicate
  retries, actor spoofing, clock drift, per-op schema rejection, rate limiting and presence lifecycle.
- **PostgreSQL integration:** 25 concurrent writers produce exactly seqs 1..75 with each batch contiguous, concurrent
  migration runs apply each migration once, plus idempotency, snapshot retention and state rebuild.
- **Cluster integration:** two real server instances on Postgres + Redis. Three WebSocket clients, one of them offline,
  make about 50 concurrent edits, and all replicas end with an identical digest that also matches the server's
  materialised state.

CI (`.github/workflows/ci.yml`) runs lint, build, typecheck, unit and integration tests against Postgres and Redis
service containers.

## Design decisions & trade-offs

- **State-per-field LWW instead of a sequence CRDT (RGA/Yjs).** Kanban edits are structured (title, column, position).
  LWW registers plus fractional indices give simple, inspectable ops and an easy-to-audit log. The cost is that two people
  editing the _same_ text field concurrently keep the later write rather than merging characters. Collaborative
  rich text would justify Yjs for card descriptions (see roadmap).
- **Server as an ordered relay, not an authority on state.** The server never needs to hold the document to accept
  writes. It validates, sequences and fans out, which keeps instances stateless and cheap. State is materialised only
  for compaction and the `/state` endpoint.
- **Per-board row lock for sequencing.** A global `bigserial` can commit out of order (seq 11 visible before seq 10),
  which would let a resuming client skip an op forever. Locking the board row serialises writers per board only, which
  is fine at kanban write rates. A hot board is bounded by single-row lock throughput, which can be addressed with
  batching or a per-board writer if needed.
- **Redis pub/sub is best-effort.** Delivery isn't durable, but it doesn't need to be: the database is the source of
  truth and clients detect gaps by sequence number and replay. Redis Streams would add redelivery, at the cost of
  consumer-group bookkeeping.
- **Tombstones are sticky.** A delete wins over concurrent edits to other fields, and only an explicit `deleted: false`
  restores an entity. Cards in a deleted column are hidden, not destroyed, so undoing a column delete brings them back.
- **Trusting client clocks, bounded.** HLC timestamps come from clients so offline edits order correctly. The server
  rejects timestamps more than `MAX_CLOCK_DRIFT_MS` ahead, and requires the clock's node id to equal the connection's
  actor so one client can't win ties as another.
- **No auth yet.** Board ids are unguessable random ids, which is not access control. See the roadmap.

## Roadmap

- Authentication and per-board roles (viewer/editor), with the actor id bound to the authenticated user
- Undo/redo from the local op history (inverse ops)
- Yjs-backed collaborative text for card descriptions
- Live cursors and drag ghosts over the presence channel
- Redis Streams fan-out with consumer groups, plus load tests (k6) for ops/sec per board
- Tombstone garbage collection once all known replicas have acknowledged past a seq

## License

[MIT](LICENSE)
