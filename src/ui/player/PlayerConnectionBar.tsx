import type { OwnedSeatView } from '../../session/playerController';

interface PlayerConnectionBarProps {
  roomId: string;
  isRtcOpen: boolean;
  hasSnapshot: boolean;
  ownedSeats: OwnedSeatView[];
  onScanSync: () => void;
  onLeave: () => void;
}

export function PlayerConnectionBar({
  roomId,
  isRtcOpen,
  hasSnapshot,
  ownedSeats,
  onScanSync,
  onLeave,
}: PlayerConnectionBarProps) {
  return (
    <div className="card-subtle">
      <div className="row-between" style={{ flexWrap: 'wrap' }}>
        <div className="row-wrap">
          <span className={`pill ${isRtcOpen ? 'pill-success' : 'pill-warn'}`}>
            {isRtcOpen ? 'Wi-Fi Connected' : 'QR-RPC Mode'}
          </span>
          <span className="tiny" style={{ fontFamily: 'ui-monospace, monospace' }}>
            {roomId}
          </span>
        </div>
        <div className="row">
          <button type="button" className="btn-sm" onClick={onScanSync}>
            Scan Sync QR
          </button>
          <button type="button" className="btn-sm" onClick={onLeave}>
            Leave
          </button>
        </div>
      </div>
      {ownedSeats.length > 0 && (
        <div className="row-wrap" style={{ gap: 6 }}>
          {ownedSeats.map((s) => (
            <span key={s.id} className="pill">
              <span className="seat-dot" style={{ background: s.color }} />
              {s.name}
              {hasSnapshot ? ` (${s.score})` : ''}
              {s.pendingToken !== undefined ? ` · pending ${s.pendingToken}` : ''}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
