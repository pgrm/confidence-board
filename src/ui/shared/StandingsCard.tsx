interface StandingRow {
  id: string;
  name: string;
  color: string;
  score: number;
  keptTokens?: number[];
  discardedTokens?: number[];
}

interface StandingsCardProps {
  standings: StandingRow[];
  actionLabel: string;
  onAction: () => void;
  children?: React.ReactNode;
}

export function StandingsCard({
  standings,
  actionLabel,
  onAction,
  children,
}: StandingsCardProps) {
  return (
    <div className="card">
      <h2>🏆 Final Standings</h2>
      <div className="stack">
        {standings.map((p, idx) => (
          <div
            key={p.id}
            className={`player-row ${idx === 0 ? 'outcome-win' : ''}`}
            style={{ flexWrap: 'wrap' }}
          >
            <div className="row">
              <strong>#{idx + 1}</strong>
              <span className="seat-dot" style={{ background: p.color }} />
              <div>
                <strong>{p.name}</strong>
                {p.keptTokens && p.discardedTokens && (
                  <div className="tiny">
                    Kept: {p.keptTokens.length ? p.keptTokens.join(', ') : 'none'} · Discarded:{' '}
                    {p.discardedTokens.length ? p.discardedTokens.join(', ') : 'none'}
                  </div>
                )}
              </div>
            </div>
            <strong style={{ fontSize: '1.25rem' }}>{p.score} pts</strong>
          </div>
        ))}
      </div>
      {children}
      <button type="button" className="btn-primary btn-block" onClick={onAction}>
        {actionLabel}
      </button>
    </div>
  );
}
