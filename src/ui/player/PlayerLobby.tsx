import { ROUND_MODE_LABELS, type RoundMode } from '../../engine/types';
import type { PlayerSeatDraft } from '../../protocol/storage';
import { ColorSwatchPicker } from '../shared/ColorSwatchPicker';

interface PlayerLobbyProps {
  roomId: string;
  seats: PlayerSeatDraft[];
  bannerSlot?: React.ReactNode;
  pendingOfferRoomId?: string | null;
  joining?: boolean;
  onJoinTable: () => void;
  onBack: () => void;
  onChangeRoomId: (roomId: string) => void;
  onScanJoinQr: () => void;
  onAddSeat: () => void;
  onUpdateSeat: (idx: number, patch: Partial<PlayerSeatDraft>) => void;
  onRemoveSeat: (idx: number) => void;
  onJoinOfflineOnly?: () => void;
}

export function PlayerLobby({
  roomId,
  seats,
  bannerSlot,
  pendingOfferRoomId = null,
  joining = false,
  onJoinTable,
  onBack,
  onChangeRoomId,
  onScanJoinQr,
  onAddSeat,
  onUpdateSeat,
  onRemoveSeat,
  onJoinOfflineOnly,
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

      <ol className="step-strip">
        <li>
          <strong>1.</strong> Scan Host Join QR or type Table Code
        </li>
        <li>
          <strong>2.</strong> Confirm your name &amp; tap <em>Join Table</em>
        </li>
        <li>
          <strong>3.</strong> Show Return QR back to Host once
        </li>
      </ol>

      {!hasPendingOffer && (
        <>
          <label className="field">
            Table Code (from Host screen)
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
              <button type="button" onClick={onScanJoinQr} style={{ whiteSpace: 'nowrap' }}>
                📷 Scan QR
              </button>
            </div>
          </label>
          <hr className="divider" />
        </>
      )}

      <div className="row-between">
        <h3>
          {seats.length === 1 ? 'Your Name & Color' : `Seats on This Phone (${seats.length})`}
        </h3>
        {seats.length < 6 && (
          <button type="button" className="btn-sm" onClick={onAddSeat}>
            + Share Phone
          </button>
        )}
      </div>
      <p className="tiny">
        Pick your name and a unique color (saved on this phone for next time). Sharing one phone?
        Add friends before Game 1 starts.
      </p>

      <div className="stack">
        {seats.map((seat, idx) => {
          const otherSeatColors = seats.filter((_, i) => i !== idx).map((s) => s.color);
          return (
            <div key={seat.id} className="card-subtle">
              <label className="field">
                {seats.length === 1 ? 'Your name' : `Player ${idx + 1} name`}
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
              </label>
              <span className="tiny" style={{ fontWeight: 600 }}>
                {seats.length === 1 ? 'Your color' : `Player ${idx + 1} color`}
              </span>
              <ColorSwatchPicker
                selected={seat.color}
                onChange={(color) => onUpdateSeat(idx, { color })}
                ariaPrefix={`Seat ${idx + 1} color`}
                disabledColors={otherSeatColors}
              />
            </div>
          );
        })}
      </div>

      {hasPendingOffer && (
        <>
          <div className="alert alert-success" role="status">
            Table <strong>{pendingOfferRoomId || roomId}</strong> ready — confirm your name &amp;
            color above and tap <strong>Join Table</strong>. Live Wi-Fi connects automatically when
            supported, otherwise it keeps playing with Offline QR.
          </div>
          <label className="field">
            Table Code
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
              <button type="button" onClick={onScanJoinQr} style={{ whiteSpace: 'nowrap' }}>
                📷 Scan QR
              </button>
            </div>
          </label>
        </>
      )}

      {bannerSlot}

      <div className="stack">
        <button
          type="button"
          className="btn-primary btn-block"
          disabled={joining}
          onClick={onJoinTable}
        >
          {joining
            ? 'Preparing Return QR...'
            : hasPendingOffer
              ? 'Join Table (Show Return QR)'
              : roomId.trim()
                ? 'Join Table (Offline QR)'
                : 'Scan Host Join QR'}
        </button>
        {hasPendingOffer && onJoinOfflineOnly && (
          <button type="button" className="btn-sm btn-block" onClick={onJoinOfflineOnly}>
            Skip Wi-Fi — Join via Offline QR Only
          </button>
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
