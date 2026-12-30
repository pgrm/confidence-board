import type { Player } from '../../engine/types';

interface HostHeaderProps {
  roomId: string;
  round: number;
  totalRounds: number;
  phase: string;
  readerPlayer: Player | null;
  onToggleDrawer: () => void;
}

export function HostHeader({
  roomId,
  round,
  totalRounds,
  phase,
  readerPlayer,
  onToggleDrawer,
}: HostHeaderProps) {
  return (
    <div className="card-subtle">
      <div className="row-between" style={{ flexWrap: 'wrap' }}>
        <div>
          <span className="tiny">ROOM</span>{' '}
          <strong style={{ fontFamily: 'ui-monospace, monospace', letterSpacing: '0.1em' }}>
            {roomId}
          </strong>
        </div>
        <div className="row">
          {round > 0 && phase !== 'finished' && (
            <span className="pill">
              Round {round}/{totalRounds}
            </span>
          )}
          <button type="button" className="btn-sm" onClick={onToggleDrawer}>
            Seats & Sync
          </button>
        </div>
      </div>
      {readerPlayer && phase !== 'lobby' && phase !== 'finished' && (
        <div className="row">
          <span className="seat-dot" style={{ background: readerPlayer.color }} />
          <span className="tiny">
            Physical Question Reader: <strong>{readerPlayer.name}</strong> (also plays!)
          </span>
        </div>
      )}
    </div>
  );
}
