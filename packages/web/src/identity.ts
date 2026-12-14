import { randomId, type PersistedClientState, type PresenceUser } from '@tandem/core';

const PALETTE = ['#e4572e', '#17bebb', '#ffc914', '#76b041', '#8f5bd6', '#2e86de', '#ef476f', '#06a77d'];
const ADJECTIVES = ['Swift', 'Quiet', 'Bright', 'Bold', 'Clever', 'Calm', 'Keen', 'Lucky'];
const ANIMALS = ['Otter', 'Heron', 'Lynx', 'Falcon', 'Badger', 'Koala', 'Orca', 'Fox'];

function pick<T>(items: readonly T[]): T {
  return items[Math.floor(Math.random() * items.length)] as T;
}

function read(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage unavailable (private mode, quota): the app keeps working in memory.
  }
}

export interface Identity {
  /**
   * Actor ids are per browser tab session so two tabs of the same browser are
   * distinct CRDT replicas (each has its own clock and outbox).
   */
  actor: string;
  user: PresenceUser;
}

export function loadIdentity(): Identity {
  let actor: string | null;
  try {
    actor = window.sessionStorage.getItem('tandem.actor');
    if (!actor) {
      actor = `u${randomId(10)}`;
      window.sessionStorage.setItem('tandem.actor', actor);
    }
  } catch {
    actor = `u${randomId(10)}`;
  }
  let user: PresenceUser | null = null;
  const stored = read('tandem.user');
  if (stored) {
    try {
      user = JSON.parse(stored) as PresenceUser;
    } catch {
      user = null;
    }
  }
  if (!user) {
    user = { name: `${pick(ADJECTIVES)} ${pick(ANIMALS)}`, color: pick(PALETTE) };
    write('tandem.user', JSON.stringify(user));
  }
  return { actor, user };
}

export function saveUser(user: PresenceUser): void {
  write('tandem.user', JSON.stringify(user));
}

const stateKey = (boardId: string, actor: string) => `tandem.board.${boardId}.${actor}`;

export function loadBoardState(boardId: string, actor: string): PersistedClientState | null {
  const raw = read(stateKey(boardId, actor));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as PersistedClientState;
  } catch {
    return null;
  }
}

export function saveBoardState(boardId: string, actor: string, state: PersistedClientState): void {
  write(stateKey(boardId, actor), JSON.stringify(state));
}
