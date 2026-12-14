/**
 * Hybrid Logical Clock (Kulkarni et al., 2014).
 *
 * Timestamps combine physical wall-clock milliseconds with a logical counter
 * and the issuing node id. They are encoded as fixed-width strings so that
 * plain lexicographic comparison gives the HLC total order:
 *
 *   "001765700000000:00003:alice"
 *    └ wall ms (15) ┘ └ctr┘ └node┘
 *
 * Properties relied on by the CRDT:
 *  - strictly monotonic per node (never issues the same timestamp twice)
 *  - causally consistent: after `receive(t)`, the next `now()` is > t
 *  - total order across nodes (node id breaks ties deterministically)
 */

export const NODE_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const WALL_WIDTH = 15;
const COUNTER_WIDTH = 5;
export const MAX_COUNTER = 99_999;
const TIMESTAMP_PATTERN = /^(\d{15}):(\d{5}):([A-Za-z0-9_-]{1,32})$/;

export interface Timestamp {
  wall: number;
  counter: number;
  node: string;
}

export class ClockError extends Error {
  override readonly name = 'ClockError';
}

export function encodeTimestamp(ts: Timestamp): string {
  if (!Number.isSafeInteger(ts.wall) || ts.wall < 0 || String(ts.wall).length > WALL_WIDTH) {
    throw new ClockError(`invalid wall time: ${ts.wall}`);
  }
  if (!Number.isInteger(ts.counter) || ts.counter < 0 || ts.counter > MAX_COUNTER) {
    throw new ClockError(`invalid counter: ${ts.counter}`);
  }
  if (!NODE_ID_PATTERN.test(ts.node)) throw new ClockError(`invalid node id: ${ts.node}`);
  return `${String(ts.wall).padStart(WALL_WIDTH, '0')}:${String(ts.counter).padStart(COUNTER_WIDTH, '0')}:${ts.node}`;
}

export function decodeTimestamp(encoded: string): Timestamp {
  const match = TIMESTAMP_PATTERN.exec(encoded);
  if (!match) throw new ClockError(`malformed timestamp: ${encoded}`);
  return { wall: Number(match[1]), counter: Number(match[2]), node: match[3] as string };
}

export function isTimestamp(value: string): boolean {
  return TIMESTAMP_PATTERN.test(value);
}

/** Total order over encoded timestamps. Returns <0, 0 or >0. */
export function compareTimestamps(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export class HybridClock {
  private wall = 0;
  private counter = 0;

  constructor(
    readonly node: string,
    private readonly physicalNow: () => number = Date.now,
    /** Remote timestamps further than this ahead of our physical clock are rejected. */
    private readonly maxDriftMs = 60_000,
  ) {
    if (!NODE_ID_PATTERN.test(node)) throw new ClockError(`invalid node id: ${node}`);
  }

  /** Issue a timestamp for a local event. */
  now(): string {
    const physical = this.physicalNow();
    if (physical > this.wall) {
      this.wall = physical;
      this.counter = 0;
    } else {
      this.bumpCounter();
    }
    return encodeTimestamp({ wall: this.wall, counter: this.counter, node: this.node });
  }

  /** Merge a timestamp observed from another node so later local events order after it. */
  receive(remoteEncoded: string): void {
    const remote = decodeTimestamp(remoteEncoded);
    const physical = this.physicalNow();
    if (remote.wall - physical > this.maxDriftMs) {
      throw new ClockError(`remote clock ahead by ${remote.wall - physical}ms (max ${this.maxDriftMs}ms)`);
    }
    const wall = Math.max(this.wall, remote.wall, physical);
    if (wall === this.wall && wall === remote.wall) {
      this.counter = Math.max(this.counter, remote.counter);
      this.wall = wall;
      this.bumpCounter();
    } else if (wall === this.wall) {
      this.bumpCounter();
    } else if (wall === remote.wall) {
      this.wall = wall;
      this.counter = remote.counter;
      this.bumpCounter();
    } else {
      this.wall = wall;
      this.counter = 0;
    }
  }

  /** Restore persisted clock state (e.g. after a page reload) so timestamps never go backwards. */
  restore(lastIssued: string): void {
    const ts = decodeTimestamp(lastIssued);
    if (ts.wall > this.wall || (ts.wall === this.wall && ts.counter > this.counter)) {
      this.wall = ts.wall;
      this.counter = ts.counter;
    }
  }

  /** The latest timestamp issued or observed, without advancing the clock. */
  peek(): string {
    return encodeTimestamp({ wall: this.wall, counter: this.counter, node: this.node });
  }

  private bumpCounter(): void {
    if (this.counter >= MAX_COUNTER) {
      // Counter exhausted within one millisecond: borrow from the future
      // rather than reuse a timestamp. Bounded by drift checks on receivers.
      this.wall += 1;
      this.counter = 0;
      return;
    }
    this.counter += 1;
  }
}

/** True if `encoded` is not further ahead of `now` than `maxDriftMs`. */
export function isWithinDrift(encoded: string, now: number, maxDriftMs: number): boolean {
  return decodeTimestamp(encoded).wall - now <= maxDriftMs;
}
