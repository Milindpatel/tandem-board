export interface BoardSummary {
  id: string;
  name: string;
  head: number;
  createdAt: string;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  const body = (await res.json().catch(() => ({}))) as { message?: string; issues?: { message: string }[] };
  if (!res.ok) {
    throw new Error(body.issues?.[0]?.message ?? body.message ?? `request failed (${res.status})`);
  }
  return body as T;
}

export const api = {
  listBoards: () => request<{ boards: BoardSummary[] }>('/api/boards').then((r) => r.boards),
  createBoard: (name: string) =>
    request<BoardSummary>('/api/boards', { method: 'POST', body: JSON.stringify({ name }) }),
  getBoard: (id: string) => request<BoardSummary>(`/api/boards/${encodeURIComponent(id)}`),
};

export function websocketUrl(boardId: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws/boards/${encodeURIComponent(boardId)}`;
}
