import { SyncClient, type ServerMessage } from '@tandem/core';
import type { Bus } from '../src/bus.js';
import { testConfig, type Config } from '../src/config.js';
import { Hub } from '../src/hub.js';
import { Metrics } from '../src/metrics.js';
import type { OpStore } from '../src/store.js';

export const user = (name: string) => ({ name, color: '#336699' });

export function makeHub(store: OpStore, bus: Bus, overrides: Partial<Config> = {}, now?: () => number): Hub {
  const metrics = new Metrics();
  return new Hub({ store, bus, metrics, config: testConfig(overrides), ...(now ? { now } : {}) });
}

/** A raw protocol-level connection to a hub (no SyncClient), recording every server message. */
export async function rawConnect(hub: Hub, boardId: string) {
  const received: ServerMessage[] = [];
  let closed: { code: number; reason: string } | null = null;
  const handle = await hub.connect(boardId, {
    send: (d) => received.push(JSON.parse(d) as ServerMessage),
    close: (code, reason) => {
      closed = { code, reason };
    },
  });
  return {
    received,
    get closed() {
      return closed;
    },
    send: (msg: unknown) => handle.onMessage(typeof msg === 'string' ? msg : JSON.stringify(msg)),
    close: () => handle.onClose(),
    of: <T extends ServerMessage['t']>(t: T) =>
      received.filter((m): m is Extract<ServerMessage, { t: T }> => m.t === t),
  };
}

/** A SyncClient wired straight into a hub, with a switch to simulate network loss. */
export async function clientOn(hub: Hub, boardId: string, actor: string) {
  const client = new SyncClient({ actor, user: user(actor) });
  let handle: Awaited<ReturnType<Hub['connect']>> | null = null;
  const connect = async () => {
    handle = await hub.connect(boardId, {
      send: (d) => client.receive(JSON.parse(d) as ServerMessage),
      close: () => undefined,
    });
    const h = handle;
    client.connect({ send: (m) => h.onMessage(JSON.stringify(m)) });
  };
  const disconnect = () => {
    handle?.onClose();
    handle = null;
    client.disconnect();
  };
  await connect();
  return { client, connect, disconnect };
}

/** Let queued promise chains, microtasks and bus deliveries run. */
export async function settle(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
}
