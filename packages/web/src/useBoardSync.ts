import { SyncClient, type ServerMessage } from '@tandem/core';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { websocketUrl } from './api';
import { loadBoardState, saveBoardState, type Identity } from './identity';

const MAX_BACKOFF_MS = 15_000;

/**
 * Owns one SyncClient per board and wires it to a reconnecting WebSocket.
 * `simulateOffline` drops the socket while edits keep working locally, which
 * makes the outbox/replay behaviour easy to demo.
 */
export function useBoardSync(boardId: string, identity: Identity, simulateOffline: boolean) {
  const client = useMemo(
    () =>
      new SyncClient({
        actor: identity.actor,
        user: identity.user,
        restore: loadBoardState(boardId, identity.actor),
      }),
    [boardId, identity.actor, identity.user],
  );

  useSyncExternalStore(
    (cb) => client.subscribe(cb),
    () => client.snapshotVersion,
  );

  // Persist the replica (state + outbox) so unsynced edits survive a reload.
  useEffect(() => {
    let timer: number | undefined;
    const unsubscribe = client.subscribe(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => saveBoardState(boardId, client.actor, client.persist()), 250);
    });
    const flush = () => saveBoardState(boardId, client.actor, client.persist());
    window.addEventListener('beforeunload', flush);
    return () => {
      unsubscribe();
      window.clearTimeout(timer);
      window.removeEventListener('beforeunload', flush);
      flush();
    };
  }, [client, boardId]);

  const [closeReason, setCloseReason] = useState<string | null>(null);
  const attempt = useRef(0);

  useEffect(() => {
    if (simulateOffline) {
      client.disconnect();
      return;
    }
    let socket: WebSocket | null = null;
    let retry: number | undefined;
    let disposed = false;

    const open = () => {
      client.markConnecting();
      socket = new WebSocket(websocketUrl(boardId));
      socket.onopen = () => {
        attempt.current = 0;
        setCloseReason(null);
        client.connect({ send: (m) => socket?.readyState === WebSocket.OPEN && socket.send(JSON.stringify(m)) });
      };
      socket.onmessage = (event: MessageEvent<string>) => {
        try {
          client.receive(JSON.parse(event.data) as ServerMessage);
        } catch (err) {
          console.error('bad server message', err);
        }
      };
      socket.onclose = (event) => {
        client.disconnect();
        if (disposed) return;
        if (event.code === 4404) {
          setCloseReason('This board does not exist on the server.');
          return;
        }
        const delay = Math.min(MAX_BACKOFF_MS, 500 * 2 ** attempt.current) * (0.5 + Math.random() / 2);
        attempt.current += 1;
        retry = window.setTimeout(open, delay);
      };
    };
    open();

    const ping = window.setInterval(() => {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: 'ping' }));
    }, 25_000);

    return () => {
      disposed = true;
      window.clearTimeout(retry);
      window.clearInterval(ping);
      socket?.close(1000, 'leaving board');
      client.disconnect();
    };
  }, [client, boardId, simulateOffline]);

  return { client, closeReason };
}
