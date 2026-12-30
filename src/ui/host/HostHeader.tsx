import type { Player } from '../../engine/types';
import type { WakeLockState } from '../shared/useWakeLock';

interface HostHeaderProps {
  roomId: string;
  gameNumber?: number;
  hasCompletedGames?: boolean;
  round: number;
  totalRounds: number;
  phase: string;
  readerPlayer: Player | null;
  displayOnly?: boolean;
  disconnectedCount?: number;
  wakeLock?: WakeLockState;
  onToggleDrawer: () => void;
}

export function HostHeader({
  roomId,
  gameNumber = 1,
  hasCompletedGames = false,
  round,
  totalRounds,
  phase,
  readerPlayer,
  displayOnly = false,
  disconnectedCount = 0,
  wakeLock,
  onToggleDrawer,
}: HostHeaderProps) {
  return (
    <div className="card-subtle">
      <div className="row-between" style={{ flexWrap: 'wrap' }}>
        <div className="row" style={{ flexWrap: 'wrap' }}>
          <div>
            <span className="tiny">TABLE</span>{' '}
            <strong style={{ fontFamily: 'ui-monospace, monospace', letterSpacing: '0.1em' }}>
              {roomId}
            </strong>
          </div>
          {displayOnly && <span className="pill">Table Display</span>}
          {(hasCompletedGames || gameNumber > 1) && (
            <span className="pill pill-success">Game {gameNumber}</span>
          )}
        </div>
        <div className="row" style={{ flexWrap: 'wrap' }}>
          {round > 0 && phase !== 'finished' && (
            <span className="pill">
              Round {round}/{totalRounds}
            </span>
          )}
          {wakeLock?.supported && (
            <button
              type="button"
              className={`btn-sm ${
                wakeLock.active ? 'btn-success' : wakeLock.enabled ? 'btn-warn' : ''
              }`}
              aria-pressed={wakeLock.enabled}
              onClick={wakeLock.toggle}
            >
              {wakeLock.active
                ? 'Keep Awake: On'
                : wakeLock.enabled
                  ? 'Keep Awake: Unavailable'
                  : 'Keep Awake: Off'}
            </button>
          )}
          <button
            type="button"
            className={`btn-sm ${disconnectedCount > 0 ? 'btn-danger' : ''}`}
            onClick={onToggleDrawer}
          >
            Seats &amp; Sync{disconnectedCount > 0 ? ` · ${disconnectedCount} offline` : ''}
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
