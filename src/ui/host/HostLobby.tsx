import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { normalizeColor } from '../../engine/helpers';
import type { RoomState } from '../../engine/types';
import { PlayerProfileEditor } from '../shared/PlayerProfileEditor';
import { AddLocalSeatForm } from './AddLocalSeatForm';
import { TableLeaderboardCard } from './TableLeaderboardCard';

interface HostLobbyProps {
  state: RoomState;
  joinQr: {
    value: string;
    hasWebRtcOffer: boolean;
    ready: boolean;
    error: string | null;
    offerGeneration?: number;
    upgradingNames?: string | null;
  };
  onRefreshJoinQr: () => void;
  onEnlargeJoinQr: () => void;
  onScanReturnQr: () => void;
  onShowSyncQr: () => void;
  onAddLocalPlayer: (name: string, color: string) => boolean;
  onEditPlayer: (playerId: string, patch: { name: string; color: string }) => string | null;
  onReconnectDevice: (targetLabel: string) => void;
  onRemovePlayer: (playerId: string) => void;
  onApplyTokens: (csv: string) => boolean;
  onStartGame: () => void;
  onOpenDiagnostics?: () => void;
}

export function HostLobby({
  state,
  joinQr,
  onRefreshJoinQr,
  onEnlargeJoinQr,
  onScanReturnQr,
  onShowSyncQr,
  onAddLocalPlayer,
  onEditPlayer,
  onReconnectDevice,
  onRemovePlayer,
  onApplyTokens,
  onStartGame,
  onOpenDiagnostics,
}: HostLobbyProps) {
  const [customTokensText, setCustomTokensText] = useState(state.config.tokenValues.join(','));
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [editingPlayerId, setEditingPlayerId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const displayOnly = Boolean(state.displayOnly);
  const deviceCount = displayOnly
    ? Object.values(state.devices).filter((d) => !d.isHost).length
    : Object.keys(state.devices).length;

  useEffect(() => {
    setCustomTokensText(state.config.tokenValues.join(','));
  }, [state.config.tokenValues]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!canvasRef.current || !joinQr.value) return;
    let cancelled = false;
    const dpr = typeof window !== 'undefined' ? Math.max(2, Math.ceil(window.devicePixelRatio || 1)) : 2;
    QRCode.toCanvas(canvasRef.current, joinQr.value, {
      errorCorrectionLevel: joinQr.value.length > 320 ? 'L' : 'M',
      margin: 2,
      scale: dpr * 2,
      color: { dark: '#000000', light: '#ffffff' },
    }).catch(() => {
      if (cancelled) return;
    });
    return () => {
      cancelled = true;
    };
  }, [joinQr.value]);

  const handleCopyLink = async () => {
    if (!joinQr.value) return;
    try {
      await navigator.clipboard.writeText(joinQr.value);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopyState('idle'), 1800);
  };

  return (
    <>
      <div className="card" style={{ textAlign: 'center' }}>
        <span className="tiny">
          {displayOnly ? 'TABLE DISPLAY — TABLE CODE' : 'TABLE CODE'}
        </span>
        <div className="room-code">{state.roomId}</div>

        <ol className="step-strip">
          <li>
            <strong>1.</strong> Friend scans this QR with phone camera
          </li>
          <li>
            <strong>2.</strong> Tap <em>Scan Player&apos;s Return QR</em> below
          </li>
          <li>
            <strong>3.</strong> Start Game {state.gameNumber || 1}
          </li>
        </ol>

        {joinQr.value && joinQr.ready ? (
          <button
            type="button"
            className="qr-frame"
            aria-label="Enlarge Table Join QR code"
            onClick={onEnlargeJoinQr}
          >
            <canvas ref={canvasRef} aria-hidden="true" />
          </button>
        ) : (
          <div className="card-subtle" style={{ minHeight: 160, justifyContent: 'center' }}>
            <span className="muted">
              {joinQr.ready ? 'Preparing Join QR...' : 'Preparing Live Wi-Fi Join QR...'}
            </span>
          </div>
        )}

        <div role="status" className="stack" style={{ gap: 6, alignItems: 'center' }}>
          <div className="row" style={{ justifyContent: 'center', flexWrap: 'wrap' }}>
            <span className={`pill ${joinQr.hasWebRtcOffer ? 'pill-success' : 'pill-warn'}`}>
              {joinQr.hasWebRtcOffer
                ? `Join QR #${joinQr.offerGeneration ?? 1} · 1 Phone at a Time`
                : joinQr.upgradingNames
                  ? `Connecting ${joinQr.upgradingNames}...`
                  : joinQr.ready
                    ? 'Offline QR Mode'
                    : 'Preparing Wi-Fi...'}
            </span>
            {joinQr.error && onOpenDiagnostics && (
              <button type="button" className="btn-sm" onClick={onOpenDiagnostics}>
                Why no Wi-Fi?
              </button>
            )}
          </div>
          <p className="tiny" style={{ margin: 0 }}>
            {joinQr.upgradingNames
              ? `Upgrading ${joinQr.upgradingNames} in the background — next Join QR appears automatically.`
              : joinQr.hasWebRtcOffer
                ? `1 phone per QR — wait for Join QR #${(joinQr.offerGeneration ?? 1) + 1} before the next friend scans.`
                : joinQr.ready
                  ? 'Offline QR backup — friends can scan and join right away.'
                  : 'Preparing Live Wi-Fi Join QR...'}
          </p>
        </div>

        <button type="button" className="btn-primary btn-block" onClick={onScanReturnQr}>
          📷 Scan Player&apos;s Return QR
        </button>

        <div className="row" style={{ justifyContent: 'center', flexWrap: 'wrap' }}>
          <button type="button" className="btn-sm" onClick={onEnlargeJoinQr} disabled={!joinQr.value}>
            Enlarge QR
          </button>
          <button type="button" className="btn-sm" onClick={onRefreshJoinQr}>
            Refresh QR
          </button>
          <button type="button" className="btn-sm" onClick={handleCopyLink} disabled={!joinQr.value}>
            {copyState === 'copied'
              ? 'Copied Link ✓'
              : copyState === 'failed'
                ? 'Copy Failed'
                : 'Copy Link'}
          </button>
          <button type="button" className="btn-sm" onClick={onShowSyncQr}>
            Sync QR
          </button>
        </div>
      </div>

      <div className="card">
        <div className="row-between">
          <h2>Players at Table ({state.players.length})</h2>
          <span className="pill">
            {deviceCount} {displayOnly ? 'remote ' : ''}phone{deviceCount === 1 ? '' : 's'}
          </span>
        </div>
        <div className="stack">
          {state.players.length === 0 && (
            <div className="card-subtle" style={{ textAlign: 'center' }}>
              <p className="muted">
                No players joined yet. Have friends scan the <strong>Join QR</strong> above and
                show their Return QR back to you.
              </p>
            </div>
          )}
          {state.players.map((p) => {
            const dev = state.devices[p.deviceId];
            const isHostSeat = p.deviceId === state.hostDeviceId;
            const isWifiOffline = !isHostSeat && dev?.transport === 'webrtc' && !dev.connected;
            const canRemove =
              displayOnly || !isHostSeat || (isHostSeat && state.players.length > 1);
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
                      {isWifiOffline && <span className="pill pill-danger">Wi-Fi Offline</span>}
                    </div>
                    <div className="tiny">
                      {isHostSeat
                        ? displayOnly
                          ? 'Table Display'
                          : 'Host phone'
                        : `${dev?.label ?? 'Player'} · ${
                            dev?.transport === 'webrtc'
                              ? dev.connected
                                ? 'Live Wi-Fi'
                                : 'Live Wi-Fi (offline)'
                              : 'Offline QR'
                          }`}
                    </div>
                  </div>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  {isWifiOffline && (
                    <button
                      type="button"
                      className="btn-sm btn-primary"
                      onClick={() => onReconnectDevice(p.name)}
                    >
                      Reconnect
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-sm"
                    onClick={() => setEditingPlayerId(p.id)}
                    aria-label={`Edit ${p.name} name and color`}
                  >
                    ✏️ Name / Color
                  </button>
                  {canRemove && (
                    <button
                      type="button"
                      className="btn-sm btn-danger"
                      onClick={() => onRemovePlayer(p.id)}
                      aria-label={`Remove ${p.name}`}
                    >
                      ✕
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {!displayOnly && (
          <AddLocalSeatForm
            placeholder="Add local player on Host phone..."
            takenColors={state.players.map((p) => p.color)}
            takenOwners={Object.fromEntries(
              state.players.map((p) => [normalizeColor(p.color), p.name]),
            )}
            onAdd={onAddLocalPlayer}
          />
        )}

        <details>
          <summary>Token values &amp; round settings</summary>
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
          Start Game {state.gameNumber || 1} ({state.players.length} Player
          {state.players.length === 1 ? '' : 's'})
        </button>
      </div>

      {state.completedGames.length > 0 && (
        <TableLeaderboardCard
          players={state.players}
          completedGames={state.completedGames}
        />
      )}
    </>
  );
}
