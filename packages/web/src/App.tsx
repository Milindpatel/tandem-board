import { useEffect, useMemo, useState } from 'react';
import { BoardList } from './components/BoardList';
import { BoardView } from './components/BoardView';
import { loadIdentity } from './identity';

function parseRoute(hash: string): { boardId: string | null } {
  const match = /^#\/b\/([A-Za-z0-9_-]+)/.exec(hash);
  return { boardId: match ? (match[1] as string) : null };
}

export function App() {
  const identity = useMemo(() => loadIdentity(), []);
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));

  useEffect(() => {
    const onHash = () => setRoute(parseRoute(window.location.hash));
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  return (
    <div className="shell">
      <header className="topbar">
        <a className="wordmark" href="#/">
          <span className="wordmark-mark" aria-hidden="true">
            ⇄
          </span>
          tandem<span className="wordmark-dim">board</span>
        </a>
        <span className="me" title="You">
          <span className="dot" style={{ background: identity.user.color }} />
          {identity.user.name}
        </span>
      </header>
      {route.boardId ? <BoardView key={route.boardId} boardId={route.boardId} identity={identity} /> : <BoardList />}
    </div>
  );
}
