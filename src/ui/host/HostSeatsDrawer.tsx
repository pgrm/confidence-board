import type { RemoteTransportKind, RoomState } from '../../engine/types';
import { AddLocalSeatForm } from './AddLocalSeatForm';

interface HostSeatsDrawerProps {
  state: RoomState;
  onClose: () => void;
  onSetDeviceTransport: (deviceId: string, transport: RemoteTransportKind) => void;
  onTakeOverPlayer: (playerId: string) => void;
  onRemoveLocalPlayer: (playerId: string) => void;
  onAddLocalPlayer: (name: string, color: string) => boolean;
  onPairWebRtc: () => void;
  onShowSyncQr: () => void;
  onResetGame: () => void;
}

export function HostSeatsDrawer({
  state,
  onClose,
  onSetDeviceTransport,
  onTakeOverPlayer,
  onRemoveLocalPlayer,
  onAddLocalPlayer,
  onPairWebRtc,
  onShowSyncQr,
  onResetGame,
}: HostSeatsDrawerProps) {
  const displayOnly = Boolean(state.displayOnly);
  return (
    <div className="card">
      <div className="row-between">
        <h3>Seats, Failover & Sync</h3>
        <button type="button" className="btn-sm" onClick={onClose}>
          Close
        </button>
      </div>

      <div className="stack">
        {state.players.length === 0 && (
          <p className="muted">No players joined yet.</p>
        )}
        {state.players.map((p) => {
          const dev = state.devices[p.deviceId];
          const isHostSeat = p.deviceId === state.hostDeviceId;
          return (
            <div key={p.id} className="player-row" style={{ flexWrap: 'wrap' }}>
              <div className="row">
                <span className="seat-dot" style={{ background: p.color }} />
                <div>
                  <strong>{p.name}</strong>{' '}
                  <span className="tiny">({p.score} pts)</span>
                  <div className="tiny">
                    {isHostSeat
                      ? displayOnly
                        ? 'Table Display'
                        : 'Host phone'
                      : dev?.transport === 'webrtc'
                        ? dev.connected
                          ? 'Live Wi-Fi (connected)'
                          : 'Live Wi-Fi (offline)'
                        : 'Offline QR'}
                  </div>
                </div>
              </div>
              <div className="row">
                {!isHostSeat && dev && (
                  <>
                    <button
                      type="button"
                      className="btn-sm"
                      onClick={() =>
                        onSetDeviceTransport(
                          dev.id,
                          dev.transport === 'webrtc' ? 'qr' : 'webrtc',
                        )
                      }
                    >
                      Use {dev.transport === 'webrtc' ? 'QR' : 'Wi-Fi'}
                    </button>
                    {!displayOnly && (
                      <button
                        type="button"
                        className="btn-sm btn-warn"
                        onClick={() => onTakeOverPlayer(p.id)}
                      >
                        Take Over
                      </button>
                    )}
                  </>
                )}
                {!displayOnly && isHostSeat && state.phase === 'lobby' && state.players.length > 1 && (
                  <button
                    type="button"
                    className="btn-sm btn-danger"
                    onClick={() => onRemoveLocalPlayer(p.id)}
                  >
                    Remove
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {!displayOnly && (
        <AddLocalSeatForm
          label="Add Local Pass-and-Play Seat on Host (allowed anytime)"
          defaultColorIndex={state.players.length}
          onAdd={onAddLocalPlayer}
        />
      )}

      <hr className="divider" />
      <div className="grid-2">
        <button type="button" onClick={onPairWebRtc}>
          Re-pair Wi-Fi (QR)
        </button>
        <button type="button" onClick={onShowSyncQr}>
          Show Sync QR
        </button>
      </div>
      <button type="button" className="btn-danger btn-block" onClick={onResetGame}>
        End / Exit Table
      </button>
    </div>
  );
}
