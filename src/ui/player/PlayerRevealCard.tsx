import { hasOwn, type HostSnapshot } from '../../engine/types';
import type { OwnedSeatView } from '../../session/playerController';

interface PlayerRevealCardProps {
  snapshot: HostSnapshot;
  ownedSeats: OwnedSeatView[];
}

export function PlayerRevealCard({ snapshot, ownedSeats }: PlayerRevealCardProps) {
  if (!snapshot.reveal) return null;
  return (
    <div className="card">
      <div className="row-between" style={{ flexWrap: 'wrap' }}>
        <h2>Round {snapshot.round} Reveal</h2>
        <span className="pill pill-success">Answer: {snapshot.reveal.correctAnswer}</span>
      </div>
      <div className="stack">
        {ownedSeats.map((s) => {
          const o = hasOwn(snapshot.reveal!.outcomes, s.id)
            ? snapshot.reveal!.outcomes[s.id]
            : undefined;
          if (!o) return null;
          return (
            <div
              key={s.id}
              className={`player-row ${o.correct ? 'outcome-win' : 'outcome-loss'}`}
            >
              <div>
                <strong>{s.name}</strong>
                <div className="tiny">
                  {o.choice} · Token {o.token} {o.overridden ? '· 🤝 Override' : ''}
                </div>
              </div>
              <span className={`pill ${o.correct ? 'pill-success' : 'pill-danger'}`}>
                {o.correct ? `KEEP +${o.token}` : `DISCARD ${o.token}`}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
