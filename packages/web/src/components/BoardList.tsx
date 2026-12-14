import { useEffect, useState, type FormEvent } from 'react';
import { api, type BoardSummary } from '../api';

export function BoardList() {
  const [boards, setBoards] = useState<BoardSummary[] | null>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api
      .listBoards()
      .then(setBoards)
      .catch((err: Error) => setError(err.message));
  }, []);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const board = await api.createBoard(name);
      window.location.hash = `#/b/${board.id}`;
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="home">
      <section className="hero">
        <h1>Plan together, even offline.</h1>
        <p>
          Every edit is a CRDT op stamped with a hybrid logical clock. Open a board in two windows, pull the plug on
          one, keep editing both, and watch them converge.
        </p>
        <form className="create" onSubmit={create}>
          <input
            aria-label="Board name"
            placeholder="Name a new board…"
            value={name}
            maxLength={120}
            onChange={(e) => setName(e.target.value)}
          />
          <button type="submit" disabled={busy || name.trim().length === 0}>
            Create board
          </button>
        </form>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </section>
      <section className="boards">
        <h2>Recent boards</h2>
        {boards === null && !error && <p className="muted">Loading…</p>}
        {boards?.length === 0 && <p className="muted">No boards yet. Create the first one above.</p>}
        <ul>
          {boards?.map((b) => (
            <li key={b.id}>
              <a href={`#/b/${b.id}`}>
                <span className="board-name">{b.name}</span>
                <span className="mono muted">{b.head} ops</span>
              </a>
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}
