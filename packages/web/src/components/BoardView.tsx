import { CARD_COLORS, type Card, type CardColor, type Peer, type SyncClient } from '@tandem/core';
import { useEffect, useState, type DragEvent, type FormEvent } from 'react';
import { api } from '../api';
import type { Identity } from '../identity';
import { useBoardSync } from '../useBoardSync';

interface Props {
  boardId: string;
  identity: Identity;
}

const STATUS_LABEL = { offline: 'Offline', connecting: 'Connecting', syncing: 'Syncing', online: 'Live' } as const;

export function BoardView({ boardId, identity }: Props) {
  const [offline, setOffline] = useState(false);
  const [name, setName] = useState<string>('');
  const [editing, setEditing] = useState<string | null>(null);
  const { client, closeReason } = useBoardSync(boardId, identity, offline);

  useEffect(() => {
    api
      .getBoard(boardId)
      .then((b) => setName(b.name))
      .catch(() => setName('Untitled board'));
  }, [boardId]);

  useEffect(() => {
    client.setFocus(editing);
  }, [client, editing, client.status]);

  const columns = client.columns();
  const others = client.peers.filter((p) => p.clientId !== client.clientId);
  const focusByCard = new Map<string, Peer[]>();
  for (const p of others) if (p.focus) focusByCard.set(p.focus, [...(focusByCard.get(p.focus) ?? []), p]);
  const editingCard = editing ? client.doc.card(editing) : undefined;

  return (
    <main className="board">
      <div className="board-header">
        <div>
          <a className="back" href="#/">
            ← All boards
          </a>
          <h1>{name}</h1>
        </div>
        <div className="board-meta">
          <PresenceStack peers={others} />
          <span className={`status status-${client.status}`} role="status">
            <span className="status-dot" />
            {STATUS_LABEL[client.status]}
            {client.pendingCount > 0 && <span className="mono"> · {client.pendingCount} queued</span>}
          </span>
          <span className="mono muted seq" title="Highest contiguous server sequence applied">
            seq {client.syncedSeq}
          </span>
          <label className="toggle">
            <input type="checkbox" checked={offline} onChange={(e) => setOffline(e.target.checked)} />
            Simulate offline
          </label>
        </div>
      </div>
      {closeReason && (
        <p className="error" role="alert">
          {closeReason}
        </p>
      )}

      <div className="columns">
        {columns.map((col, index) => (
          <ColumnView
            key={col.id}
            client={client}
            columnId={col.id}
            title={col.title}
            index={index}
            focusByCard={focusByCard}
            onOpen={setEditing}
          />
        ))}
        <AddColumn client={client} />
      </div>

      {editingCard && <CardEditor client={client} card={editingCard} onClose={() => setEditing(null)} />}
    </main>
  );
}

function PresenceStack({ peers }: { peers: Peer[] }) {
  if (peers.length === 0) return <span className="muted presence-empty">Only you here</span>;
  return (
    <div className="presence" aria-label={`${peers.length} other people on this board`}>
      {peers.slice(0, 6).map((p) => (
        <span key={p.clientId} className="avatar" style={{ background: p.user.color }} title={p.user.name}>
          {initials(p.user.name)}
        </span>
      ))}
      {peers.length > 6 && <span className="avatar more">+{peers.length - 6}</span>}
    </div>
  );
}

function ColumnView(props: {
  client: SyncClient;
  columnId: string;
  title: string;
  index: number;
  focusByCard: Map<string, Peer[]>;
  onOpen: (id: string) => void;
}) {
  const { client, columnId, title, focusByCard, onOpen } = props;
  const cards = client.cards(columnId);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const [draft, setDraft] = useState('');
  const [renaming, setRenaming] = useState(false);

  const onDragOver = (e: DragEvent<HTMLElement>) => {
    if (!e.dataTransfer.types.includes('application/x-tandem-card')) return;
    e.preventDefault();
    const list = e.currentTarget.querySelectorAll<HTMLElement>('[data-card]');
    let idx = list.length;
    for (let i = 0; i < list.length; i++) {
      const rect = (list[i] as HTMLElement).getBoundingClientRect();
      if (e.clientY < rect.top + rect.height / 2) {
        idx = i;
        break;
      }
    }
    setDropIndex(idx);
  };

  const onDrop = (e: DragEvent<HTMLElement>) => {
    const cardId = e.dataTransfer.getData('application/x-tandem-card');
    if (cardId) {
      // Indices are computed against the list without the dragged card.
      const current = cards.findIndex((c) => c.id === cardId);
      let target = dropIndex ?? cards.length;
      if (current !== -1 && current < target) target -= 1;
      client.moveCard(cardId, columnId, target);
    }
    setDropIndex(null);
  };

  const addCard = (e: FormEvent) => {
    e.preventDefault();
    if (!draft.trim()) return;
    client.addCard(columnId, draft.trim());
    setDraft('');
  };

  return (
    <section
      className={`column${dropIndex !== null ? ' drop-active' : ''}`}
      onDragOver={onDragOver}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropIndex(null);
      }}
      onDrop={onDrop}
      aria-label={`Column ${title}`}
    >
      <header className="column-header">
        {renaming ? (
          <input
            className="rename"
            autoFocus
            defaultValue={title}
            maxLength={120}
            onBlur={(e) => {
              const v = e.target.value.trim();
              if (v && v !== title) client.renameColumn(columnId, v);
              setRenaming(false);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              if (e.key === 'Escape') setRenaming(false);
            }}
          />
        ) : (
          <h2 onDoubleClick={() => setRenaming(true)} title="Double-click to rename">
            {title}
          </h2>
        )}
        <span className="count mono">{cards.length}</span>
        <button
          className="icon"
          aria-label={`Delete column ${title}`}
          onClick={() => {
            if (window.confirm(`Delete column “${title}” and hide its cards?`)) client.deleteColumn(columnId);
          }}
        >
          ×
        </button>
      </header>
      <ol className="cards">
        {cards.map((card, i) => (
          <li key={card.id} className="card-slot">
            {dropIndex === i && <div className="drop-marker" />}
            <CardTile card={card} watchers={focusByCard.get(card.id) ?? []} onOpen={onOpen} />
          </li>
        ))}
        {dropIndex === cards.length && <div className="drop-marker" />}
      </ol>
      <form className="add-card" onSubmit={addCard}>
        <input
          placeholder="+ Add a card"
          aria-label={`Add a card to ${title}`}
          value={draft}
          maxLength={280}
          onChange={(e) => setDraft(e.target.value)}
        />
      </form>
    </section>
  );
}

function CardTile({ card, watchers, onOpen }: { card: Card; watchers: Peer[]; onOpen: (id: string) => void }) {
  const ring = watchers[0]?.user.color;
  return (
    <button
      data-card
      className={`card color-${card.color}`}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData('application/x-tandem-card', card.id);
        e.dataTransfer.effectAllowed = 'move';
      }}
      onClick={() => onOpen(card.id)}
      style={ring ? { boxShadow: `0 0 0 2px ${ring}` } : undefined}
    >
      <span className="card-title">{card.title}</span>
      {card.description && <span className="card-desc">{card.description}</span>}
      {watchers.length > 0 && (
        <span className="card-watchers">
          {watchers.map((w) => (
            <span
              key={w.clientId}
              className="avatar xs"
              style={{ background: w.user.color }}
              title={`${w.user.name} is here`}
            >
              {initials(w.user.name)}
            </span>
          ))}
        </span>
      )}
    </button>
  );
}

function CardEditor({ client, card, onClose }: { client: SyncClient; card: Card; onClose: () => void }) {
  const [title, setTitle] = useState(card.title);
  const [description, setDescription] = useState(card.description);

  // Remote edits to the open card flow in unless the user has local changes pending.
  useEffect(() => setTitle(card.title), [card.title]);
  useEffect(() => setDescription(card.description), [card.description]);

  const save = () => {
    const patch: { title?: string; description?: string } = {};
    if (title.trim() && title.trim() !== card.title) patch.title = title.trim();
    if (description !== card.description) patch.description = description;
    if (Object.keys(patch).length > 0) client.updateCard(card.id, patch);
  };

  return (
    <div className="scrim" onClick={onClose}>
      <div className="editor" role="dialog" aria-label="Edit card" onClick={(e) => e.stopPropagation()}>
        <input
          className="editor-title"
          value={title}
          maxLength={280}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={save}
          aria-label="Card title"
        />
        <textarea
          value={description}
          maxLength={5000}
          rows={6}
          placeholder="Add details…"
          onChange={(e) => setDescription(e.target.value)}
          onBlur={save}
          aria-label="Card description"
        />
        <div className="swatches" role="radiogroup" aria-label="Card color">
          {CARD_COLORS.map((c: CardColor) => (
            <button
              key={c}
              role="radio"
              aria-checked={card.color === c}
              aria-label={c}
              className={`swatch color-${c}${card.color === c ? ' selected' : ''}`}
              onClick={() => client.updateCard(card.id, { color: c })}
            />
          ))}
        </div>
        <div className="editor-actions">
          <button
            className="danger"
            onClick={() => {
              client.deleteCard(card.id);
              onClose();
            }}
          >
            Delete card
          </button>
          <button
            onClick={() => {
              save();
              onClose();
            }}
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}

function AddColumn({ client }: { client: SyncClient }) {
  const [title, setTitle] = useState('');
  return (
    <form
      className="add-column"
      onSubmit={(e) => {
        e.preventDefault();
        if (!title.trim()) return;
        client.addColumn(title.trim());
        setTitle('');
      }}
    >
      <input
        placeholder="+ New column"
        aria-label="New column title"
        value={title}
        maxLength={120}
        onChange={(e) => setTitle(e.target.value)}
      />
    </form>
  );
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('');
}
