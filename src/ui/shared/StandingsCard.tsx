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

/**
 * Renders final standings with standard competition ranking (1, 1, 3)
 * and highlights every tied #1 winner.
 */
export function StandingsCard({
  standings,
  actionLabel,
  onAction,
  children,
}: StandingsCardProps) {
  const ordered = [...standings].sort(
    (a, b) => b.score - a.score || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );

  const ranked = ordered.map((p, idx) => {
    const prev = idx > 0 ? ordered[idx - 1] : undefined;
    const rank = prev && prev.score === p.score ? -1 : idx + 1;
    return { player: p, rank };
  });
  for (let i = 1; i < ranked.length; i++) {
    if (ranked[i]!.rank === -1) {
      ranked[i]!.rank = ranked[i - 1]!.rank;
    }
  }

  return (
    <div className="card">
      <h2>🏆 Final Standings</h2>
      <div className="stack">
        {ranked.map(({ player: p, rank }) => (
          <div
            key={p.id}
            className={`player-row ${rank === 1 ? 'outcome-win' : ''}`}
            style={{ flexWrap: 'wrap' }}
          >
            <div className="row">
              <strong>#{rank}</strong>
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
