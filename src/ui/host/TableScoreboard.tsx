import { formatChoiceLabel } from '../../engine/helpers';
import { hasOwn, type RoomState } from '../../engine/types';

interface TableScoreboardProps {
  state: RoomState;
  readerPlayerId: string | null;
}

/**
 * Live side-by-side scoreboard for Table Display Only mode on tablets/iPads.
 * Uses standard competition ranking (1, 1, 3); shows locked choices during `bet` while keeping token values hidden.
 */
export function TableScoreboard({ state, readerPlayerId }: TableScoreboardProps) {
  const ordered = [...state.players].sort(
    (a, b) => b.score - a.score || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
  const ranked = ordered.map((player, idx) => {
    const prev = idx > 0 ? ordered[idx - 1] : undefined;
    const rank = prev && prev.score === player.score ? -1 : idx + 1;
    return { player, rank };
  });
  for (let i = 1; i < ranked.length; i++) {
    if (ranked[i]!.rank === -1) {
      ranked[i]!.rank = ranked[i - 1]!.rank;
    }
  }

  const totalTokens = state.config.tokenValues.length;
  const showLockStatus = state.phase === 'estimate' || state.phase === 'bet';

  return (
    <aside className="card table-scoreboard" aria-label="Live Scoreboard">
      <div className="row-between">
        <h2>Live Scoreboard</h2>
        <span className="pill">{state.players.length} players</span>
      </div>
      {ranked.length === 0 ? (
        <p className="muted">Waiting for players to scan and join.</p>
      ) : (
        <div className="stack">
          {ranked.map(({ player, rank }) => {
            const dev = state.devices[player.deviceId];
            const isLocked =
              state.phase === 'estimate'
                ? hasOwn(state.activeRound.estimates, player.id)
                : state.phase === 'bet'
                  ? hasOwn(state.activeRound.bets, player.id)
                  : false;
            const betChoice =
              state.phase === 'bet' && isLocked && state.activeRound.bets[player.id]
                ? formatChoiceLabel(
                    state.activeRound.mode,
                    state.activeRound.bets[player.id]!.choice,
                    state.activeRound.numberLine,
                  )
                : null;
            const tokensLeft = Math.max(0, totalTokens - player.usedTokens.length);
            const isReader = readerPlayerId === player.id && state.phase !== 'finished';
            return (
              <div key={player.id} className="player-row" style={{ flexWrap: 'wrap' }}>
                <div className="row">
                  <strong className="tiny" style={{ minWidth: 22 }}>
                    #{rank}
                  </strong>
                  <span className="seat-dot" style={{ background: player.color }} />
                  <div>
                    <div className="row" style={{ gap: 6 }}>
                      <strong>{player.name}</strong>
                      {isReader && <span className="pill pill-warn">Reader</span>}
                    </div>
                    <div className="tiny">
                      {tokensLeft}/{totalTokens} tokens left ·{' '}
                      {dev?.transport === 'webrtc'
                        ? dev.connected
                          ? 'Wi-Fi'
                          : 'Wi-Fi offline'
                        : 'QR'}
                    </div>
                  </div>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  {showLockStatus && (
                    <span className={`pill ${isLocked ? 'pill-success' : ''}`}>
                      {isLocked ? (betChoice ? `${betChoice} · 🔒` : 'Locked ✓') : 'Waiting...'}
                    </span>
                  )}
                  <strong style={{ fontSize: '1.15rem', minWidth: 48, textAlign: 'right' }}>
                    {player.score} pts
                  </strong>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </aside>
  );
}
