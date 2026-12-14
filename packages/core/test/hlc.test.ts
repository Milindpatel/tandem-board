import { describe, expect, it } from 'vitest';
import {
  ClockError,
  compareTimestamps,
  decodeTimestamp,
  encodeTimestamp,
  HybridClock,
  isWithinDrift,
  MAX_COUNTER,
} from '../src/hlc.js';

describe('timestamp encoding', () => {
  it('round-trips and sorts lexicographically in HLC order', () => {
    const a = encodeTimestamp({ wall: 1_000, counter: 5, node: 'a' });
    const b = encodeTimestamp({ wall: 1_000, counter: 6, node: 'a' });
    const c = encodeTimestamp({ wall: 1_001, counter: 0, node: 'a' });
    const d = encodeTimestamp({ wall: 1_001, counter: 0, node: 'b' });
    expect(decodeTimestamp(a)).toEqual({ wall: 1_000, counter: 5, node: 'a' });
    expect([d, c, b, a].sort()).toEqual([a, b, c, d]);
    expect(compareTimestamps(a, b)).toBeLessThan(0);
    expect(compareTimestamps(d, c)).toBeGreaterThan(0);
    expect(compareTimestamps(a, a)).toBe(0);
  });

  it('rejects malformed input', () => {
    expect(() => decodeTimestamp('nope')).toThrow(ClockError);
    expect(() => encodeTimestamp({ wall: -1, counter: 0, node: 'a' })).toThrow(ClockError);
    expect(() => encodeTimestamp({ wall: 1, counter: MAX_COUNTER + 1, node: 'a' })).toThrow(ClockError);
    expect(() => encodeTimestamp({ wall: 1, counter: 0, node: 'has:colon' })).toThrow(ClockError);
  });
});

describe('HybridClock', () => {
  it('is strictly monotonic even when the physical clock stalls or goes backwards', () => {
    let physical = 5_000;
    const clock = new HybridClock('n1', () => physical);
    const seen: string[] = [];
    for (let i = 0; i < 50; i++) {
      if (i === 20) physical = 4_000; // NTP step backwards
      if (i === 30) physical = 6_000;
      seen.push(clock.now());
    }
    for (let i = 1; i < seen.length; i++) {
      expect(compareTimestamps(seen[i] as string, seen[i - 1] as string)).toBeGreaterThan(0);
    }
  });

  it('orders local events after any received remote event', () => {
    const local = new HybridClock('local', () => 1_000);
    const remoteTs = encodeTimestamp({ wall: 1_500, counter: 7, node: 'remote' });
    local.receive(remoteTs);
    const next = local.now();
    expect(compareTimestamps(next, remoteTs)).toBeGreaterThan(0);
    expect(decodeTimestamp(next)).toMatchObject({ wall: 1_500, counter: 9 });
  });

  it('rejects remote timestamps beyond the drift bound', () => {
    const clock = new HybridClock('n', () => 0, 1_000);
    expect(() => clock.receive(encodeTimestamp({ wall: 5_000, counter: 0, node: 'x' }))).toThrow(ClockError);
  });

  it('rolls into the next millisecond instead of overflowing the counter', () => {
    const clock = new HybridClock('n', () => 10);
    clock.restore(encodeTimestamp({ wall: 10, counter: MAX_COUNTER, node: 'n' }));
    expect(decodeTimestamp(clock.now())).toMatchObject({ wall: 11, counter: 0 });
  });

  it('restore never moves the clock backwards', () => {
    const clock = new HybridClock('n', () => 100);
    const issued = clock.now();
    clock.restore(encodeTimestamp({ wall: 50, counter: 0, node: 'n' }));
    expect(compareTimestamps(clock.now(), issued)).toBeGreaterThan(0);
  });

  it('isWithinDrift checks future skew only', () => {
    const ts = encodeTimestamp({ wall: 10_000, counter: 0, node: 'n' });
    expect(isWithinDrift(ts, 9_500, 1_000)).toBe(true);
    expect(isWithinDrift(ts, 8_000, 1_000)).toBe(false);
    expect(isWithinDrift(ts, 50_000, 1_000)).toBe(true);
  });
});
