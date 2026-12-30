import { ROUND_MODE_LABELS, type RoundMode } from '../../engine/types';
import type { PlayerSeatDraft } from '../../protocol/storage';
import { ColorSwatchPicker } from '../shared/ColorSwatchPicker';

interface PlayerLobbyProps {
  roomId: string;
  seats: PlayerSeatDraft[];
  bannerSlot?: React.ReactNode;
  pendingOfferRoomId?: string | null;
  onAcceptPendingOffer?: () => void;
  onBack: () => void;
  onChangeRoomId: (roomId: string) => void;
  onScanRoomQr: () => void;
  onAddSeat: () => void;
  onUpdateSeat: (idx: number, patch: Partial<PlayerSeatDraft>) => void;
  onRemoveSeat: (idx: number) => void;
  onJoinQr: () => void;
  onJoinWebRtc: () => void;
}

export function PlayerLobby({
  roomId,
  seats,
  bannerSlot,
  pendingOfferRoomId = null,
  onAcceptPendingOffer,
  onBack,
  onChangeRoomId,
  onScanRoomQr,
  onAddSeat,
  onUpdateSeat,
  onRemoveSeat,
  onJoinQr,
  onJoinWebRtc,
}: PlayerLobbyProps) {
  const hasPendingOffer = pendingOfferRoomId !== null;
  return (
    <div className="card">
      <div className="row-between">
        <h2>Join a Table</h2>
        <button type="button" className="btn-sm" onClick={onBack}>
          Back
        </button>
      </div>

      <label className="field">
        Room Code (6 letters/numbers from Host)
        <div className="row">
          <input
            type="text"
            placeholder="e.g. K7M2P9"
            maxLength={6}
            value={roomId}
            onChange={(e) => onChangeRoomId(e.target.value)}
            style={{
              fontFamily: 'ui-monospace, monospace',
              letterSpacing: '0.14em',
              fontWeight: 700,
            }}
          />
          <button type="button" onClick={onScanRoomQr} style={{ whiteSpace: 'nowrap' }}>
            Scan QR
          </button>
        </div>
      </label>

      <hr className="divider" />

      <div className="row-between">
        <h3>Seats on This Phone ({seats.length})</h3>
        {seats.length < 6 && (
          <button type="button" className="btn-sm" onClick={onAddSeat}>
            + Share Phone
          </button>
        )}
      </div>
      <p className="tiny">
        Pass-and-play is supported on player phones too! All seats on this phone submit together in{' '}
        <strong>one single QR code</strong>. Seat setup locks once Round 1 starts.
      </p>

      <div className="stack">
        {seats.map((seat, idx) => (
          <div key={seat.id} className="card-subtle">
            <div className="row">
              <input
                type="text"
                maxLength={32}
                placeholder={`Player ${idx + 1} name`}
                value={seat.name}
                onChange={(e) => onUpdateSeat(idx, { name: e.target.value })}
              />
              {seats.length > 1 && (
                <button
                  type="button"
                  className="btn-sm btn-danger"
                  onClick={() => onRemoveSeat(idx)}
                  aria-label={`Remove seat ${idx + 1}`}
                >
                  ✕
                </button>
              )}
            </div>
            <ColorSwatchPicker
              selected={seat.color}
              onChange={(color) => onUpdateSeat(idx, { color })}
              ariaPrefix={`Seat ${idx + 1} color`}
            />
          </div>
        ))}
      </div>

      {hasPendingOffer && (
        <div className="alert alert-success" role="status">
          Wi-Fi Offer loaded for Room <strong>{pendingOfferRoomId || roomId || 'table'}</strong> —
          enter your name(s) above and tap <strong>Generate Answer QR (Step 2/2)</strong>.
        </div>
      )}

      {bannerSlot}

      <div className="stack">
        {hasPendingOffer && onAcceptPendingOffer ? (
          <>
            <button type="button" className="btn-primary btn-block" onClick={onAcceptPendingOffer}>
              Generate Answer QR (Step 2/2)
            </button>
            <button type="button" className="btn-block" onClick={onJoinQr}>
              Join via QR-RPC Instead
            </button>
          </>
        ) : (
          <>
            <button type="button" className="btn-primary btn-block" onClick={onJoinQr}>
              Join via QR-RPC (Works Anywhere Offline)
            </button>
            <button type="button" className="btn-block" onClick={onJoinWebRtc}>
              Join via Local Wi-Fi WebRTC (Scan Offer QR)
            </button>
          </>
        )}
      </div>
    </div>
  );
}

export function formatModeOptions(): Array<{ value: RoundMode; label: string }> {
  return (['true_false', 'more_or_less', 'multiple_choice', 'number_line'] as RoundMode[]).map(
    (m) => ({ value: m, label: ROUND_MODE_LABELS[m] }),
  );
}
