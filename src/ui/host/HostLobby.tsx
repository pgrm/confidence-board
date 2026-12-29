import { useEffect, useState } from 'react';
import type { RoomState } from '../../engine/types';
import { AddLocalSeatForm } from './AddLocalSeatForm';

interface HostLobbyProps {
  state: RoomState;
  onPairWebRtc: () => void;
  onScanQrJoin: () => void;
  onShowRoomQr: () => void;
  onAddLocalPlayer: (name: string, color: string) => boolean;
  onRemoveLocalPlayer: (playerId: string) => void;
  onApplyTokens: (csv: string) => boolean;
  onStartGame: () => void;
}

export function HostLobby({
  state,
  onPairWebRtc,
  onScanQrJoin,
  onShowRoomQr,
  onAddLocalPlayer,
  onRemoveLocalPlayer,
  onApplyTokens,
  onStartGame,
}: HostLobbyProps) {
  const [customTokensText, setCustomTokensText] = useState(state.config.tokenValues.join(','));

  useEffect(() => {
    setCustomTokensText(state.config.tokenValues.join(','));
  }, [state.config.tokenValues]);

  return (
    <>
      <div className="card" style={{ textAlign: 'center' }}>
        <span className="tiny">SHARE THIS ROOM CODE</span>
        <div className="room-code">{state.roomId}</div>
        <p className="muted">
          Each phone chooses 1 or more seats before Round 1 starts. Player phones lock seats on
          start; Host can add or take over anytime.
        </p>
        <div className="grid-2">
          <button type="button" className="btn-primary" onClick={onPairWebRtc}>
            Pair Wi-Fi (QR)
          </button>
          <button type="button" onClick={onScanQrJoin}>
            Scan QR-RPC Join
          </button>
        </div>
        <button type="button" className="btn-sm" onClick={onShowRoomQr}>
          Show Room Info QR
        </button>
      </div>

      <div className="card">
        <div className="row-between">
          <h2>Players ({state.players.length})</h2>
          <span className="pill">{Object.keys(state.devices).length} phone(s)</span>
        </div>
        <div className="stack">
          {state.players.map((p) => {
            const dev = state.devices[p.deviceId];
            return (
              <div key={p.id} className="player-row">
                <div className="row">
                  <span className="seat-dot" style={{ background: p.color }} />
                  <div>
                    <strong>{p.name}</strong>
                    <div className="tiny">
                      {p.deviceId === state.hostDeviceId
                        ? 'Host phone'
                        : `${dev?.label ?? 'Player'} · ${dev?.transport === 'webrtc' ? 'Wi-Fi' : 'QR'}`}
                    </div>
                  </div>
                </div>
                {p.deviceId === state.hostDeviceId && state.players.length > 1 && (
                  <button
                    type="button"
                    className="btn-sm btn-danger"
                    onClick={() => onRemoveLocalPlayer(p.id)}
                    aria-label={`Remove ${p.name}`}
                  >
                    ✕
                  </button>
                )}
              </div>
            );
          })}
        </div>

        <AddLocalSeatForm
          placeholder="Add local player on Host phone..."
          defaultColorIndex={state.players.length}
          onAdd={onAddLocalPlayer}
        />

        <details>
          <summary>Token values & round settings</summary>
          <div className="stack" style={{ marginTop: 8 }}>
            <label className="field">
              Token values (comma-separated)
              <input
                type="text"
                value={customTokensText}
                onChange={(e) => setCustomTokensText(e.target.value)}
              />
            </label>
            <div className="row-between">
              <span className="tiny">
                Rounds: {state.config.totalRounds} · Tokens: {state.config.tokenValues.length}
              </span>
              <button
                type="button"
                className="btn-sm"
                onClick={() => onApplyTokens(customTokensText)}
              >
                Apply
              </button>
            </div>
          </div>
        </details>

        <button
          type="button"
          className="btn-primary btn-block"
          disabled={state.players.length === 0}
          onClick={onStartGame}
        >
          Start Game ({state.players.length} Player{state.players.length === 1 ? '' : 's'})
        </button>
      </div>
    </>
  );
}
