import { useEffect, useMemo, useRef, useState } from 'react';
import {
  addHostLocalPlayer,
  buildHostSnapshot,
  commitRoundAndAdvance,
  getReaderPlayerId,
  removeHostLocalPlayer,
  revealEstimates,
  revealRound,
  selectRoundMode,
  setDeviceConnected,
  setDeviceTransport,
  startGame,
  startNumberLineBetting,
  submitHostLocalBets,
  submitHostLocalEstimates,
  takeOverPlayerOnHost,
  toggleFriendshipOverride,
  updateRoomConfig,
} from '../engine/reducer';
import { parseSmartNumber } from '../engine/numberParser';
import {
  FRIENDSHIP_OVERRIDE_MESSAGE,
  MODE_CHOICES,
  PLAYER_COLORS,
  ROUND_MODE_LABELS,
  type ClientRpc,
  type RoomState,
  type RoundMode,
} from '../engine/types';
import { applyClientRpc } from '../engine/reducer';
import { decodeRpcQr, encodeRpcQr, isClientRpc } from '../protocol/qrCodec';
import { clearHostState, saveHostState } from '../protocol/storage';
import { LocalWebRtcPeer, isWebRtcSupported } from '../protocol/webrtc';
import { LocalHandoff } from './LocalHandoff';
import { PlayerBetTray, PlayerEstimateTray } from './PlayerTray';
import { QrDisplayModal, QrScanModal } from './QrModal';

interface HostViewProps {
  initialState: RoomState;
  onExit: () => void;
}

interface PendingPairing {
  peer: LocalWebRtcPeer;
  offerToken: string;
  slotId: string;
}

export function HostView({ initialState, onExit }: HostViewProps) {
  const [state, setState] = useState<RoomState>(initialState);
  const stateRef = useRef(state);
  stateRef.current = state;

  // WebRTC peers indexed by assigned deviceId (plus pending unjoined slot IDs)
  const peersRef = useRef<Map<string, LocalWebRtcPeer>>(new Map());
  const [pendingPairing, setPendingPairing] = useState<PendingPairing | null>(null);
  const [scanPairAnswerOpen, setScanPairAnswerOpen] = useState(false);

  // Modals & drawers
  const [scanRpcOpen, setScanRpcOpen] = useState(false);
  const [syncQrCode, setSyncQrCode] = useState<string | null>(null);
  const [syncQrTitle, setSyncQrTitle] = useState('State-Sync QR');
  const [seatsDrawerOpen, setSeatsDrawerOpen] = useState(false);
  const [banner, setBanner] = useState<{ kind: 'success' | 'warn' | 'error'; text: string } | null>(
    null,
  );

  // Lobby form state
  const [newSeatName, setNewSeatName] = useState('');
  const [newSeatColor, setNewSeatColor] = useState<string>(PLAYER_COLORS[1]);
  const [customTokensText, setCustomTokensText] = useState(state.config.tokenValues.join(','));
  const [correctAnswerInput, setCorrectAnswerInput] = useState('');
  const [correctNumberRaw, setCorrectNumberRaw] = useState('');

  // Persist to localStorage & broadcast snapshot over WebRTC on every rev bump
  useEffect(() => {
    saveHostState(state);
    const snap = buildHostSnapshot(state);
    for (const [deviceId, peer] of peersRef.current.entries()) {
      if (deviceId.startsWith('pending_')) continue;
      if (peer.isOpen) {
        peer.send(snap);
      }
    }
  }, [state]);

  // Cleanup WebRTC peers on unmount
  useEffect(() => {
    return () => {
      for (const peer of peersRef.current.values()) {
        peer.close();
      }
      peersRef.current.clear();
    };
  }, []);

  const flash = (kind: 'success' | 'warn' | 'error', text: string) => {
    setBanner({ kind, text });
  };

  const handleIncomingRpc = (rpc: ClientRpc, fromPendingSlot?: string): string | null => {
    const res = applyClientRpc(stateRef.current, rpc);
    if (!res.accepted) {
      flash('error', res.error ?? 'Rejected RPC.');
      return res.error ?? 'Rejected RPC.';
    }

    // Re-key pending WebRTC peer to real deviceId once JOIN_DEVICE arrives
    if (fromPendingSlot && rpc.type === 'JOIN_DEVICE') {
      const peer = peersRef.current.get(fromPendingSlot);
      if (peer) {
        peersRef.current.delete(fromPendingSlot);
        peersRef.current.set(rpc.deviceId, peer);
      }
    }

    setState(res.state);
    if (res.duplicate) {
      flash('warn', `Already received this ${rpc.type === 'SUBMIT_BETS' ? 'bet' : 'update'} (safe duplicate ignored).`);
    } else if (rpc.type === 'JOIN_DEVICE') {
      const names = rpc.players.map((p) => p.name).join(', ');
      flash('success', `${names} joined via ${rpc.transport === 'webrtc' ? 'Local Wi-Fi' : 'QR-RPC'}!`);
    } else if (rpc.type === 'SUBMIT_ESTIMATES') {
      flash('success', `Received ${rpc.entries.length} estimate${rpc.entries.length === 1 ? '' : 's'}!`);
    } else if (rpc.type === 'SUBMIT_BETS') {
      flash('success', `Locked in ${rpc.entries.length} bet${rpc.entries.length === 1 ? '' : 's'} (hidden until Reveal).`);
    }
    return null;
  };

  const openSyncQr = (title = 'Table State-Sync QR') => {
    const snap = buildHostSnapshot(stateRef.current);
    setSyncQrTitle(title);
    setSyncQrCode(encodeRpcQr(snap));
  };

  const startWebRtcPairing = async () => {
    if (!isWebRtcSupported()) {
      flash('warn', 'WebRTC is unavailable in this browser. Use QR-RPC instead.');
      return;
    }
    const slotId = `pending_${Date.now()}`;
    let boundDeviceId: string | null = null;
    const peer = new LocalWebRtcPeer({
      onStatus: (status) => {
        if (status === 'open') {
          flash('success', 'Local Wi-Fi peer connected!');
          if (boundDeviceId) {
            setState((prev) => setDeviceConnected(prev, boundDeviceId!, true));
          }
          peer.send(buildHostSnapshot(stateRef.current));
        } else if (status === 'disconnected' || status === 'failed' || status === 'closed') {
          if (boundDeviceId) {
            setState((prev) => setDeviceConnected(prev, boundDeviceId!, false));
          }
        }
      },
      onMessage: (msg) => {
        if (isClientRpc(msg)) {
          const isJoin = msg.type === 'JOIN_DEVICE';
          const err = handleIncomingRpc(msg, isJoin ? slotId : undefined);
          if (!err && isJoin) {
            boundDeviceId = msg.deviceId;
          }
        }
      },
      onError: () => {
        if (!boundDeviceId) {
          peer.close();
          peersRef.current.delete(slotId);
          setPendingPairing((curr) => (curr?.slotId === slotId ? null : curr));
        }
        flash('warn', 'WebRTC connection hiccup. That player can scan a QR-RPC backup anytime.');
      },
    });
    peersRef.current.set(slotId, peer);

    try {
      const offerToken = await peer.createOfferToken();
      setPendingPairing({ peer, offerToken, slotId });
    } catch (err) {
      peer.close();
      peersRef.current.delete(slotId);
      flash('error', err instanceof Error ? err.message : 'Failed to create WebRTC offer.');
    }
  };

  const handleScanPairAnswer = async (raw: string): Promise<string | null> => {
    if (!pendingPairing) return 'No active pairing session.';
    try {
      await pendingPairing.peer.acceptAnswerToken(raw.trim());
      setScanPairAnswerOpen(false);
      setPendingPairing(null);
      flash('success', 'Pairing answer accepted — waiting for local Wi-Fi channel...');
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : 'Invalid pairing answer QR.';
    }
  };

  const handleScanClientQr = (raw: string): string | null => {
    try {
      const decoded = decodeRpcQr(raw);
      if (!isClientRpc(decoded)) {
        return 'That is a Host Sync QR, not a Player RPC QR.';
      }
      const err = handleIncomingRpc(decoded);
      if (err) return err;
      setScanRpcOpen(false);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : 'Could not decode QR code.';
    }
  };

  const handleAddLocalSeat = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newSeatName.trim()) return;
    setState((prev) => addHostLocalPlayer(prev, newSeatName, newSeatColor));
    const nextIdx = (state.players.length + 1) % PLAYER_COLORS.length;
    setNewSeatName('');
    setNewSeatColor(PLAYER_COLORS[nextIdx]!);
  };

  const handleApplyTokenConfig = () => {
    const parsed = customTokensText
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (parsed.length === 0) {
      flash('error', 'Enter comma-separated positive numbers (e.g. 1,2,3,4,5,6,7,8,9,10).');
      return;
    }
    setState((prev) => updateRoomConfig(prev, { tokenValues: parsed, totalRounds: parsed.length }));
    flash('success', `Updated token set (${parsed.length} tokens).`);
  };

  const hostLocalPlayers = useMemo(
    () => state.players.filter((p) => p.deviceId === state.hostDeviceId),
    [state.players, state.hostDeviceId],
  );
  const readerId = getReaderPlayerId(state);
  const readerPlayer = state.players.find((p) => p.id === readerId) ?? null;

  const lockedCount =
    state.phase === 'estimate'
      ? state.players.filter((p) => state.activeRound.estimates[p.id]).length
      : state.phase === 'bet'
        ? state.players.filter((p) => state.activeRound.bets[p.id]).length
        : 0;

  const allPlayersLocked = state.players.length > 0 && lockedCount === state.players.length;
  const sortedStandings = [...state.players].sort((a, b) => b.score - a.score);

  const playerById = (id: string) => state.players.find((p) => p.id === id);

  const handleStartReveal = () => {
    if (state.activeRound.mode === 'number_line') {
      const parsed = parseSmartNumber(correctNumberRaw);
      if (!parsed) {
        flash('error', 'Enter the true numeric answer from the card.');
        return;
      }
      setState((prev) => revealRound(prev, parsed.display, parsed.value));
      setCorrectNumberRaw('');
    } else {
      if (!correctAnswerInput) {
        flash('error', 'Select the correct answer from the card.');
        return;
      }
      setState((prev) => revealRound(prev, correctAnswerInput));
      setCorrectAnswerInput('');
    }
  };

  const handleResetGame = () => {
    clearHostState();
    onExit();
  };

  // Render helper for inline Host local seat tray
  const renderHostLocalInput = () => {
    if (hostLocalPlayers.length === 0) return null;

    if (state.phase === 'estimate') {
      if (hostLocalPlayers.length === 1) {
        const p = hostLocalPlayers[0]!;
        const existing = state.activeRound.estimates[p.id];
        return (
          <div className="card">
            <PlayerEstimateTray
              playerName={p.name}
              initialRaw={existing ? String(existing.value) : ''}
              onSubmit={(value, display) => {
                setState((prev) =>
                  submitHostLocalEstimates(prev, [{ playerId: p.id, value, display }]),
                );
                flash('success', `${p.name}'s estimate locked in!`);
              }}
            />
          </div>
        );
      }

      return (
        <div className="card">
          <LocalHandoff
            actionLabel="Local seats on Host phone:"
            seats={hostLocalPlayers.map((p) => ({
              id: p.id,
              name: p.name,
              color: p.color,
              done: Boolean(state.activeRound.estimates[p.id]),
            }))}
            renderSeat={(seat, onDone) => {
              const existing = state.activeRound.estimates[seat.id];
              return (
                <PlayerEstimateTray
                  playerName={seat.name}
                  initialRaw={existing ? String(existing.value) : ''}
                  onSubmit={(value, display) => {
                    setState((prev) =>
                      submitHostLocalEstimates(prev, [{ playerId: seat.id, value, display }]),
                    );
                    onDone();
                  }}
                />
              );
            }}
          />
        </div>
      );
    }

    if (state.phase === 'bet' && state.activeRound.mode) {
      const mode = state.activeRound.mode;
      if (hostLocalPlayers.length === 1) {
        const p = hostLocalPlayers[0]!;
        const existing = state.activeRound.bets[p.id];
        return (
          <div className="card">
            <PlayerBetTray
              playerName={p.name}
              mode={mode}
              tokenValues={state.config.tokenValues}
              usedTokens={p.usedTokens}
              numberLine={state.activeRound.numberLine}
              playerCount={state.players.length}
              initialChoice={existing?.choice ?? ''}
              initialToken={existing?.token ?? null}
              onSubmit={(choice, token) => {
                setState((prev) =>
                  submitHostLocalBets(prev, [{ playerId: p.id, choice, token }]),
                );
                flash('success', `${p.name}'s bet locked in (hidden).`);
              }}
            />
          </div>
        );
      }

      return (
        <div className="card">
          <LocalHandoff
            actionLabel="Local seats on Host phone:"
            seats={hostLocalPlayers.map((p) => ({
              id: p.id,
              name: p.name,
              color: p.color,
              done: Boolean(state.activeRound.bets[p.id]),
            }))}
            renderSeat={(seat, onDone) => {
              const player = playerById(seat.id)!;
              const existing = state.activeRound.bets[seat.id];
              return (
                <PlayerBetTray
                  playerName={seat.name}
                  mode={mode}
                  tokenValues={state.config.tokenValues}
                  usedTokens={player.usedTokens}
                  numberLine={state.activeRound.numberLine}
                  playerCount={state.players.length}
                  initialChoice={existing?.choice ?? ''}
                  initialToken={existing?.token ?? null}
                  onSubmit={(choice, token) => {
                    setState((prev) =>
                      submitHostLocalBets(prev, [{ playerId: seat.id, choice, token }]),
                    );
                    onDone();
                  }}
                />
              );
            }}
          />
        </div>
      );
    }

    return null;
  };

  return (
    <div className="stack">
      {/* Persistent Host status header */}
      <div className="card-subtle">
        <div className="row-between">
          <div>
            <span className="tiny">ROOM</span>{' '}
            <strong style={{ fontFamily: 'ui-monospace, monospace', letterSpacing: '0.1em' }}>
              {state.roomId}
            </strong>
          </div>
          <div className="row">
            {state.round > 0 && state.phase !== 'finished' && (
              <span className="pill">
                Round {state.round}/{state.config.totalRounds}
              </span>
            )}
            <button
              type="button"
              className="btn-sm"
              onClick={() => setSeatsDrawerOpen((v) => !v)}
            >
              Seats & Sync
            </button>
          </div>
        </div>
        {readerPlayer && state.phase !== 'lobby' && state.phase !== 'finished' && (
          <div className="row">
            <span className="seat-dot" style={{ background: readerPlayer.color }} />
            <span className="tiny">
              Physical Question Reader: <strong>{readerPlayer.name}</strong> (also plays!)
            </span>
          </div>
        )}
      </div>

      {banner && (
        <div className={`alert alert-${banner.kind} row-between`} role="status">
          <span>{banner.text}</span>
          <button
            type="button"
            className="btn-sm"
            style={{ minHeight: 28, padding: '2px 8px' }}
            onClick={() => setBanner(null)}
            aria-label="Dismiss message"
          >
            ✕
          </button>
        </div>
      )}

      {/* Anytime Host Drawer: Add local seats, Take over dead phone, Swap WebRTC/QR, Sync QR */}
      {seatsDrawerOpen && (
        <div className="card">
          <div className="row-between">
            <h3>Seats, Failover & Sync</h3>
            <button type="button" className="btn-sm" onClick={() => setSeatsDrawerOpen(false)}>
              Close
            </button>
          </div>

          <div className="stack">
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
                          ? 'Host phone'
                          : dev?.transport === 'webrtc'
                            ? dev.connected
                              ? 'Local Wi-Fi (connected)'
                              : 'Local Wi-Fi (dropped)'
                            : 'QR-RPC'}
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
                            setState((prev) =>
                              setDeviceTransport(
                                prev,
                                dev.id,
                                dev.transport === 'webrtc' ? 'qr' : 'webrtc',
                              ),
                            )
                          }
                        >
                          Use {dev.transport === 'webrtc' ? 'QR' : 'Wi-Fi'}
                        </button>
                        <button
                          type="button"
                          className="btn-sm btn-warn"
                          onClick={() => {
                            setState((prev) => takeOverPlayerOnHost(prev, p.id));
                            flash('success', `Took over ${p.name} on Host phone (score & tokens kept).`);
                          }}
                        >
                          Take Over
                        </button>
                      </>
                    )}
                    {isHostSeat && state.phase === 'lobby' && state.players.length > 1 && (
                      <button
                        type="button"
                        className="btn-sm btn-danger"
                        onClick={() => setState((prev) => removeHostLocalPlayer(prev, p.id))}
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          <form onSubmit={handleAddLocalSeat} className="stack">
            <span className="tiny" style={{ fontWeight: 700 }}>
              Add Local Pass-and-Play Seat on Host (allowed anytime)
            </span>
            <div className="row">
              <input
                type="text"
                placeholder="Player name"
                value={newSeatName}
                onChange={(e) => setNewSeatName(e.target.value)}
              />
              <button type="submit" className="btn-primary" style={{ whiteSpace: 'nowrap' }}>
                + Add
              </button>
            </div>
            <div className="color-swatches">
              {PLAYER_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`swatch ${newSeatColor === c ? 'selected' : ''}`}
                  style={{ background: c }}
                  onClick={() => setNewSeatColor(c)}
                  aria-label={`Color ${c}`}
                />
              ))}
            </div>
          </form>

          <hr className="divider" />
          <div className="grid-2">
            <button type="button" onClick={() => openSyncQr('State-Sync QR')}>
              Show Sync QR
            </button>
            <button type="button" className="btn-danger" onClick={handleResetGame}>
              End / Exit Table
            </button>
          </div>
        </div>
      )}

      {/* ---------------- PHASE: LOBBY ---------------- */}
      {state.phase === 'lobby' && (
        <>
          <div className="card" style={{ textAlign: 'center' }}>
            <span className="tiny">SHARE THIS ROOM CODE</span>
            <div className="room-code">{state.roomId}</div>
            <p className="muted">
              Each phone chooses 1 or more seats before Round 1 starts. Player phones lock seats on
              start; Host can add or take over anytime.
            </p>
            <div className="grid-2">
              <button type="button" className="btn-primary" onClick={startWebRtcPairing}>
                Pair Wi-Fi (QR)
              </button>
              <button type="button" onClick={() => setScanRpcOpen(true)}>
                Scan QR-RPC Join
              </button>
            </div>
            <button type="button" className="btn-sm" onClick={() => openSyncQr('Lobby Room QR')}>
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
                        onClick={() => setState((prev) => removeHostLocalPlayer(prev, p.id))}
                      >
                        ✕
                      </button>
                    )}
                  </div>
                );
              })}
            </div>

            <form onSubmit={handleAddLocalSeat} className="stack">
              <div className="row">
                <input
                  type="text"
                  placeholder="Add local player on Host phone..."
                  value={newSeatName}
                  onChange={(e) => setNewSeatName(e.target.value)}
                />
                <button type="submit" style={{ whiteSpace: 'nowrap' }}>
                  + Add
                </button>
              </div>
              <div className="color-swatches">
                {PLAYER_COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    className={`swatch ${newSeatColor === c ? 'selected' : ''}`}
                    style={{ background: c }}
                    onClick={() => setNewSeatColor(c)}
                    aria-label={`Color ${c}`}
                  />
                ))}
              </div>
            </form>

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
                  <button type="button" className="btn-sm" onClick={handleApplyTokenConfig}>
                    Apply
                  </button>
                </div>
              </div>
            </details>

            <button
              type="button"
              className="btn-primary btn-block"
              disabled={state.players.length === 0}
              onClick={() => {
                setState((prev) => startGame(prev));
                flash('success', 'Round 1 started — remote device seats are now locked.');
              }}
            >
              Start Game ({state.players.length} Player{state.players.length === 1 ? '' : 's'})
            </button>
          </div>
        </>
      )}

      {/* ---------------- PHASE: MODE SELECT ---------------- */}
      {state.phase === 'mode_select' && (
        <div className="card">
          <h2>Round {state.round}: Pick Question Mode</h2>
          <p className="muted">
            {readerPlayer?.name ?? 'Reader'} draws a card and keeps it in the box. Pick the mode
            printed on the card:
          </p>
          <div className="grid-2">
            {(['true_false', 'more_or_less', 'multiple_choice', 'number_line'] as RoundMode[]).map(
              (mode) => (
                <button
                  key={mode}
                  type="button"
                  className="choice-btn"
                  onClick={() => setState((prev) => selectRoundMode(prev, mode))}
                >
                  {ROUND_MODE_LABELS[mode]}
                </button>
              ),
            )}
          </div>
          <button
            type="button"
            className="btn-sm"
            onClick={() => openSyncQr(`Round ${state.round} Mode QR`)}
          >
            Optional: Show Sync QR
          </button>
        </div>
      )}

      {/* ---------------- PHASE: ESTIMATE (NUMBER LINE 1) ---------------- */}
      {state.phase === 'estimate' && (
        <>
          <div className="card">
            <div className="row-between">
              <h2>Number Line — Estimates</h2>
              <span className={allPlayersLocked ? 'pill pill-success' : 'pill'}>
                {lockedCount}/{state.players.length} locked
              </span>
            </div>
            <p className="muted">
              Secret numeric estimates stay hidden until everyone locks in.
            </p>
            <div className="stack">
              {state.players.map((p) => {
                const locked = Boolean(state.activeRound.estimates[p.id]);
                return (
                  <div key={p.id} className="player-row">
                    <span className="row">
                      <span className="seat-dot" style={{ background: p.color }} />
                      <strong>{p.name}</strong>
                    </span>
                    <span className={locked ? 'pill pill-success' : 'pill'}>
                      {locked ? 'Locked ✓' : 'Waiting...'}
                    </span>
                  </div>
                );
              })}
            </div>
            <div className="grid-2">
              <button type="button" onClick={() => setScanRpcOpen(true)}>
                📷 Scan Player QR
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={lockedCount === 0}
                onClick={() => setState((prev) => revealEstimates(prev))}
              >
                Reveal Number Line
              </button>
            </div>
          </div>
          {renderHostLocalInput()}
        </>
      )}

      {/* ---------------- PHASE: ESTIMATE REVEAL ---------------- */}
      {state.phase === 'estimate_reveal' && state.activeRound.numberLine && (
        <div className="card">
          <h2>Sorted Number Line</h2>
          <p className="muted">
            Everyone picks an interval slot and risks one confidence token.
          </p>
          <div className="number-line">
            {state.activeRound.numberLine.slots.map((slot, idx) => {
              const markerAfter = state.activeRound.numberLine!.markers[idx];
              return (
                <div key={slot.id} className="stack" style={{ gap: 6 }}>
                  <div className="nl-slot">
                    <span>{slot.label}</span>
                    <span className="pill">{slot.id}</span>
                  </div>
                  {markerAfter && (
                    <div className="nl-marker">
                      <span>{markerAfter.display}</span>
                      <span className="row-wrap" style={{ gap: 4 }}>
                        {markerAfter.playerIds.map((pid) => {
                          const p = playerById(pid);
                          if (!p) return null;
                          return (
                            <span key={pid} className="pill">
                              <span className="seat-dot" style={{ background: p.color }} />
                              {p.name}
                            </span>
                          );
                        })}
                      </span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <div className="grid-2">
            <button type="button" onClick={() => openSyncQr('Number Line Slots QR')}>
              Show Sync QR
            </button>
            <button
              type="button"
              className="btn-primary"
              onClick={() => setState((prev) => startNumberLineBetting(prev))}
            >
              Open Betting
            </button>
          </div>
        </div>
      )}

      {/* ---------------- PHASE: BET ---------------- */}
      {state.phase === 'bet' && state.activeRound.mode && (
        <>
          <div className="card">
            <div className="row-between">
              <h2>{ROUND_MODE_LABELS[state.activeRound.mode]} — Bets</h2>
              <span className={allPlayersLocked ? 'pill pill-success' : 'pill'}>
                {lockedCount}/{state.players.length} locked
              </span>
            </div>
            <p className="muted">
              Choices and token values stay hidden until you reveal the answer.
            </p>
            <div className="stack">
              {state.players.map((p) => {
                const locked = Boolean(state.activeRound.bets[p.id]);
                return (
                  <div key={p.id} className="player-row">
                    <span className="row">
                      <span className="seat-dot" style={{ background: p.color }} />
                      <strong>{p.name}</strong>
                    </span>
                    <span className={locked ? 'pill pill-success' : 'pill'}>
                      {locked ? 'Locked ✓' : 'Waiting...'}
                    </span>
                  </div>
                );
              })}
            </div>
            <button type="button" className="btn-block" onClick={() => setScanRpcOpen(true)}>
              📷 Scan Player QR (Batched or Single)
            </button>

            <hr className="divider" />
            <div className="stack">
              <h3>Ready to reveal? Enter card answer:</h3>
              {state.activeRound.mode === 'number_line' ? (
                <label className="field">
                  Exact numeric answer (supports 1.5k, 3M, 1e9, 71%)
                  <input
                    type="text"
                    placeholder="e.g. 384,400"
                    value={correctNumberRaw}
                    onChange={(e) => setCorrectNumberRaw(e.target.value)}
                  />
                </label>
              ) : (
                <div
                  className={state.activeRound.mode === 'multiple_choice' ? 'grid-4' : 'grid-2'}
                >
                  {MODE_CHOICES[state.activeRound.mode].map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      className={`choice-btn ${correctAnswerInput === opt.value ? 'selected' : ''}`}
                      onClick={() => setCorrectAnswerInput(opt.value)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
              <button
                type="button"
                className="btn-primary btn-block"
                disabled={
                  state.activeRound.mode === 'number_line'
                    ? !parseSmartNumber(correctNumberRaw)
                    : !correctAnswerInput
                }
                onClick={handleStartReveal}
              >
                Reveal Answers & Score
              </button>
            </div>
          </div>
          {renderHostLocalInput()}
        </>
      )}

      {/* ---------------- PHASE: REVEAL ---------------- */}
      {state.phase === 'reveal' && state.activeRound.outcomes && (
        <div className="card">
          <div className="row-between">
            <h2>Round {state.round} Reveal</h2>
            <span className="pill pill-success">
              Answer: {state.activeRound.correctAnswer}
            </span>
          </div>

          <div className="stack">
            {state.players.map((p) => {
              const o = state.activeRound.outcomes![p.id];
              if (!o) {
                return (
                  <div key={p.id} className="player-row">
                    <span className="row">
                      <span className="seat-dot" style={{ background: p.color }} />
                      <strong>{p.name}</strong>
                    </span>
                    <span className="pill">No bet placed</span>
                  </div>
                );
              }
              return (
                <div key={p.id} className="stack" style={{ gap: 6 }}>
                  <div
                    className={`player-row ${o.finalCorrect ? 'outcome-win' : 'outcome-loss'}`}
                    style={{ flexWrap: 'wrap' }}
                  >
                    <div className="row">
                      <span className="seat-dot" style={{ background: p.color }} />
                      <div>
                        <strong>{p.name}</strong>
                        <div className="tiny">
                          Picked <strong>{o.choice}</strong> · Token <strong>{o.token}</strong>
                        </div>
                      </div>
                    </div>
                    <div className="row">
                      <span className={`pill ${o.finalCorrect ? 'pill-success' : 'pill-danger'}`}>
                        {o.finalCorrect ? `KEEP +${o.token}` : `DISCARD ${o.token}`}
                      </span>
                      <button
                        type="button"
                        className={`btn-sm ${o.overridden ? 'btn-warn' : ''}`}
                        onClick={() => setState((prev) => toggleFriendshipOverride(prev, p.id))}
                        title={FRIENDSHIP_OVERRIDE_MESSAGE}
                      >
                        {o.overridden ? 'Undo Override' : 'Override'}
                      </button>
                    </div>
                  </div>
                  {o.overridden && (
                    <div className="friendship-note">
                      🤝 Friendship Override active — {FRIENDSHIP_OVERRIDE_MESSAGE}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <p className="tiny" style={{ textAlign: 'center', fontStyle: 'italic' }}>
            {FRIENDSHIP_OVERRIDE_MESSAGE}
          </p>

          <div className="grid-2">
            <button type="button" onClick={() => openSyncQr(`Round ${state.round} Reveal QR`)}>
              Show Sync QR
            </button>
            <button
              type="button"
              className="btn-primary"
              onClick={() => setState((prev) => commitRoundAndAdvance(prev))}
            >
              {state.round >= state.config.totalRounds ? 'Final Standings' : 'Commit & Next Round'}
            </button>
          </div>
        </div>
      )}

      {/* ---------------- PHASE: FINISHED ---------------- */}
      {state.phase === 'finished' && (
        <div className="card">
          <h2>🏆 Final Standings</h2>
          <div className="stack">
            {sortedStandings.map((p, idx) => (
              <div
                key={p.id}
                className={`player-row ${idx === 0 ? 'outcome-win' : ''}`}
                style={{ flexWrap: 'wrap' }}
              >
                <div className="row">
                  <strong>#{idx + 1}</strong>
                  <span className="seat-dot" style={{ background: p.color }} />
                  <div>
                    <strong>{p.name}</strong>
                    <div className="tiny">
                      Kept: {p.keptTokens.length ? p.keptTokens.join(', ') : 'none'} · Discarded:{' '}
                      {p.discardedTokens.length ? p.discardedTokens.join(', ') : 'none'}
                    </div>
                  </div>
                </div>
                <strong style={{ fontSize: '1.25rem' }}>{p.score} pts</strong>
              </div>
            ))}
          </div>

          <details>
            <summary>Round history ({state.history.length} rounds)</summary>
            <div className="stack" style={{ marginTop: 8 }}>
              {state.history.map((rec) => {
                const overrides = Object.values(rec.outcomes).filter((o) => o.overridden).length;
                return (
                  <div key={rec.round} className="card-subtle">
                    <div className="row-between">
                      <strong>
                        R{rec.round} · {ROUND_MODE_LABELS[rec.mode]}
                      </strong>
                      <span className="pill">Ans: {rec.correctAnswer}</span>
                    </div>
                    {overrides > 0 && (
                      <span className="pill pill-warn">
                        🤝 {overrides} Friendship Override{overrides === 1 ? '' : 's'}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </details>

          <button type="button" className="btn-primary btn-block" onClick={handleResetGame}>
            Start New Table
          </button>
        </div>
      )}

      {/* ---------------- MODALS ---------------- */}
      <QrDisplayModal
        open={Boolean(pendingPairing)}
        title="Pair WebRTC Device (1/2)"
        subtitle="Have the player scan this Offer QR on their phone, then scan their Answer QR back."
        value={pendingPairing?.offerToken ?? ''}
        onClose={() => {
          if (pendingPairing) {
            pendingPairing.peer.close();
            peersRef.current.delete(pendingPairing.slotId);
          }
          setPendingPairing(null);
        }}
        primaryActionLabel="Step 2: Scan Answer QR"
        onPrimaryAction={() => setScanPairAnswerOpen(true)}
      />

      <QrScanModal
        open={scanPairAnswerOpen}
        title="Scan Player Answer QR (2/2)"
        subtitle="Point at the Answer QR displayed on the player's phone."
        onScan={handleScanPairAnswer}
        onClose={() => setScanPairAnswerOpen(false)}
      />

      <QrScanModal
        open={scanRpcOpen}
        title="Scan Player QR"
        subtitle="Accepts Join QRs, single bets, or batched multi-seat phone QRs."
        onScan={handleScanClientQr}
        onClose={() => setScanRpcOpen(false)}
      />

      <QrDisplayModal
        open={Boolean(syncQrCode)}
        title={syncQrTitle}
        subtitle="Optional group-scannable snapshot — any player can scan to sync scores, tokens, and Number Line slots."
        value={syncQrCode ?? ''}
        onClose={() => setSyncQrCode(null)}
      />
    </div>
  );
}
