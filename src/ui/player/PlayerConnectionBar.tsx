import type { OwnedSeatView } from '../../session/playerController';
import type { WakeLockState } from '../shared/useWakeLock';

interface PlayerConnectionBarProps {
  roomId: string;
  gameNumber?: number;
  isRtcOpen: boolean;
  hasSnapshot: boolean;
  ownedSeats: OwnedSeatView[];
  wakeLock?: WakeLockState;
  onEditProfile?: () => void;
  onConnectWifi?: () => void;
  onScanSync: () => void;
  onLeave: () => void;
}

export function PlayerConnectionBar({
  roomId,
  gameNumber = 1,
  isRtcOpen,
  hasSnapshot,
  ownedSeats,
  wakeLock,
  onEditProfile,
  onConnectWifi,
  onScanSync,
  onLeave,
}: PlayerConnectionBarProps) {
  return (
    <div className="card-subtle">
      <div className="row-between" style={{ flexWrap: 'wrap' }}>
        <div className="row-wrap">
          <span className={`pill ${isRtcOpen ? 'pill-success' : 'pill-warn'}`}>
            {isRtcOpen ? 'Live Wi-Fi Connected' : 'Offline QR Mode'}
          </span>
          <span className="tiny" style={{ fontFamily: 'ui-monospace, monospace' }}>
            {roomId}
          </span>
          {gameNumber > 1 && <span className="pill">Game {gameNumber}</span>}
        </div>
        <div className="row" style={{ flexWrap: 'wrap' }}>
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
          {!isRtcOpen && onConnectWifi && (
            <button type="button" className="btn-sm btn-primary" onClick={onConnectWifi}>
              📶 Connect Wi-Fi
            </button>
          )}
          <button type="button" className="btn-sm" onClick={onScanSync}>
            Scan Sync QR
          </button>
          <button type="button" className="btn-sm" onClick={onLeave}>
            Leave
          </button>
        </div>
      </div>
      {ownedSeats.length > 0 && (
        <div className="row-wrap" style={{ gap: 6, alignItems: 'center' }}>
          {ownedSeats.map((s) => (
            <span key={s.id} className="pill">
              <span className="seat-dot" style={{ background: s.color }} />
              {s.name}
              {hasSnapshot ? ` (${s.score})` : ''}
              {s.pendingToken !== undefined ? ` · pending ${s.pendingToken}` : ''}
            </span>
          ))}
          {onEditProfile && (
            <button
              type="button"
              className="btn-sm"
              onClick={onEditProfile}
              aria-label="Edit name and color"
            >
              ✏️ Name &amp; Color
            </button>
          )}
        </div>
      )}
    </div>
  );
}
