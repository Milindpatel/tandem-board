import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { BoardDoc } from '../src/doc.js';
import { keyBetween } from '../src/fractional-index.js';
import { encodeTimestamp } from '../src/hlc.js';
import { opSchema, type Op } from '../src/schema.js';

let n = 0;
const ts = (wall: number, node = 'a', counter = 0) => encodeTimestamp({ wall, counter, node });
const opId = () => `op_${String(++n).padStart(8, '0')}`;
const col = (id: string, set: Record<string, unknown>, t: string): Op =>
  ({ opId: opId(), actor: t.split(':')[2], ts: t, kind: 'column', id, set }) as Op;
const card = (id: string, set: Record<string, unknown>, t: string): Op =>
  ({ opId: opId(), actor: t.split(':')[2], ts: t, kind: 'card', id, set }) as Op;

const P1 = keyBetween(null, null);
const P2 = keyBetween(P1, null);

describe('BoardDoc', () => {
  it('materialises columns and cards in position order', () => {
    const doc = new BoardDoc();
    doc.apply(col('colB_000', { title: 'Doing', position: P2, deleted: false }, ts(1)));
    doc.apply(col('colA_000', { title: 'Todo', position: P1, deleted: false }, ts(2)));
    doc.apply(card('card2_00', { columnId: 'colA_000', title: 'second', position: P2 }, ts(3)));
    doc.apply(card('card1_00', { columnId: 'colA_000', title: 'first', position: P1 }, ts(4)));
    expect(doc.columns().map((c) => c.title)).toEqual(['Todo', 'Doing']);
    expect(doc.cards('colA_000').map((c) => c.title)).toEqual(['first', 'second']);
    expect(doc.cards('colA_000')[0]).toMatchObject({ description: '', color: 'none' });
  });

  it('resolves concurrent writes to the same field by HLC (last writer wins)', () => {
    const doc = new BoardDoc();
    doc.apply(col('col_0000', { title: 'from bob', position: P1 }, ts(10, 'bob')));
    expect(doc.apply(col('col_0000', { title: 'from alice' }, ts(10, 'alice')))).toBe(false);
    expect(doc.columns()[0]?.title).toBe('from bob');
    expect(doc.apply(col('col_0000', { title: 'later' }, ts(11, 'alice')))).toBe(true);
    expect(doc.columns()[0]?.title).toBe('later');
  });

  it('merges concurrent edits to different fields of the same card', () => {
    const doc = new BoardDoc();
    doc.apply(col('col_0000', { title: 'c', position: P1 }, ts(1)));
    doc.apply(card('card_000', { columnId: 'col_0000', title: 't', position: P1 }, ts(2)));
    doc.apply(card('card_000', { title: 'renamed' }, ts(5, 'alice')));
    doc.apply(card('card_000', { color: 'red' }, ts(5, 'bob')));
    expect(doc.card('card_000')).toMatchObject({ title: 'renamed', color: 'red' });
  });

  it('keeps tombstones sticky against concurrent edits, restorable explicitly', () => {
    const doc = new BoardDoc();
    doc.apply(col('col_0000', { title: 'c', position: P1 }, ts(1)));
    doc.apply(card('card_000', { columnId: 'col_0000', title: 't', position: P1 }, ts(2)));
    doc.apply(card('card_000', { deleted: true }, ts(3, 'alice')));
    doc.apply(card('card_000', { title: 'edited after delete' }, ts(4, 'bob')));
    expect(doc.card('card_000')).toBeUndefined();
    doc.apply(card('card_000', { deleted: false }, ts(5, 'bob')));
    expect(doc.card('card_000')?.title).toBe('edited after delete');
  });

  it('hides cards whose column is deleted and partially replicated entities', () => {
    const doc = new BoardDoc();
    doc.apply(col('col_0000', { title: 'c', position: P1 }, ts(1)));
    doc.apply(card('card_000', { columnId: 'col_0000', title: 't', position: P1 }, ts(2)));
    doc.apply(card('orphan00', { title: 'no column or position yet' }, ts(3)));
    expect(doc.allCards().map((c) => c.id)).toEqual(['card_000']);
    doc.apply(col('col_0000', { deleted: true }, ts(4)));
    expect(doc.allCards()).toEqual([]);
  });

  it('round-trips through serialised state', () => {
    const doc = new BoardDoc();
    doc.apply(col('col_0000', { title: 'c', position: P1 }, ts(1)));
    doc.apply(card('card_000', { columnId: 'col_0000', title: 't', position: P1 }, ts(2)));
    const copy = BoardDoc.fromState(JSON.parse(JSON.stringify(doc.toState())));
    expect(copy.digest()).toBe(doc.digest());
    expect(copy.cards('col_0000')).toEqual(doc.cards('col_0000'));
  });

  it('converges regardless of delivery order and duplication (property)', () => {
    const nodes = ['ann', 'ben', 'cat'];
    const columnIds = ['col_aaaa', 'col_bbbb'];
    const cardIds = ['card_aaa', 'card_bbb', 'card_ccc'];
    const opArb = fc
      .record({
        wall: fc.integer({ min: 1, max: 30 }),
        counter: fc.integer({ min: 0, max: 3 }),
        node: fc.constantFrom(...nodes),
        isCard: fc.boolean(),
        cardId: fc.constantFrom(...cardIds),
        columnId: fc.constantFrom(...columnIds),
        title: fc.string({ minLength: 1, maxLength: 6 }).filter((s) => s.trim().length > 0),
        position: fc.constantFrom('V', 'k', 'r', 'G'),
        deleted: fc.boolean(),
        fields: fc.subarray(['title', 'position', 'deleted', 'columnId'], { minLength: 1 }),
      })
      .map((r): Op => {
        const t = ts(r.wall, r.node, r.counter);
        const all = { title: r.title, position: r.position, deleted: r.deleted, columnId: r.columnId };
        const set: Record<string, unknown> = {};
        for (const f of r.fields) if (r.isCard || f !== 'columnId') set[f] = all[f as keyof typeof all];
        if (Object.keys(set).length === 0) set.title = r.title;
        return r.isCard ? card(r.cardId, set, t) : col(r.columnId, set, t);
      });

    fc.assert(
      fc.property(fc.array(opArb, { minLength: 1, maxLength: 40 }), fc.integer(), (ops, seed) => {
        // Distinct (node, wall, counter) can carry different payloads; real HLCs
        // never reuse a timestamp, so keep only the first op per timestamp.
        const unique = [...new Map(ops.map((o) => [o.ts, o])).values()];
        for (const op of unique) expect(opSchema.safeParse(op).success).toBe(true);
        const a = new BoardDoc();
        for (const op of unique) a.apply(op);
        const shuffled = shuffle([...unique, ...unique.slice(0, Math.ceil(unique.length / 2))], seed);
        const b = new BoardDoc();
        for (const op of shuffled) b.apply(op);
        // Also check state-based merge of two partial replicas.
        const half = Math.floor(unique.length / 2);
        const left = new BoardDoc();
        const right = new BoardDoc();
        unique.slice(0, half).forEach((o) => left.apply(o));
        unique.slice(half).forEach((o) => right.apply(o));
        left.merge(right.toState());
        expect(b.digest()).toBe(a.digest());
        expect(left.digest()).toBe(a.digest());
        expect(b.allCards()).toEqual(a.allCards());
      }),
      { numRuns: 300 },
    );
  });
});

function shuffle<T>(items: T[], seed: number): T[] {
  let s = seed >>> 0 || 1;
  for (let i = items.length - 1; i > 0; i--) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const j = s % (i + 1);
    [items[i], items[j]] = [items[j] as T, items[i] as T];
  }
  return items;
}
