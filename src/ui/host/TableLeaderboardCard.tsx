import { computeTableLeaderboard } from '../../engine/reducer';
import type { CompletedGameRecord, Player } from '../../engine/types';

interface TableLeaderboardCardProps {
  players: Player[];
  completedGames: CompletedGameRecord[];
}

export function TableLeaderboardCard({ players, completedGames }: TableLeaderboardCardProps) {
  if (completedGames.length === 0) return null;
  const leaderboard = computeTableLeaderboard(players, completedGames);

  return (
    <div className="card">
      <div className="row-between">
        <h2>Table Leaderboard</h2>
        <span className="pill">
          {completedGames.length} game{completedGames.length === 1 ? '' : 's'}
        </span>
      </div>
      <div className="stack">
        {leaderboard.map((entry) => (
          <div key={entry.playerId} className="player-row" style={{ flexWrap: 'wrap' }}>
            <div className="row">
              <strong className="tiny" style={{ minWidth: 22 }}>
                #{entry.rank}
              </strong>
              <span className="seat-dot" style={{ background: entry.color }} />
              <div>
                <strong>{entry.name}</strong>
                {!entry.active && <span className="tiny"> (left)</span>}
                <div className="tiny">
                  {entry.gamesPlayed} played · {entry.totalPoints} total pts
                </div>
              </div>
            </div>
            <strong>
              {entry.gamesWon} win{entry.gamesWon === 1 ? '' : 's'}
            </strong>
          </div>
        ))}
      </div>

      <details>
        <summary>Past games at this table ({completedGames.length})</summary>
        <div className="stack" style={{ marginTop: 8 }}>
          {completedGames
            .slice()
            .reverse()
            .map((g) => {
              const winners = g.standings
                .filter((s) => s.won)
                .map((s) => s.name)
                .join(', ');
              return (
                <div key={g.gameNumber} className="card-subtle">
                  <div className="row-between">
                    <strong>Game {g.gameNumber}</strong>
                    <span className="pill pill-success">Winner: {winners || '—'}</span>
                  </div>
                  <div className="tiny">
                    {g.standings.map((s) => `${s.name} ${s.score}`).join(' · ')}
                  </div>
                </div>
              );
            })}
        </div>
      </details>
    </div>
  );
}
