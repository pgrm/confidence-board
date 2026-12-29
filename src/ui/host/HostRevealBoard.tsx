import {
  FRIENDSHIP_OVERRIDE_MESSAGE,
  type Player,
  type RoundOutcome,
} from '../../engine/types';

interface HostRevealBoardProps {
  round: number;
  totalRounds: number;
  correctAnswer: string;
  players: Player[];
  outcomes: Record<string, RoundOutcome>;
  onToggleOverride: (playerId: string) => void;
  onShowSyncQr: () => void;
  onCommit: () => void;
}

export function HostRevealBoard({
  round,
  totalRounds,
  correctAnswer,
  players,
  outcomes,
  onToggleOverride,
  onShowSyncQr,
  onCommit,
}: HostRevealBoardProps) {
  return (
    <div className="card">
      <div className="row-between">
        <h2>Round {round} Reveal</h2>
        <span className="pill pill-success">Answer: {correctAnswer}</span>
      </div>

      <div className="stack">
        {players.map((p) => {
          const o = Object.prototype.hasOwnProperty.call(outcomes, p.id)
            ? outcomes[p.id]
            : undefined;
          if (!o) {
            return (
              <div key={p.id} className="player-row">
                <span className="row">
                  <span className="seat-dot" style={{ background: p.color }} />
                  <strong>{p.name}</strong>
                </span>
                <span className="pill">No bet placed</span>
              </div>
            );
          }
          return (
            <div key={p.id} className="stack" style={{ gap: 6 }}>
              <div
                className={`player-row ${o.finalCorrect ? 'outcome-win' : 'outcome-loss'}`}
                style={{ flexWrap: 'wrap' }}
              >
                <div className="row">
                  <span className="seat-dot" style={{ background: p.color }} />
                  <div>
                    <strong>{p.name}</strong>
                    <div className="tiny">
                      Picked <strong>{o.choice}</strong> · Token <strong>{o.token}</strong>
                    </div>
                  </div>
                </div>
                <div className="row">
                  <span className={`pill ${o.finalCorrect ? 'pill-success' : 'pill-danger'}`}>
                    {o.finalCorrect ? `KEEP +${o.token}` : `DISCARD ${o.token}`}
                  </span>
                  <button
                    type="button"
                    className={`btn-sm ${o.overridden ? 'btn-warn' : ''}`}
                    onClick={() => onToggleOverride(p.id)}
                    title={FRIENDSHIP_OVERRIDE_MESSAGE}
                  >
                    {o.overridden ? 'Undo Override' : 'Override'}
                  </button>
                </div>
              </div>
              {o.overridden && (
                <div className="friendship-note">
                  🤝 Friendship Override active — {o.overrideNote ?? FRIENDSHIP_OVERRIDE_MESSAGE}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <p className="tiny" style={{ textAlign: 'center', fontStyle: 'italic' }}>
        {FRIENDSHIP_OVERRIDE_MESSAGE}
      </p>

      <div className="grid-2">
        <button type="button" onClick={onShowSyncQr}>
          Show Sync QR
        </button>
        <button type="button" className="btn-primary" onClick={onCommit}>
          {round >= totalRounds ? 'Final Standings' : 'Commit & Next Round'}
        </button>
      </div>
    </div>
  );
}
