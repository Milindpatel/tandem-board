import { compareTimestamps } from './hlc.js';
import type { CardColor, DocState, EntityKind, EntityState, Op } from './schema.js';

/**
 * Board document CRDT: a map of entities, each a map of last-writer-wins
 * registers. A field is overwritten only by a write with a strictly greater
 * HLC timestamp, so applying any set of ops in any order, any number of times,
 * yields the same state (commutative, associative, idempotent).
 *
 * Deletes are a `deleted` LWW field (tombstone); edits to other fields never
 * resurrect a deleted entity, only an explicit `deleted: false` write can.
 */

export interface Column {
  id: string;
  title: string;
  position: string;
}

export interface Card {
  id: string;
  columnId: string;
  title: string;
  description: string;
  color: CardColor;
  position: string;
}

interface Entity {
  kind: EntityKind;
  id: string;
  fields: Map<string, unknown>;
  stamps: Map<string, string>;
}

const entityKey = (kind: EntityKind, id: string) => `${kind}:${id}`;

const byPosition = <T extends { position: string; id: string }>(a: T, b: T) =>
  a.position < b.position ? -1 : a.position > b.position ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

export class BoardDoc {
  private readonly entities = new Map<string, Entity>();
  private version = 0;

  /** Monotonic counter that increases whenever visible state may have changed. */
  get revision(): number {
    return this.version;
  }

  /** Apply an op. Returns true if any field changed. */
  apply(op: Op): boolean {
    let changed = false;
    for (const [field, value] of Object.entries(op.set)) {
      if (value === undefined) continue;
      if (this.writeField(op.kind, op.id, field, value, op.ts)) changed = true;
    }
    if (changed) this.version++;
    return changed;
  }

  /** Join another replica's full state into this one (state-based CRDT merge). */
  merge(state: DocState): boolean {
    let changed = false;
    for (const entity of state.entities) {
      for (const [field, stamp] of Object.entries(entity.stamps)) {
        if (this.writeField(entity.kind, entity.id, field, entity.fields[field], stamp)) changed = true;
      }
    }
    if (changed) this.version++;
    return changed;
  }

  /** Read a raw field (including tombstoned entities). */
  get(kind: EntityKind, id: string, field: string): unknown {
    return this.entities.get(entityKey(kind, id))?.fields.get(field);
  }

  has(kind: EntityKind, id: string): boolean {
    return this.entities.has(entityKey(kind, id));
  }

  /** Visible columns in display order. Columns missing required fields (partial replication) are hidden. */
  columns(): Column[] {
    const result: Column[] = [];
    for (const e of this.entities.values()) {
      if (e.kind !== 'column' || e.fields.get('deleted') === true) continue;
      const title = e.fields.get('title');
      const position = e.fields.get('position');
      if (typeof title !== 'string' || typeof position !== 'string') continue;
      result.push({ id: e.id, title, position });
    }
    return result.sort(byPosition);
  }

  /** Visible cards of a column in display order. Cards in deleted columns are hidden. */
  cards(columnId: string): Card[] {
    return this.allCards().filter((c) => c.columnId === columnId);
  }

  /** All visible cards whose column is visible. */
  allCards(): Card[] {
    const visibleColumns = new Set(this.columns().map((c) => c.id));
    const result: Card[] = [];
    for (const e of this.entities.values()) {
      if (e.kind !== 'card' || e.fields.get('deleted') === true) continue;
      const columnId = e.fields.get('columnId');
      const title = e.fields.get('title');
      const position = e.fields.get('position');
      if (typeof columnId !== 'string' || typeof title !== 'string' || typeof position !== 'string') continue;
      if (!visibleColumns.has(columnId)) continue;
      const description = e.fields.get('description');
      const color = e.fields.get('color');
      result.push({
        id: e.id,
        columnId,
        title,
        position,
        description: typeof description === 'string' ? description : '',
        color: (typeof color === 'string' ? color : 'none') as CardColor,
      });
    }
    return result.sort(byPosition);
  }

  card(id: string): Card | undefined {
    return this.allCards().find((c) => c.id === id);
  }

  toState(): DocState {
    const entities: EntityState[] = [];
    const keys = [...this.entities.keys()].sort();
    for (const key of keys) {
      const e = this.entities.get(key) as Entity;
      const fieldNames = [...e.stamps.keys()].sort();
      const fields: Record<string, unknown> = {};
      const stamps: Record<string, string> = {};
      for (const f of fieldNames) {
        fields[f] = e.fields.get(f);
        stamps[f] = e.stamps.get(f) as string;
      }
      entities.push({ kind: e.kind, id: e.id, fields, stamps });
    }
    return { entities };
  }

  static fromState(state: DocState): BoardDoc {
    const doc = new BoardDoc();
    doc.merge(state);
    return doc;
  }

  /** Order-independent fingerprint of the full replica state, for convergence checks. */
  digest(): string {
    return fnv1a(JSON.stringify(this.toState()));
  }

  private writeField(kind: EntityKind, id: string, field: string, value: unknown, stamp: string): boolean {
    const key = entityKey(kind, id);
    let entity = this.entities.get(key);
    if (!entity) {
      entity = { kind, id, fields: new Map(), stamps: new Map() };
      this.entities.set(key, entity);
    }
    const current = entity.stamps.get(field);
    if (current !== undefined && compareTimestamps(stamp, current) <= 0) return false;
    entity.fields.set(field, value);
    entity.stamps.set(field, stamp);
    return true;
  }
}

function fnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}
