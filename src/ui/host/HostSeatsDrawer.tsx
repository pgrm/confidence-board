import { useState } from 'react';
import { normalizeColor } from '../../engine/helpers';
import type { RemoteTransportKind, RoomState } from '../../engine/types';
import { PlayerProfileEditor } from '../shared/PlayerProfileEditor';
import { AddLocalSeatForm } from './AddLocalSeatForm';

interface HostSeatsDrawerProps {
  state: RoomState;
  onClose: () => void;
  onSetDeviceTransport: (deviceId: string, transport: RemoteTransportKind) => void;
  onTakeOverPlayer: (playerId: string) => void;
  onRemoveLocalPlayer: (playerId: string) => void;
  onAddLocalPlayer: (name: string, color: string) => boolean;
  onEditPlayer: (playerId: string, patch: { name: string; color: string }) => string | null;
  onPairWebRtc: (targetLabel?: string) => void;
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
  onEditPlayer,
  onPairWebRtc,
  onShowSyncQr,
  onResetGame,
}: HostSeatsDrawerProps) {
  const displayOnly = Boolean(state.displayOnly);
  const [editingPlayerId, setEditingPlayerId] = useState<string | null>(null);
  const takenColors = state.players.map((p) => p.color);
  const takenOwners = Object.fromEntries(
    state.players.map((p) => [normalizeColor(p.color), p.name]),
  );

  return (
    <div className="card">
      <div className="row-between">
        <h3>Seats, Failover &amp; Sync</h3>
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
          const isWifiOffline = !isHostSeat && dev?.transport === 'webrtc' && !dev.connected;
          const otherColors = state.players.filter((x) => x.id !== p.id).map((x) => x.color);
          const otherOwners = Object.fromEntries(
            state.players
              .filter((x) => x.id !== p.id)
              .map((x) => [normalizeColor(x.color), x.name]),
          );
          if (editingPlayerId === p.id) {
            return (
              <PlayerProfileEditor
                key={`${p.id}:${p.name}:${p.color}`}
                title={`Edit ${p.name}`}
                initialName={p.name}
                initialColor={p.color}
                disabledColors={otherColors}
                disabledOwners={otherOwners}
                onSave={(patch) => onEditPlayer(p.id, patch)}
                onCancel={() => setEditingPlayerId(null)}
              />
            );
          }
          return (
            <div key={p.id} className="player-row" style={{ flexWrap: 'wrap' }}>
              <div className="row">
                <span className="seat-dot" style={{ background: p.color }} />
                <div>
                  <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                    <strong>{p.name}</strong>
                    <span className="tiny">({p.score} pts)</span>
                    {isWifiOffline && <span className="pill pill-danger">Wi-Fi Offline</span>}
                  </div>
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
              <div className="row" style={{ flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn-sm"
                  title="Edit name & color"
                  onClick={() => setEditingPlayerId(p.id)}
                >
                  ✏️ Name / Color
                </button>
                {isWifiOffline && (
                  <button
                    type="button"
                    className="btn-sm btn-primary"
                    onClick={() => onPairWebRtc(p.name)}
                  >
                    Reconnect
                  </button>
                )}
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
          takenColors={takenColors}
          takenOwners={takenOwners}
          onAdd={onAddLocalPlayer}
        />
      )}

      <hr className="divider" />
      <div className="grid-2">
        <button type="button" onClick={() => onPairWebRtc()}>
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
