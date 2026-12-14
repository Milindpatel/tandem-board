import { describe, expect, it } from 'vitest';
import { SyncClient, type Transport } from '../src/client.js';
import type { ClientMessage, Op, SeqOp } from '../src/schema.js';

const user = { name: 'Ann', color: '#112233' };

function recorder(): Transport & { sent: ClientMessage[] } {
  const sent: ClientMessage[] = [];
  return { sent, send: (m) => sent.push(m) };
}

const opsSent = (t: { sent: ClientMessage[] }) => t.sent.flatMap((m) => (m.t === 'ops' ? m.ops : [])) as Op[];

describe('SyncClient', () => {
  it('applies edits optimistically and queues them while offline', () => {
    const c = new SyncClient({ actor: 'ann', user });
    const colId = c.addColumn('Todo');
    c.addCard(colId, 'Write tests');
    expect(c.status).toBe('offline');
    expect(c.pendingCount).toBe(2);
    expect(c.cards(colId).map((x) => x.title)).toEqual(['Write tests']);
  });

  it('sends hello with its resume point and replays the outbox on connect', () => {
    const c = new SyncClient({ actor: 'ann', user });
    c.addColumn('Todo');
    const t = recorder();
    c.connect(t);
    expect(t.sent[0]).toEqual({ t: 'hello', actor: 'ann', since: 0, user });
    expect(opsSent(t)).toHaveLength(1);
    expect(c.status).toBe('syncing');
  });

  it('clears the outbox on ack and goes online once caught up', () => {
    const c = new SyncClient({ actor: 'ann', user });
    const t = recorder();
    c.connect(t);
    c.receive({ t: 'welcome', clientId: 'c1', head: 0 });
    expect(c.status).toBe('online');
    c.addColumn('Todo');
    const [op] = opsSent(t);
    expect(c.status).toBe('syncing');
    c.receive({ t: 'ack', opIds: [(op as Op).opId] });
    c.receive({ t: 'ops', ops: [{ ...(op as Op), seq: 1 }] });
    expect(c.pendingCount).toBe(0);
    expect(c.syncedSeq).toBe(1);
    expect(c.status).toBe('online');
  });

  it('does not resend in-flight ops until reconnect, then resends unacked ones', () => {
    const c = new SyncClient({ actor: 'ann', user });
    const t1 = recorder();
    c.connect(t1);
    c.addColumn('A');
    c.addColumn('B');
    expect(opsSent(t1)).toHaveLength(2);
    c.disconnect();
    const t2 = recorder();
    c.connect(t2);
    expect(opsSent(t2)).toHaveLength(2);
  });

  it('tracks the highest contiguous seq and asks for a replay on gaps', () => {
    const other = new SyncClient({ actor: 'bob', user });
    const colId = other.addColumn('X');
    const ops = other.persist().pending;
    other.renameColumn(colId, 'Y');
    other.renameColumn(colId, 'Z');
    const all = other.persist().pending;
    const seqOps: SeqOp[] = all.map((op, i) => ({ ...op, seq: i + 1 }));
    expect(ops).toHaveLength(1);

    const c = new SyncClient({ actor: 'ann', user });
    const t = recorder();
    c.connect(t);
    c.receive({ t: 'welcome', clientId: 'c1', head: 3 });
    c.receive({ t: 'ops', ops: [seqOps[0] as SeqOp, seqOps[2] as SeqOp] });
    expect(c.syncedSeq).toBe(1);
    expect(t.sent.filter((m) => m.t === 'sync')).toEqual([{ t: 'sync', since: 1 }]);
    expect(c.status).toBe('syncing');
    c.receive({ t: 'ops', ops: [seqOps[1] as SeqOp] });
    expect(c.syncedSeq).toBe(3);
    expect(c.status).toBe('online');
    expect(c.columns()[0]?.title).toBe('Z');
  });

  it('merges a snapshot without losing local unsynced edits', () => {
    const remote = new SyncClient({ actor: 'bob', user });
    const remoteCol = remote.addColumn('Remote');
    const c = new SyncClient({ actor: 'ann', user });
    c.addColumn('Local');
    c.connect(recorder());
    c.receive({ t: 'welcome', clientId: 'c1', head: 40 });
    c.receive({ t: 'snapshot', seq: 40, state: remote.doc.toState() });
    expect(
      c
        .columns()
        .map((x) => x.title)
        .sort(),
    ).toEqual(['Local', 'Remote']);
    expect(c.syncedSeq).toBe(40);
    expect(c.pendingCount).toBe(1);
    expect(remoteCol).toBeTruthy();
  });

  it('drops permanently rejected ops from the outbox', () => {
    const c = new SyncClient({ actor: 'ann', user });
    const t = recorder();
    c.connect(t);
    c.addColumn('A');
    const [op] = opsSent(t);
    c.receive({ t: 'error', code: 'clock_drift', message: 'too far ahead', opIds: [(op as Op).opId] });
    expect(c.pendingCount).toBe(0);
    expect(c.errors[0]?.code).toBe('clock_drift');
  });

  it('survives a reload: persisted state, outbox and clock are restored', () => {
    const c = new SyncClient({ actor: 'ann', user });
    const colId = c.addColumn('Todo');
    c.addCard(colId, 'Offline edit');
    const saved = JSON.parse(JSON.stringify(c.persist()));
    const revived = new SyncClient({ actor: 'ann', user, restore: saved });
    expect(revived.pendingCount).toBe(2);
    expect(revived.cards(colId).map((x) => x.title)).toEqual(['Offline edit']);
    const t = recorder();
    revived.connect(t);
    revived.renameColumn(colId, 'Renamed');
    const sent = opsSent(t);
    expect(sent).toHaveLength(3);
    // New timestamps are issued after the restored ones.
    expect((sent[2] as Op).ts > (sent[1] as Op).ts).toBe(true);
  });

  it('moves cards across columns as a single atomic op', () => {
    const c = new SyncClient({ actor: 'ann', user });
    const a = c.addColumn('A');
    const b = c.addColumn('B');
    const x = c.addCard(a, 'x');
    c.addCard(b, 'y');
    c.addCard(b, 'z');
    const t = recorder();
    c.connect(t);
    t.sent.length = 0;
    c.moveCard(x, b, 1);
    const moved = opsSent(t).at(-1) as Op;
    expect(Object.keys(moved.set).sort()).toEqual(['columnId', 'position']);
    expect(c.cards(b).map((card) => card.title)).toEqual(['y', 'x', 'z']);
    expect(c.cards(a)).toEqual([]);
  });

  it('notifies subscribers on change', () => {
    const c = new SyncClient({ actor: 'ann', user });
    let calls = 0;
    const off = c.subscribe(() => calls++);
    c.addColumn('A');
    off();
    c.addColumn('B');
    expect(calls).toBe(1);
  });
});
