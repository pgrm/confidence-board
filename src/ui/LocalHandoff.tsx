import { useState } from 'react';

export interface HandoffSeat {
  id: string;
  name: string;
  color: string;
  done: boolean;
}

interface LocalHandoffProps {
  seats: HandoffSeat[];
  actionLabel: string;
  renderSeat: (seat: HandoffSeat, onDone: () => void) => React.ReactNode;
  onAllDone?: () => void;
  allDoneLabel?: string;
}

/**
 * Shared-device privacy curtain used by both multi-seat Player phones and
 * multi-seat Host local players. Players tap their seat behind a curtain so
 * secret picks stay hidden when passing one phone around.
 */
export function LocalHandoff({
  seats,
  actionLabel,
  renderSeat,
  onAllDone,
  allDoneLabel = 'All Done',
}: LocalHandoffProps) {
  const [activeSeatId, setActiveSeatId] = useState<string | null>(null);
  const [revealed, setRevealed] = useState(false);

  const activeSeat = seats.find((s) => s.id === activeSeatId) ?? null;
  const allDone = seats.length > 0 && seats.every((s) => s.done);

  if (activeSeat) {
    if (!revealed) {
      return (
        <div className="privacy-curtain">
          <span className="seat-dot" style={{ background: activeSeat.color, width: 20, height: 20 }} />
          <h2>Pass phone to {activeSeat.name}</h2>
          <p className="muted">Make sure no one else is peeking, then tap below.</p>
          <button type="button" className="btn-primary btn-block" onClick={() => setRevealed(true)}>
            I am {activeSeat.name} — Reveal My Tray
          </button>
          <button
            type="button"
            className="btn-sm"
            onClick={() => {
              setActiveSeatId(null);
              setRevealed(false);
            }}
          >
            Back
          </button>
        </div>
      );
    }

    return (
      <div className="stack">
        <div className="row-between">
          <div className="row">
            <span className="seat-dot" style={{ background: activeSeat.color }} />
            <strong>{activeSeat.name}</strong>
          </div>
          <button
            type="button"
            className="btn-sm"
            onClick={() => {
              setActiveSeatId(null);
              setRevealed(false);
            }}
          >
            Hide Tray
          </button>
        </div>
        {renderSeat(activeSeat, () => {
          setActiveSeatId(null);
          setRevealed(false);
        })}
      </div>
    );
  }

  return (
    <div className="stack">
      <div className="muted">{actionLabel}</div>
      <div className="stack">
        {seats.map((seat) => (
          <button
            key={seat.id}
            type="button"
            className="row-between"
            style={{ width: '100%' }}
            onClick={() => {
              setActiveSeatId(seat.id);
              setRevealed(false);
            }}
          >
            <span className="row">
              <span className="seat-dot" style={{ background: seat.color }} />
              <span>{seat.name}</span>
            </span>
            <span className={seat.done ? 'pill pill-success' : 'pill'}>
              {seat.done ? 'Locked ✓ (edit)' : 'Tap to pick'}
            </span>
          </button>
        ))}
      </div>
      {allDone && onAllDone && (
        <button type="button" className="btn-primary btn-block" onClick={onAllDone}>
          {allDoneLabel}
        </button>
      )}
    </div>
  );
}
