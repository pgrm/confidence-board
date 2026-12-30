import type { Player } from '../../engine/types';

interface HostLockChecklistProps {
  title: string;
  subtitle: string;
  players: Player[];
  lockedCount: number;
  allPlayersLocked: boolean;
  isLocked: (playerId: string) => boolean;
}

export function HostLockChecklist({
  title,
  subtitle,
  players,
  lockedCount,
  allPlayersLocked,
  isLocked,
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
          return (
            <div key={p.id} className="player-row">
              <span className="row">
                <span className="seat-dot" style={{ background: p.color }} />
                <strong>{p.name}</strong>
              </span>
              <span className={locked ? 'pill pill-success' : 'pill'}>
                {locked ? 'Locked ✓' : 'Waiting...'}
              </span>
            </div>
          );
        })}
      </div>
    </>
  );
}
