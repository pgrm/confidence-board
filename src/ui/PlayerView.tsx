import { useEffect, useMemo, useRef, useState } from 'react';
import { randomId } from '../engine/reducer';
import {
  DEFAULT_TOKEN_VALUES,
  PLAYER_COLORS,
  ROUND_MODE_LABELS,
  type BetEntry,
  type ClientRpc,
  type EstimateEntry,
  type HostSnapshot,
  type RemoteTransportKind,
  type RoundMode,
} from '../engine/types';
import { decodeRpcQr, encodeRpcQr, isHostSnapshot } from '../protocol/qrCodec';
import {
  clearPlayerSession,
  savePlayerSession,
  type PlayerSeatDraft,
  type PlayerSession,
} from '../protocol/storage';
import {
  LocalWebRtcPeer,
  isWebRtcSupported,
} from '../protocol/webrtc';
import { type PeerConnectionStatus } from '../protocol/transport';
import { LocalHandoff } from './LocalHandoff';
import { PlayerBetTray, PlayerEstimateTray } from './PlayerTray';
import { QrDisplayModal, QrScanModal } from './QrModal';

interface PlayerViewProps {
  initialSession: PlayerSession;
  onExit: () => void;
}

export function createDefaultPlayerSession(): PlayerSession {
  return {
    v: 1,
    deviceId: randomId('d', 6),
    deviceLabel: 'Player Phone',
    roomId: '',
    transport: 'qr',
    joined: false,
    seq: 1,
    seats: [{ id: randomId('p', 6), name: '', color: PLAYER_COLORS[1] }],
    snapshot: null,
    localUsedTokens: {},
    manualRound: 1,
    manualMode: 'true_false',
    manualPhase: 'bet',
  };
}

export function PlayerView({ initialSession, onExit }: PlayerViewProps) {
  const [session, setSession] = useState<PlayerSession>(initialSession);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const seqRef = useRef(initialSession.seq);

  // WebRTC state
  const peerRef = useRef<LocalWebRtcPeer | null>(null);
  const [rtcStatus, setRtcStatus] = useState<PeerConnectionStatus>('idle');
  const [answerQrToken, setAnswerQrToken] = useState<string | null>(null);
  const [scanOfferOpen, setScanOfferOpen] = useState(false);

  // QR RPC modals
  const [scanSyncOpen, setScanSyncOpen] = useState(false);
  const [rpcQrTitle, setRpcQrTitle] = useState('');
  const [rpcQrSubtitle, setRpcQrSubtitle] = useState('');
  const [rpcQrValue, setRpcQrValue] = useState<string | null>(null);
  const [lastBatchQr, setLastBatchQr] = useState<string | null>(null);

  // Per-round draft picks for all seats on this phone
  const [draftEstimates, setDraftEstimates] = useState<Record<string, EstimateEntry>>({});
  const [draftBets, setDraftBets] = useState<Record<string, BetEntry>>({});
  const [submittedKey, setSubmittedKey] = useState<string | null>(null);

  const [banner, setBanner] = useState<{ kind: 'success' | 'warn' | 'error'; text: string } | null>(
    null,
  );

  // Persist session to localStorage
  useEffect(() => {
    savePlayerSession(session);
  }, [session]);

  useEffect(() => {
    return () => {
      peerRef.current?.close();
      peerRef.current = null;
    };
  }, []);

  const flash = (kind: 'success' | 'warn' | 'error', text: string) => {
    setBanner({ kind, text });
  };

  const snap = session.snapshot;
  const activeRound = snap && snap.round > 0 ? snap.round : session.manualRound;
  const activeMode: RoundMode =
    snap?.mode ?? session.manualMode;
  const activePhase =
    snap && snap.phase !== 'lobby'
      ? snap.phase
      : session.joined
        ? session.manualPhase
        : 'lobby';

  const currentRoundKey = `${activeRound}:${activePhase}`;

  // Clear local drafts when round/phase changes on incoming Host snapshot
  const prevRoundKeyRef = useRef(currentRoundKey);
  useEffect(() => {
    if (prevRoundKeyRef.current !== currentRoundKey) {
      prevRoundKeyRef.current = currentRoundKey;
      setDraftEstimates({});
      setDraftBets({});
      setSubmittedKey(null);
      setLastBatchQr(null);
    }
  }, [currentRoundKey]);

  const tokenValues = snap?.config.tokenValues ?? DEFAULT_TOKEN_VALUES;

  const ownedSeats = useMemo(() => {
    if (snap && session.joined) {
      const remoteOwned = snap.players.filter((p) => p.deviceId === session.deviceId);
      if (remoteOwned.length > 0) return remoteOwned;
    }
    return session.seats.map((s) => ({
      id: s.id,
      name: s.name.trim() || 'Player',
      color: s.color,
      deviceId: session.deviceId,
      usedTokens: session.localUsedTokens[s.id] ?? [],
      score: 0,
    }));
  }, [snap, session.joined, session.deviceId, session.seats, session.localUsedTokens]);

  const applySnapshot = (incoming: HostSnapshot) => {
    setSession((prev) => {
      // Merge server-authoritative usedTokens into local cache
      const nextUsed = { ...prev.localUsedTokens };
      for (const p of incoming.players) {
        if (p.deviceId === prev.deviceId) {
          nextUsed[p.id] = [...p.usedTokens];
        }
      }
      return {
        ...prev,
        roomId: incoming.roomId,
        snapshot: incoming,
        localUsedTokens: nextUsed,
        pendingBetTokens:
          prev.pendingBetTokens && incoming.round > prev.pendingBetTokens.round
            ? undefined
            : prev.pendingBetTokens,
        manualRound: incoming.round > 0 ? incoming.round : prev.manualRound,
        manualMode: incoming.mode ?? prev.manualMode,
        manualPhase: incoming.phase === 'estimate' ? 'estimate' : 'bet',
      };
    });
  };

  const nextSeq = () => {
    const n = seqRef.current;
    seqRef.current += 1;
    setSession((prev) => ({ ...prev, seq: seqRef.current }));
    return n;
  };

  const sendOrShowRpc = (rpc: ClientRpc, title: string, subtitle: string) => {
    const qrCode = encodeRpcQr(rpc);
    setLastBatchQr(qrCode);

    // Try WebRTC first if connected, otherwise fall straight back to QR-RPC seamlessly!
    if (sessionRef.current.transport === 'webrtc' && peerRef.current?.isOpen) {
      const sent = peerRef.current.send(rpc);
      if (sent) {
        flash('success', 'Sent via Local Wi-Fi!');
        return;
      }
    }

    setRpcQrTitle(title);
    setRpcQrSubtitle(subtitle);
    setRpcQrValue(qrCode);
  };

  // ---------------- WebRTC Pairing (Player accepts Host Offer QR) ----------------
  const handleScanOfferQr = async (raw: string): Promise<string | null> => {
    if (!isWebRtcSupported()) {
      return 'WebRTC is unavailable in this browser. Use QR-RPC instead.';
    }
    const cleanSeats = session.seats.map((s, i) => ({
      id: s.id,
      name: s.name.trim() || `Player ${i + 1}`,
      color: s.color,
    }));
    if (cleanSeats.length === 0) return 'Add at least 1 seat first.';

    peerRef.current?.close();
    const peer = new LocalWebRtcPeer({
      onStatus: (status) => {
        setRtcStatus(status);
        if (status === 'open') {
          setAnswerQrToken(null);
          flash('success', 'Connected over Local Wi-Fi! Joining table...');
          const joinRpc: ClientRpc = {
            v: 1,
            roomId: sessionRef.current.roomId.trim().toUpperCase(),
            deviceId: sessionRef.current.deviceId,
            seq: nextSeq(),
            type: 'JOIN_DEVICE',
            transport: 'webrtc',
            label: cleanSeats.length > 1 ? `${cleanSeats.map((s) => s.name).join(' + ')} Phone` : cleanSeats[0]!.name,
            players: cleanSeats,
          };
          peer.send(joinRpc);
          setSession((prev) => ({
            ...prev,
            roomId: prev.roomId.trim().toUpperCase(),
            transport: 'webrtc',
            joined: true,
            seats: cleanSeats,
          }));
        } else if (status === 'failed' || status === 'disconnected') {
          flash('warn', 'Local Wi-Fi dropped — you can still send any pick via QR code.');
        }
      },
      onMessage: (msg) => {
        if (isHostSnapshot(msg)) {
          applySnapshot(msg);
        }
      },
    });
    peerRef.current = peer;

    try {
      const ans = await peer.acceptOfferAndCreateAnswer(raw.trim());
      setScanOfferOpen(false);
      setAnswerQrToken(ans);
      return null;
    } catch (err) {
      peer.close();
      peerRef.current = null;
      return err instanceof Error ? err.message : 'Invalid Host Offer QR.';
    }
  };

  // ---------------- QR-RPC Join ----------------
  const handleJoinViaQr = () => {
    const cleanRoom = session.roomId.trim().toUpperCase();
    if (!cleanRoom) {
      flash('error', 'Enter the 6-character Room Code from the Host phone (or scan Host QR).');
      return;
    }
    const cleanSeats = session.seats.map((s, i) => ({
      id: s.id,
      name: s.name.trim() || `Player ${i + 1}`,
      color: s.color,
    }));
    const rpc: ClientRpc = {
      v: 1,
      roomId: cleanRoom,
      deviceId: session.deviceId,
      seq: nextSeq(),
      type: 'JOIN_DEVICE',
      transport: 'qr',
      label: cleanSeats.length > 1 ? `${cleanSeats.map((s) => s.name).join(' + ')} Phone` : cleanSeats[0]!.name,
      players: cleanSeats,
    };
    setSession((prev) => ({
      ...prev,
      roomId: cleanRoom,
      transport: 'qr',
      joined: true,
      seats: cleanSeats,
    }));
    sendOrShowRpc(
      rpc,
      'Join Table QR',
      `Show this QR to the Host phone to register ${cleanSeats.map((s) => s.name).join(', ')}.`,
    );
  };

  const handleScanHostSync = (raw: string): string | null => {
    try {
      const decoded = decodeRpcQr(raw);
      if (!isHostSnapshot(decoded)) {
        return 'That is not a Host Sync QR code.';
      }
      applySnapshot(decoded);
      setScanSyncOpen(false);
      flash('success', `Synced! Round ${decoded.round || 'Lobby'} · ${decoded.phase.replace('_', ' ')}`);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : 'Invalid sync QR code.';
    }
  };

  const addSeatDraft = () => {
    if (session.seats.length >= 6) return;
    setSession((prev) => ({
      ...prev,
      seats: [
        ...prev.seats,
        {
          id: randomId('p', 6),
          name: '',
          color: PLAYER_COLORS[(prev.seats.length + 1) % PLAYER_COLORS.length]!,
        },
      ],
    }));
  };

  const updateSeatDraft = (idx: number, patch: Partial<PlayerSeatDraft>) => {
    setSession((prev) => {
      const next = [...prev.seats];
      next[idx] = { ...next[idx]!, ...patch };
      return { ...prev, seats: next };
    });
  };

  const removeSeatDraft = (idx: number) => {
    if (session.seats.length <= 1) return;
    setSession((prev) => ({
      ...prev,
      seats: prev.seats.filter((_, i) => i !== idx),
    }));
  };

  const submitEstimatesBatch = (entriesMap: Record<string, EstimateEntry>) => {
    const entries = ownedSeats
      .map((s) => entriesMap[s.id])
      .filter((e): e is EstimateEntry => Boolean(e));
    if (entries.length !== ownedSeats.length) return;

    const rpc: ClientRpc = {
      v: 1,
      roomId: session.roomId,
      deviceId: session.deviceId,
      round: activeRound,
      seq: nextSeq(),
      type: 'SUBMIT_ESTIMATES',
      entries,
    };
    setSubmittedKey(currentRoundKey);
    sendOrShowRpc(
      rpc,
      entries.length > 1 ? `Batched Estimates (${entries.length} seats)` : 'Estimate QR',
      'Show this salted QR to the Host phone. Normal cameras cannot peek at the numbers.',
    );
  };

  const submitBetsBatch = (entriesMap: Record<string, BetEntry>) => {
    const entries = ownedSeats
      .map((s) => entriesMap[s.id])
      .filter((e): e is BetEntry => Boolean(e));
    if (entries.length !== ownedSeats.length) return;

    // Store pending editable tokens for THIS round instead of burning localUsedTokens permanently
    setSession((prev) => {
      const byPlayerId: Record<string, number> = {};
      for (const entry of entries) {
        byPlayerId[entry.playerId] = entry.token;
      }
      return { ...prev, pendingBetTokens: { round: activeRound, byPlayerId } };
    });

    const rpc: ClientRpc = {
      v: 1,
      roomId: session.roomId,
      deviceId: session.deviceId,
      round: activeRound,
      seq: nextSeq(),
      type: 'SUBMIT_BETS',
      entries,
    };
    setSubmittedKey(currentRoundKey);
    sendOrShowRpc(
      rpc,
      entries.length > 1 ? `Batched Bets (${entries.length} seats)` : 'Bet QR',
      'Show this salted QR to the Host phone. Answers and tokens are masked!',
    );
  };

  const handleLeave = () => {
    peerRef.current?.close();
    clearPlayerSession();
    onExit();
  };

  const switchTransport = (kind: RemoteTransportKind) => {
    setSession((prev) => ({ ...prev, transport: kind }));
    if (kind === 'qr') {
      flash('success', 'Switched to QR-RPC backup mode.');
    }
  };

  // ---------------- PRE-JOIN LOBBY SETUP ----------------
  if (!session.joined) {
    return (
      <div className="stack">
        <div className="card">
          <div className="row-between">
            <h2>Join a Table</h2>
            <button type="button" className="btn-sm" onClick={handleLeave}>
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
                value={session.roomId}
                onChange={(e) =>
                  setSession((prev) => ({ ...prev, roomId: e.target.value.toUpperCase() }))
                }
                style={{ fontFamily: 'ui-monospace, monospace', letterSpacing: '0.14em', fontWeight: 700 }}
              />
              <button
                type="button"
                onClick={() => setScanSyncOpen(true)}
                style={{ whiteSpace: 'nowrap' }}
              >
                Scan QR
              </button>
            </div>
          </label>

          <hr className="divider" />

          <div className="row-between">
            <h3>Seats on This Phone ({session.seats.length})</h3>
            {session.seats.length < 6 && (
              <button type="button" className="btn-sm" onClick={addSeatDraft}>
                + Share Phone
              </button>
            )}
          </div>
          <p className="tiny">
            Pass-and-play is supported on player phones too! All seats on this phone submit together
            in <strong>one single QR code</strong>. Seat setup locks once Round 1 starts.
          </p>

          <div className="stack">
            {session.seats.map((seat, idx) => (
              <div key={seat.id} className="card-subtle">
                <div className="row">
                  <input
                    type="text"
                    placeholder={`Player ${idx + 1} name`}
                    value={seat.name}
                    onChange={(e) => updateSeatDraft(idx, { name: e.target.value })}
                  />
                  {session.seats.length > 1 && (
                    <button
                      type="button"
                      className="btn-sm btn-danger"
                      onClick={() => removeSeatDraft(idx)}
                    >
                      ✕
                    </button>
                  )}
                </div>
                <div className="color-swatches">
                  {PLAYER_COLORS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      className={`swatch ${seat.color === c ? 'selected' : ''}`}
                      style={{ background: c }}
                      onClick={() => updateSeatDraft(idx, { color: c })}
                      aria-label={`Seat ${idx + 1} color`}
                    />
                  ))}
                </div>
              </div>
            ))}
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

          <div className="stack">
            <button type="button" className="btn-primary btn-block" onClick={handleJoinViaQr}>
              Join via QR-RPC (Works Anywhere Offline)
            </button>
            <button
              type="button"
              className="btn-block"
              onClick={() => {
                if (!session.roomId.trim()) {
                  flash('error', 'Enter the Room Code first (or scan the Lobby Room QR).');
                  return;
                }
                setScanOfferOpen(true);
              }}
            >
              Join via Local Wi-Fi WebRTC (Scan Offer QR)
            </button>
          </div>
        </div>

        <QrScanModal
          open={scanSyncOpen}
          title="Scan Host Room QR"
          subtitle="Automatically fills in the Room Code and settings."
          onScan={handleScanHostSync}
          onClose={() => setScanSyncOpen(false)}
        />
        <QrScanModal
          open={scanOfferOpen}
          title="Scan Host WebRTC Offer QR (1/2)"
          subtitle="Point at the Offer QR displayed on the Host phone."
          onScan={handleScanOfferQr}
          onClose={() => setScanOfferOpen(false)}
        />
        <QrDisplayModal
          open={Boolean(answerQrToken)}
          title="Show Answer QR to Host (2/2)"
          subtitle="Have the Host scan this back to complete the local Wi-Fi connection."
          value={answerQrToken ?? ''}
          onClose={() => setAnswerQrToken(null)}
        />
      </div>
    );
  }

  // ---------------- JOINED IN-GAME VIEW ----------------
  const isRtcOpen = session.transport === 'webrtc' && rtcStatus === 'open';
  const showDroppedBanner = session.transport === 'webrtc' && rtcStatus !== 'open' && rtcStatus !== 'idle';

  return (
    <div className="stack">
      {/* Connection & Sync Bar */}
      <div className="card-subtle">
        <div className="row-between">
          <div className="row">
            <span className={`pill ${isRtcOpen ? 'pill-success' : 'pill-warn'}`}>
              {isRtcOpen ? 'Wi-Fi Connected' : 'QR-RPC Mode'}
            </span>
            <span className="tiny" style={{ fontFamily: 'ui-monospace, monospace' }}>
              {session.roomId}
            </span>
          </div>
          <div className="row">
            <button type="button" className="btn-sm" onClick={() => setScanSyncOpen(true)}>
              Scan Sync QR
            </button>
            <button type="button" className="btn-sm" onClick={handleLeave}>
              Leave
            </button>
          </div>
        </div>
        <div className="row-wrap" style={{ gap: 6 }}>
          {ownedSeats.map((s) => (
            <span key={s.id} className="pill">
              <span className="seat-dot" style={{ background: s.color }} />
              {s.name}
              {snap ? ` (${s.score})` : ''}
            </span>
          ))}
        </div>
      </div>

      {showDroppedBanner && (
        <div className="alert alert-warn row-between">
          <span>Wi-Fi dropped — use QR backup without losing progress.</span>
          <button type="button" className="btn-sm" onClick={() => switchTransport('qr')}>
            Use QR
          </button>
        </div>
      )}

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

      {/* Optional local round/mode selector when skipping Host->Player sync QRs */}
      {(!snap || snap.phase === 'lobby' || snap.phase === 'mode_select') && (
        <div className="card">
          <div className="row-between">
            <h3>No Sync QR? Set Round Manually</h3>
            <span className="pill">R{activeRound}</span>
          </div>
          <p className="tiny">
            You can wait for the Host to start/sync, or pick the round mode here and show your bet
            QR directly.
          </p>
          <div className="row">
            <label className="field" style={{ flex: '0 0 90px' }}>
              Round
              <input
                type="number"
                min={1}
                max={tokenValues.length}
                value={session.manualRound}
                onChange={(e) =>
                  setSession((prev) => ({
                    ...prev,
                    manualRound: Math.max(1, Number(e.target.value) || 1),
                  }))
                }
              />
            </label>
            <label className="field" style={{ flex: 1 }}>
              Mode
              <select
                value={session.manualMode}
                onChange={(e) =>
                  setSession((prev) => ({
                    ...prev,
                    manualMode: e.target.value as RoundMode,
                  }))
                }
              >
                {(['true_false', 'more_or_less', 'multiple_choice', 'number_line'] as RoundMode[]).map(
                  (m) => (
                    <option key={m} value={m}>
                      {ROUND_MODE_LABELS[m]}
                    </option>
                  ),
                )}
              </select>
            </label>
          </div>
          {session.manualMode === 'number_line' && (
            <div className="grid-2">
              <button
                type="button"
                className={session.manualPhase === 'estimate' ? 'btn-primary' : ''}
                onClick={() => setSession((prev) => ({ ...prev, manualPhase: 'estimate' }))}
              >
                1. Estimate
              </button>
              <button
                type="button"
                className={session.manualPhase === 'bet' ? 'btn-primary' : ''}
                onClick={() => setSession((prev) => ({ ...prev, manualPhase: 'bet' }))}
              >
                2. Bet Slot
              </button>
            </div>
          )}
        </div>
      )}

      {/* ---------------- ESTIMATE INPUT ---------------- */}
      {activePhase === 'estimate' && (
        <div className="card">
          {ownedSeats.length === 1 ? (
            <PlayerEstimateTray
              playerName={ownedSeats[0]!.name}
              initialRaw={
                draftEstimates[ownedSeats[0]!.id]
                  ? String(draftEstimates[ownedSeats[0]!.id]!.value)
                  : ''
              }
              onSubmit={(value, display) => {
                const entry: EstimateEntry = {
                  playerId: ownedSeats[0]!.id,
                  value,
                  display,
                };
                const next = { [entry.playerId]: entry };
                setDraftEstimates(next);
                submitEstimatesBatch(next);
              }}
            />
          ) : (
            <LocalHandoff
              actionLabel={`Pass phone around (${ownedSeats.length} seats):`}
              seats={ownedSeats.map((s) => ({
                id: s.id,
                name: s.name,
                color: s.color,
                done: Boolean(draftEstimates[s.id]),
              }))}
              renderSeat={(seat, onDone) => (
                <PlayerEstimateTray
                  playerName={seat.name}
                  initialRaw={
                    draftEstimates[seat.id] ? String(draftEstimates[seat.id]!.value) : ''
                  }
                  onSubmit={(value, display) => {
                    const next = {
                      ...draftEstimates,
                      [seat.id]: { playerId: seat.id, value, display },
                    };
                    setDraftEstimates(next);
                    onDone();
                    if (ownedSeats.every((s) => Boolean(next[s.id]))) {
                      submitEstimatesBatch(next);
                    }
                  }}
                />
              )}
              onAllDone={() => submitEstimatesBatch(draftEstimates)}
              allDoneLabel={isRtcOpen ? 'Send All Estimates' : 'Show Batched Estimate QR'}
            />
          )}
        </div>
      )}

      {/* ---------------- ESTIMATE REVEAL ---------------- */}
      {activePhase === 'estimate_reveal' && snap?.numberLine && (
        <div className="card">
          <h2>Sorted Number Line</h2>
          <p className="muted">Waiting for Host to open betting...</p>
          <div className="number-line">
            {snap.numberLine.slots.map((slot) => (
              <div key={slot.id} className="nl-slot">
                <span>{slot.label}</span>
                <span className="pill">{slot.id}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ---------------- BET INPUT ---------------- */}
      {activePhase === 'bet' && (
        <div className="card">
          {ownedSeats.length === 1 ? (
            <PlayerBetTray
              playerName={ownedSeats[0]!.name}
              mode={activeMode}
              tokenValues={tokenValues}
              usedTokens={ownedSeats[0]!.usedTokens}
              numberLine={snap?.numberLine ?? null}
              playerCount={snap?.players.length ?? Math.max(2, ownedSeats.length + 1)}
              initialChoice={draftBets[ownedSeats[0]!.id]?.choice ?? ''}
              initialToken={draftBets[ownedSeats[0]!.id]?.token ?? null}
              onSubmit={(choice, token) => {
                const entry: BetEntry = {
                  playerId: ownedSeats[0]!.id,
                  choice,
                  token,
                };
                const next = { [entry.playerId]: entry };
                setDraftBets(next);
                submitBetsBatch(next);
              }}
            />
          ) : (
            <LocalHandoff
              actionLabel={`Pass phone around (${ownedSeats.length} seats):`}
              seats={ownedSeats.map((s) => ({
                id: s.id,
                name: s.name,
                color: s.color,
                done: Boolean(draftBets[s.id]),
              }))}
              renderSeat={(seat, onDone) => {
                const seatObj = ownedSeats.find((s) => s.id === seat.id)!;
                return (
                  <PlayerBetTray
                    playerName={seat.name}
                    mode={activeMode}
                    tokenValues={tokenValues}
                    usedTokens={seatObj.usedTokens}
                    numberLine={snap?.numberLine ?? null}
                    playerCount={snap?.players.length ?? Math.max(2, ownedSeats.length + 1)}
                    initialChoice={draftBets[seat.id]?.choice ?? ''}
                    initialToken={draftBets[seat.id]?.token ?? null}
                    onSubmit={(choice, token) => {
                      const next = {
                        ...draftBets,
                        [seat.id]: { playerId: seat.id, choice, token },
                      };
                      setDraftBets(next);
                      onDone();
                      if (ownedSeats.every((s) => Boolean(next[s.id]))) {
                        submitBetsBatch(next);
                      }
                    }}
                  />
                );
              }}
              onAllDone={() => submitBetsBatch(draftBets)}
              allDoneLabel={isRtcOpen ? 'Send All Bets' : 'Show Batched Bet QR'}
            />
          )}
        </div>
      )}

      {/* Always-available failover QR button after locking in */}
      {lastBatchQr && (submittedKey === currentRoundKey || activePhase === 'bet' || activePhase === 'estimate') && (
        <button
          type="button"
          className="btn-warn btn-block"
          onClick={() => {
            setRpcQrTitle('Re-show Batched QR');
            setRpcQrSubtitle('Show this QR to the Host phone (safe to re-scan if missed).');
            setRpcQrValue(lastBatchQr);
          }}
        >
          Show Last Locked-In QR Again
        </button>
      )}

      {/* ---------------- REVEAL ---------------- */}
      {activePhase === 'reveal' && snap?.reveal && (
        <div className="card">
          <div className="row-between">
            <h2>Round {snap.round} Reveal</h2>
            <span className="pill pill-success">Answer: {snap.reveal.correctAnswer}</span>
          </div>
          <div className="stack">
            {ownedSeats.map((s) => {
              const o = snap.reveal!.outcomes[s.id];
              if (!o) return null;
              return (
                <div
                  key={s.id}
                  className={`player-row ${o.correct ? 'outcome-win' : 'outcome-loss'}`}
                >
                  <div>
                    <strong>{s.name}</strong>
                    <div className="tiny">
                      {o.choice} · Token {o.token} {o.overridden ? '· 🤝 Override' : ''}
                    </div>
                  </div>
                  <span className={`pill ${o.correct ? 'pill-success' : 'pill-danger'}`}>
                    {o.correct ? `KEEP +${o.token}` : `DISCARD ${o.token}`}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ---------------- FINISHED ---------------- */}
      {activePhase === 'finished' && snap && (
        <div className="card">
          <h2>🏆 Final Standings</h2>
          <div className="stack">
            {[...snap.players]
              .sort((a, b) => b.score - a.score)
              .map((p, idx) => (
                <div key={p.id} className={`player-row ${idx === 0 ? 'outcome-win' : ''}`}>
                  <span className="row">
                    <strong>#{idx + 1}</strong>
                    <span className="seat-dot" style={{ background: p.color }} />
                    <strong>{p.name}</strong>
                  </span>
                  <strong>{p.score} pts</strong>
                </div>
              ))}
          </div>
          <button type="button" className="btn-primary btn-block" onClick={handleLeave}>
            Back to Home
          </button>
        </div>
      )}

      {/* Quick local round advance when skipping Host->Player sync QRs */}
      {!snap && session.joined && (
        <button
          type="button"
          className="btn-sm"
          onClick={() =>
            setSession((prev) => {
              const nextUsed = { ...prev.localUsedTokens };
              if (prev.pendingBetTokens && prev.pendingBetTokens.round === prev.manualRound) {
                for (const [pid, tok] of Object.entries(prev.pendingBetTokens.byPlayerId)) {
                  const list = nextUsed[pid] ?? [];
                  if (!list.includes(tok)) nextUsed[pid] = [...list, tok];
                }
              }
              return {
                ...prev,
                localUsedTokens: nextUsed,
                pendingBetTokens: undefined,
                manualRound: prev.manualRound + 1,
                manualPhase: prev.manualMode === 'number_line' ? 'estimate' : 'bet',
              };
            })
          }
        >
          Advance Local Round Counter (→ R{session.manualRound + 1})
        </button>
      )}

      {/* ---------------- MODALS ---------------- */}
      <QrDisplayModal
        open={Boolean(rpcQrValue)}
        title={rpcQrTitle}
        subtitle={rpcQrSubtitle}
        value={rpcQrValue ?? ''}
        onClose={() => setRpcQrValue(null)}
      />

      <QrScanModal
        open={scanSyncOpen}
        title="Scan Host Sync QR"
        subtitle="Syncs current round, scores, used tokens, and Number Line slots."
        onScan={handleScanHostSync}
        onClose={() => setScanSyncOpen(false)}
      />

      <QrScanModal
        open={scanOfferOpen}
        title="Scan Host WebRTC Offer QR (1/2)"
        onScan={handleScanOfferQr}
        onClose={() => setScanOfferOpen(false)}
      />

      <QrDisplayModal
        open={Boolean(answerQrToken)}
        title="Show Answer QR to Host (2/2)"
        value={answerQrToken ?? ''}
        onClose={() => setAnswerQrToken(null)}
      />
    </div>
  );
}
