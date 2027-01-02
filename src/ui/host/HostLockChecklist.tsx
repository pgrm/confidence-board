import type { Player } from '../../engine/types';

interface HostLockChecklistProps {
  title: string;
  subtitle: string;
  players: Player[];
  lockedCount: number;
  allPlayersLocked: boolean;
  isLocked: (playerId: string) => boolean;
  getLockedChoice?: (playerId: string) => string | null;
  offlinePlayerIds?: ReadonlySet<string>;
  onReconnectPlayer?: (player: Player) => void;
}

export function HostLockChecklist({
  title,
  subtitle,
  players,
  lockedCount,
  allPlayersLocked,
  isLocked,
  getLockedChoice,
  offlinePlayerIds,
  onReconnectPlayer,
}: HostLockChecklistProps) {
  return (
    <>
      <div className="row-between">
        <h2>{title}</h2>
        <span className={allPlayersLocked ? 'pill pill-success' : 'pill'}>
          {lockedCount}/{players.length} locked
        </span>
      </div>
      <p className="muted">{subtitle}</p>
      <div className="stack">
        {players.map((p) => {
          const locked = isLocked(p.id);
          const choiceLabel = locked ? getLockedChoice?.(p.id) ?? null : null;
          const isOffline = Boolean(offlinePlayerIds?.has(p.id));
          return (
            <div key={p.id} className="player-row" style={{ flexWrap: 'wrap' }}>
              <span className="row">
                <span className="seat-dot" style={{ background: p.color }} />
                <strong>{p.name}</strong>
                {isOffline && <span className="pill pill-danger">Wi-Fi Offline</span>}
              </span>
              <span className="row" style={{ gap: 6 }}>
                {isOffline && onReconnectPlayer && (
                  <button
                    type="button"
                    className="btn-sm btn-primary"
                    onClick={() => onReconnectPlayer(p)}
                  >
                    Reconnect
                  </button>
                )}
                <span className={locked ? 'pill pill-success' : 'pill'}>
                  {locked ? (choiceLabel ? `${choiceLabel} · 🔒` : 'Locked ✓') : 'Waiting...'}
                </span>
              </span>
            </div>
          );
        })}
      </div>
    </>
  );
}
