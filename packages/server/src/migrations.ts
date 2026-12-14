import type pg from 'pg';

/** Ordered, append-only schema migrations. Never edit a shipped entry; add a new one. */
export const MIGRATIONS: { id: number; name: string; sql: string }[] = [
  {
    id: 1,
    name: 'boards_ops_snapshots',
    sql: `
      CREATE TABLE boards (
        id          text PRIMARY KEY,
        name        text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
        head_seq    bigint NOT NULL DEFAULT 0,
        created_at  timestamptz NOT NULL DEFAULT now()
      );

      -- Per-board, gap-free op log. (board_id, seq) is the read path for catch-up,
      -- (board_id, op_id) makes client retries idempotent.
      CREATE TABLE ops (
        board_id    text   NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
        seq         bigint NOT NULL,
        op_id       text   NOT NULL,
        actor       text   NOT NULL,
        hlc         text   NOT NULL,
        kind        text   NOT NULL CHECK (kind IN ('column', 'card')),
        entity_id   text   NOT NULL,
        payload     jsonb  NOT NULL,
        received_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (board_id, seq),
        UNIQUE (board_id, op_id)
      );
      CREATE INDEX ops_entity_idx ON ops (board_id, entity_id);

      CREATE TABLE snapshots (
        board_id    text   NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
        seq         bigint NOT NULL,
        state       jsonb  NOT NULL,
        created_at  timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (board_id, seq)
      );
    `,
  },
  {
    id: 2,
    name: 'boards_created_at_idx',
    sql: `CREATE INDEX boards_created_at_idx ON boards (created_at DESC);`,
  },
];

const MIGRATION_LOCK_KEY = 0x7a6d_6272; // arbitrary constant shared by every instance

/**
 * Apply pending migrations. Safe to call from several instances booting at
 * once: a session-level advisory lock serialises them and each migration runs
 * in its own transaction together with its bookkeeping row.
 */
export async function migrate(pool: pg.Pool): Promise<number[]> {
  const client = await pool.connect();
  const applied: number[] = [];
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id integer PRIMARY KEY,
        name text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const { rows } = await client.query<{ id: number }>('SELECT id FROM schema_migrations');
    const done = new Set(rows.map((r) => r.id));
    for (const m of MIGRATIONS) {
      if (done.has(m.id)) continue;
      await client.query('BEGIN');
      try {
        await client.query(m.sql);
        await client.query('INSERT INTO schema_migrations (id, name) VALUES ($1, $2)', [m.id, m.name]);
        await client.query('COMMIT');
        applied.push(m.id);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => undefined);
    client.release();
  }
  return applied;
}
