import { useEffect, useRef, useState } from 'react';
import { formatChoiceLabel, normalizeColor } from '../engine/helpers';
import { hasOwn } from '../engine/types';
import { loadUserPreferences, saveUserPreferences } from '../protocol/preferences';
import { extractOfferPayload } from '../protocol/qrLink';
import type { PlayerSession } from '../protocol/storage';
import type { QrPayload } from '../session/deps';
import { usePlayerController } from '../session/hooks';
import { PlayerBetTray, PlayerEstimateTray } from './PlayerTray';
import { QrDisplayModal, QrScanModal } from './QrModal';
import { PlayerConnectionBar } from './player/PlayerConnectionBar';
import { PlayerLobby } from './player/PlayerLobby';
import { PlayerManualRoundCard } from './player/PlayerManualRoundCard';
import { PlayerRevealCard } from './player/PlayerRevealCard';
import { AlertBanner } from './shared/AlertBanner';
import { NumberLineBoard } from './shared/NumberLineBoard';
import { PlayerProfileEditor } from './shared/PlayerProfileEditor';
import { SeatInputSection } from './shared/SeatInputSection';
import { StandingsCard } from './shared/StandingsCard';
import { WakeLockConfirmAlert } from './shared/WakeLockConfirmAlert';
import { useWakeLock } from './shared/useWakeLock';

export interface IncomingPlayerInvite {
  id: number;
  kind: 'offer' | 'rpc';
  token: string;
  roomId?: string;
}

interface PlayerViewProps {
  initialSession: PlayerSession;
  incomingInvite?: IncomingPlayerInvite | null;
  onInviteConsumed?: () => void;
  onRoomIdChange?: (roomId: string) => void;
  onOpenDiagnostics?: () => void;
  onExit: () => void;
}

export function PlayerView({
  initialSession,
  incomingInvite = null,
  onInviteConsumed,
  onRoomIdChange,
  onOpenDiagnostics,
  onExit,
}: PlayerViewProps) {
  const { controller, view } = usePlayerController(initialSession);
  const {
    session,
    ownedSeats,
    takenOverAll,
    activeRound,
    activeMode,
    activePhase,
    currentRoundKey,
    tokenValues,
    isRtcOpen,
    needsReconnect,
    lastBatchQr,
    lastProfileQr,
    draftEstimates,
    draftBets,
  } = view;

  const [scanSyncOpen, setScanSyncOpen] = useState(false);
  const [scanOfferOpen, setScanOfferOpen] = useState(false);
  const [joining, setJoining] = useState(false);
  const [editingProfiles, setEditingProfiles] = useState(false);
  const [editingSeatId, setEditingSeatId] = useState<string | null>(null);
  const [confirmDisableWakeLock, setConfirmDisableWakeLock] = useState(false);
  const [rpcQrModal, setRpcQrModal] = useState<QrPayload | null>(null);
  const lastHandledInviteIdRef = useRef<number | null>(null);
  const prevRtcOpenRef = useRef(false);
  const restoredWakeLockRef = useRef(false);
  const wakeLock = useWakeLock(session.joined);

  // Restore saved Keep Awake preference for joined sessions (incl. Offline QR reloads)
  useEffect(() => {
    if (!session.joined) {
      restoredWakeLockRef.current = false;
      return;
    }
    if (!wakeLock.supported || restoredWakeLockRef.current) return;
    restoredWakeLockRef.current = true;
    if (loadUserPreferences().wakeLockEnabled) {
      wakeLock.setEnabled(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.joined, wakeLock.supported, wakeLock.setEnabled]);

  useEffect(() => {
    const activeRtc = session.joined && isRtcOpen;
    const becameOpen = activeRtc && !prevRtcOpenRef.current;
    prevRtcOpenRef.current = activeRtc;
    if (becameOpen && wakeLock.supported) {
      wakeLock.setEnabled(true);
    }
    if (!activeRtc) {
      setConfirmDisableWakeLock(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.joined, isRtcOpen, wakeLock.supported, wakeLock.setEnabled]);

  const handleToggleWakeLock = () => {
    if (wakeLock.enabled && isRtcOpen) {
      setConfirmDisableWakeLock(true);
      return;
    }
    setConfirmDisableWakeLock(false);
    const nextEnabled = !wakeLock.enabled;
    saveUserPreferences({ wakeLockEnabled: nextEnabled });
    wakeLock.setEnabled(nextEnabled);
  };

  useEffect(() => {
    onRoomIdChange?.(session.roomId);
  }, [session.roomId, onRoomIdChange]);

  // Auto-close Return QR modal as soon as Live Wi-Fi upgrades successfully
  useEffect(() => {
    if (isRtcOpen && rpcQrModal?.kind === 'join_return') {
      setRpcQrModal(null);
    }
  }, [isRtcOpen, rpcQrModal]);

  useEffect(() => {
    if (!incomingInvite) return;
    if (lastHandledInviteIdRef.current === incomingInvite.id) return;
    lastHandledInviteIdRef.current = incomingInvite.id;

    const currentSession = controller.getViewSnapshot().session;
    if (incomingInvite.kind === 'offer') {
      // Never auto-accept Offer hashes (blocks zero-click disconnect/authToken exfiltration & StrictMode abort)
      controller.setPendingOffer({
        token: incomingInvite.token,
        roomId: incomingInvite.roomId,
      });
    } else if (!currentSession.joined) {
      const err = controller.ingestHostSyncQr(incomingInvite.token);
      if (err) controller.flashError(err);
    } else {
      // Joined player: require one-tap confirmation before applying unauthenticated Sync hash
      const err = controller.stagePendingSync(incomingInvite.token);
      if (err) controller.flashError(err);
    }
    onInviteConsumed?.();
  }, [incomingInvite, controller, onInviteConsumed]);

  const handleLeave = () => {
    controller.leaveAndClear();
    onExit();
  };

  const openWebRtcScanner = () => {
    setScanOfferOpen(true);
  };

  const snap = session.snapshot;
  const showWaitingCard =
    session.joined && snap?.phase === 'lobby' && !session.manualOverrideActive;
  const showManualControls =
    !isRtcOpen &&
    !takenOverAll &&
    activePhase !== 'lobby' &&
    activePhase !== 'finished' &&
    activePhase !== 'reveal' &&
    activePhase !== 'estimate_reveal';

  return (
    <div className="stack">
      {!session.joined ? (
        <PlayerLobby
          roomId={session.roomId}
          seats={session.seats}
          joining={joining}
          pendingOfferRoomId={
            view.pendingOffer ? view.pendingOffer.roomId ?? session.roomId : null
          }
          onJoinTable={() => {
            if (!view.pendingOffer && !session.roomId.trim()) {
              setScanOfferOpen(true);
              return;
            }
            setJoining(true);
            void controller
              .joinUnified()
              .then((qr) => {
                if (qr) setRpcQrModal(qr);
              })
              .finally(() => setJoining(false));
          }}
          onJoinOfflineOnly={() => {
            const qr = controller.joinViaQr();
            if (qr) setRpcQrModal(qr);
          }}
          bannerSlot={
            <AlertBanner
              banner={view.banner}
              onDismiss={() => controller.dismissBanner()}
              onOpenDiagnostics={onOpenDiagnostics}
            />
          }
          onBack={handleLeave}
          onChangeRoomId={(id) => controller.setRoomId(id)}
          onScanJoinQr={() => setScanOfferOpen(true)}
          onAddSeat={() => controller.addSeatDraft()}
          onUpdateSeat={(idx, patch) => controller.updateSeatDraft(idx, patch)}
          onRemoveSeat={(idx) => controller.removeSeatDraft(idx)}
        />
      ) : (
        <>
          <PlayerConnectionBar
            roomId={session.roomId}
            gameNumber={snap?.gameNumber ?? 1}
            isRtcOpen={isRtcOpen}
            hasSnapshot={Boolean(snap)}
            ownedSeats={ownedSeats}
            wakeLock={{ ...wakeLock, toggle: handleToggleWakeLock }}
            onEditProfile={
              ownedSeats.length > 0 && !takenOverAll
                ? () => {
                    setEditingSeatId(null);
                    setEditingProfiles((v) => !v);
                  }
                : undefined
            }
            onConnectWifi={!needsReconnect ? openWebRtcScanner : undefined}
            onScanSync={() => setScanSyncOpen(true)}
            onLeave={handleLeave}
          />

          {confirmDisableWakeLock && wakeLock.enabled && isRtcOpen && (
            <WakeLockConfirmAlert
              message="Turning off Keep Awake lets your phone lock, which usually drops Live Wi-Fi."
              onKeepOn={() => setConfirmDisableWakeLock(false)}
              onDisableAnyway={() => {
                saveUserPreferences({ wakeLockEnabled: false });
                wakeLock.setEnabled(false);
                setConfirmDisableWakeLock(false);
              }}
            />
          )}

          {editingProfiles && ownedSeats.length > 0 && (() => {
            const activeSeat =
              ownedSeats.length === 1
                ? ownedSeats[0]!
                : ownedSeats.find((s) => s.id === editingSeatId) ?? null;
            const closePanel = () => {
              setEditingSeatId(null);
              setEditingProfiles(false);
            };
            return (
              <div className="card stack">
                <div className="row-between">
                  <h3>Edit Name &amp; Color</h3>
                  <button type="button" className="btn-sm" onClick={closePanel}>
                    Done
                  </button>
                </div>
                {activeSeat ? (() => {
                  const otherPlayers = (snap?.players ?? []).filter((p) => p.id !== activeSeat.id);
                  const disabledColors = otherPlayers.map((p) => p.color);
                  const disabledOwners = Object.fromEntries(
                    otherPlayers.map((p) => [normalizeColor(p.color), p.name]),
                  );
                  return (
                    <PlayerProfileEditor
                      key={`${activeSeat.id}:${activeSeat.name}:${activeSeat.color}`}
                      title={ownedSeats.length > 1 ? activeSeat.name : undefined}
                      initialName={activeSeat.name}
                      initialColor={activeSeat.color}
                      disabledColors={disabledColors}
                      disabledOwners={disabledOwners}
                      onSave={(patch) => {
                        const nextUpdates = ownedSeats.map((s) =>
                          s.id === activeSeat.id
                            ? { id: s.id, name: patch.name, color: patch.color }
                            : { id: s.id, name: s.name, color: s.color },
                        );
                        const res = controller.updateOwnedProfiles(nextUpdates);
                        if (res.error) return res.error;
                        if (res.qr) setRpcQrModal(res.qr);
                        return null;
                      }}
                      onCancel={() => {
                        if (ownedSeats.length === 1) closePanel();
                        else setEditingSeatId(null);
                      }}
                    />
                  );
                })() : (
                  <div className="stack">
                    <span className="tiny">Pick one seat to edit at a time:</span>
                    {ownedSeats.map((seat) => (
                      <div key={seat.id} className="player-row">
                        <div className="row">
                          <span className="seat-dot" style={{ background: seat.color }} />
                          <strong>{seat.name}</strong>
                        </div>
                        <button
                          type="button"
                          className="btn-sm"
                          aria-label={`Edit ${seat.name}`}
                          onClick={() => setEditingSeatId(seat.id)}
                        >
                          Edit
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })()}

          {needsReconnect && (
            <div className="alert alert-warn stack">
              <span>
                {view.rtcStatus === 'idle'
                  ? 'Live Wi-Fi paused after reload. 1. Ask the Host to tap Reconnect. 2. Tap Reconnect Wi-Fi below to scan their QR.'
                  : 'Live Wi-Fi dropped (often from phone screen lock). 1. Ask the Host to tap Reconnect. 2. Tap Reconnect Wi-Fi below to scan their QR.'}
              </span>
              <div className="grid-2">
                <button type="button" className="btn-sm btn-primary" onClick={openWebRtcScanner}>
                  Reconnect Wi-Fi
                </button>
                <button
                  type="button"
                  className="btn-sm"
                  onClick={() => controller.switchTransport('qr')}
                >
                  Use Offline QR
                </button>
              </div>
            </div>
          )}

          <AlertBanner
            banner={view.banner}
            onDismiss={() => controller.dismissBanner()}
            onOpenDiagnostics={onOpenDiagnostics}
          />

          {view.pendingOffer && (
            <div className="card" role="region" aria-label="Incoming Wi-Fi Offer">
              <h3>
                Wi-Fi Pairing Offer for Room {view.pendingOffer.roomId ?? session.roomId}
              </h3>
              <p className="muted">
                {isRtcOpen
                  ? 'You are already connected over Wi-Fi. Accepting drops the current connection and pairs with the new offer (only accept offers from your Host).'
                  : 'Tap below to generate an Answer QR for the Host to scan (only accept offers from your Host).'}
              </p>
              <div className="grid-2">
                <button
                  type="button"
                  onClick={() => controller.setPendingOffer(null)}
                >
                  Dismiss
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => {
                    void controller.acceptPendingOffer();
                  }}
                >
                  Accept Offer &amp; Pair
                </button>
              </div>
            </div>
          )}

          {view.pendingSync && (
            <div className="card" role="region" aria-label="Incoming Sync Link">
              <h3>
                Sync Link for Room {view.pendingSync.snapshot.roomId}
              </h3>
              <p className="muted">
                Round {view.pendingSync.snapshot.round || 'Lobby'} ·{' '}
                {view.pendingSync.snapshot.phase.replace('_', ' ')} (rev{' '}
                {view.pendingSync.snapshot.rev}). Sync links are unauthenticated — only apply if
                scanned from your Host.
              </p>
              <div className="grid-2">
                <button
                  type="button"
                  onClick={() => controller.clearPendingSync()}
                >
                  Dismiss
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => {
                    controller.applyPendingSync();
                  }}
                >
                  Apply Sync Link
                </button>
              </div>
            </div>
          )}

          {takenOverAll ? (
            <div className="card">
              <h2>Seat(s) Moved to Host Phone</h2>
              <p className="muted">
                The Host took over your seat(s) with your score and used tokens intact. You can keep
                watching or leave this session.
              </p>
              <button type="button" className="btn-block" onClick={handleLeave}>
                Back to Home
              </button>
            </div>
          ) : (
            <>
              {showManualControls && (
                <PlayerManualRoundCard
                  round={activeRound}
                  maxRounds={tokenValues.length}
                  mode={activeMode}
                  phase={session.manualPhase}
                  onChangeRound={(r) => controller.setManualConfig({ manualRound: r })}
                  onChangeMode={(m) => controller.setManualConfig({ manualMode: m })}
                  onChangePhase={(p) => controller.setManualConfig({ manualPhase: p })}
                  onAdvanceRound={() => controller.advanceManualRound()}
                />
              )}

              {activePhase === 'estimate' && !showWaitingCard && (
                <SeatInputSection
                  handoffKey={currentRoundKey}
                  seats={ownedSeats.map((s) => ({
                    id: s.id,
                    name: s.name,
                    color: s.color,
                    done: Boolean(draftEstimates[s.id]),
                  }))}
                  actionLabel={`Pass phone around (${ownedSeats.length} seats):`}
                  renderSingle={(seat) => (
                    <PlayerEstimateTray
                      playerName={seat.name}
                      isLocked={Boolean(draftEstimates[seat.id])}
                      autoHideOnLock
                      initialRaw={
                        draftEstimates[seat.id] ? String(draftEstimates[seat.id]!.value) : ''
                      }
                      onSubmit={(value, display) => {
                        const qr = controller.recordEstimate({ playerId: seat.id, value, display });
                        if (qr) setRpcQrModal(qr);
                      }}
                    />
                  )}
                  renderMulti={(seat, onDone) => (
                    <PlayerEstimateTray
                      playerName={seat.name}
                      isLocked={Boolean(draftEstimates[seat.id])}
                      autoHideOnLock={false}
                      initialRaw={
                        draftEstimates[seat.id] ? String(draftEstimates[seat.id]!.value) : ''
                      }
                      onSubmit={(value, display) => {
                        const qr = controller.recordEstimate({ playerId: seat.id, value, display });
                        onDone();
                        if (qr) setRpcQrModal(qr);
                      }}
                    />
                  )}
                  onAllDone={() => {
                    const qr = controller.submitEstimatesBatch();
                    if (qr) setRpcQrModal(qr);
                  }}
                  allDoneLabel={isRtcOpen ? 'Send All Estimates' : 'Show Batched Estimate QR'}
                />
              )}

              {activePhase === 'estimate_reveal' && snap?.numberLine && (
                <div className="card">
                  <h2>Sorted Number Line</h2>
                  <p className="muted">Waiting for Host to open betting...</p>
                  <NumberLineBoard numberLine={snap.numberLine} players={snap.players} />
                </div>
              )}

              {activePhase === 'bet' && !showWaitingCard && (() => {
                const lockedRows =
                  snap?.lockedChoices &&
                  snap.phase === 'bet' &&
                  snap.round === activeRound &&
                  (!snap.mode || snap.mode === activeMode)
                    ? snap.players.filter((p) => hasOwn(snap.lockedChoices!, p.id))
                    : [];
                return (
                <>
                  {lockedRows.length > 0 && (
                    <div className="card-subtle stack">
                      <span className="tiny" style={{ fontWeight: 700 }}>
                        Table picks (token values hidden)
                      </span>
                      <div className="row-wrap" style={{ gap: 6 }}>
                        {lockedRows.map((p) => (
                          <span key={p.id} className="pill">
                            <span className="seat-dot" style={{ background: p.color }} />
                            {p.name}:{' '}
                            {formatChoiceLabel(
                              activeMode,
                              snap!.lockedChoices![p.id]!,
                              snap!.numberLine,
                            )}{' '}
                            · 🔒
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                  <SeatInputSection
                    handoffKey={currentRoundKey}
                    seats={ownedSeats.map((s) => ({
                      id: s.id,
                      name: s.name,
                      color: s.color,
                      done: Boolean(draftBets[s.id]),
                    }))}
                    actionLabel={`Pass phone around (${ownedSeats.length} seats):`}
                    renderSingle={(seat) => {
                      const seatObj = ownedSeats.find((s) => s.id === seat.id)!;
                      return (
                        <PlayerBetTray
                          playerName={seat.name}
                          mode={activeMode}
                          tokenValues={tokenValues}
                          usedTokens={seatObj.usedTokens}
                          numberLine={snap?.numberLine ?? null}
                          playerCount={snap?.players.length ?? Math.max(2, ownedSeats.length + 1)}
                          isLocked={Boolean(draftBets[seat.id])}
                          autoHideOnLock
                          initialChoice={draftBets[seat.id]?.choice ?? ''}
                          initialToken={draftBets[seat.id]?.token ?? seatObj.pendingToken ?? null}
                          onSubmit={(choice, token) => {
                            const qr = controller.recordBet({ playerId: seat.id, choice, token });
                            if (qr) setRpcQrModal(qr);
                          }}
                        />
                      );
                    }}
                    renderMulti={(seat, onDone) => {
                      const seatObj = ownedSeats.find((s) => s.id === seat.id)!;
                      return (
                        <PlayerBetTray
                          playerName={seat.name}
                          mode={activeMode}
                          tokenValues={tokenValues}
                          usedTokens={seatObj.usedTokens}
                          numberLine={snap?.numberLine ?? null}
                          playerCount={snap?.players.length ?? Math.max(2, ownedSeats.length + 1)}
                          isLocked={Boolean(draftBets[seat.id])}
                          autoHideOnLock={false}
                          initialChoice={draftBets[seat.id]?.choice ?? ''}
                          initialToken={draftBets[seat.id]?.token ?? seatObj.pendingToken ?? null}
                          onSubmit={(choice, token) => {
                            const qr = controller.recordBet({ playerId: seat.id, choice, token });
                            onDone();
                            if (qr) setRpcQrModal(qr);
                          }}
                        />
                      );
                    }}
                    onAllDone={() => {
                      const qr = controller.submitBetsBatch();
                      if (qr) setRpcQrModal(qr);
                    }}
                    allDoneLabel={isRtcOpen ? 'Send All Bets' : 'Show Batched Bet QR'}
                  />
                </>
                );
              })()}

              {lastBatchQr && (
                <button type="button" className="btn-warn btn-block" onClick={() => setRpcQrModal(lastBatchQr)}>
                  Show Last Locked-In QR Again
                </button>
              )}
              {lastProfileQr && (
                <button type="button" className="btn-sm btn-block" onClick={() => setRpcQrModal(lastProfileQr)}>
                  Show Last Profile Update QR Again
                </button>
              )}

              {activePhase === 'reveal' && snap && (
                <PlayerRevealCard snapshot={snap} ownedSeats={ownedSeats} />
              )}

              {showWaitingCard && (
                <div className="card">
                  <h2>Back in Table Lobby</h2>
                  <p className="muted">
                    Waiting for the Host to start Game {snap?.gameNumber ?? 1}...{' '}
                    {isRtcOpen
                      ? 'Your Live Wi-Fi connection stays active.'
                      : 'Scan the Host Sync QR once Game ' + (snap?.gameNumber ?? 1) + ' starts.'}
                  </p>
                </div>
              )}

              {activePhase === 'finished' && snap && (
                <div className="stack">
                  <StandingsCard
                    standings={[...snap.players].sort((a, b) => b.score - a.score)}
                    actionLabel="Scan Next Game Sync QR"
                    onAction={() => setScanSyncOpen(true)}
                  >
                    <p className="muted" style={{ textAlign: 'center' }}>
                      Stay connected — waiting for the Host to start the next game or return to the
                      Table Lobby.
                    </p>
                  </StandingsCard>
                  <button type="button" className="btn-sm btn-danger btn-block" onClick={handleLeave}>
                    Leave Table
                  </button>
                </div>
              )}
            </>
          )}
        </>
      )}

      {/* Single shared modal block */}
      <QrDisplayModal
        open={Boolean(rpcQrModal)}
        title={rpcQrModal?.title ?? ''}
        subtitle={rpcQrModal?.subtitle}
        value={rpcQrModal?.value ?? ''}
        onClose={() => setRpcQrModal(null)}
      />

      <QrScanModal
        open={scanSyncOpen}
        title="Scan Host Sync QR"
        subtitle="Syncs current round, scores, used tokens, and Number Line slots — or upgrades to Live Wi-Fi if you scan a Join QR."
        onScan={async (raw) => {
          if (extractOfferPayload(raw)) {
            const err = await controller.acceptOfferQr(raw);
            if (!err) setScanSyncOpen(false);
            return err;
          }
          const err = controller.ingestHostSyncQr(raw);
          if (!err) setScanSyncOpen(false);
          return err;
        }}
        onClose={() => setScanSyncOpen(false)}
      />

      <QrScanModal
        open={scanOfferOpen}
        title="Scan Host Join QR"
        subtitle="Point at the Join QR displayed on the Host or Table Display screen."
        onScan={async (raw) => {
          const current = controller.getViewSnapshot().session;
          if (!current.joined) {
            const trimmed = raw.trim();
            // Accept either an Offer URL/W1: or a Sync/Room URL/E1:
            if (trimmed.includes('#e=') || trimmed.startsWith('E1:')) {
              const err = controller.ingestHostSyncQr(raw);
              if (!err) setScanOfferOpen(false);
              return err;
            }
            const extracted = extractOfferPayload(raw);
            if (!extracted) {
              return 'Expected a Host Join QR (W1:/#r=...&w=...) or Room Sync QR (E1:/#e=...).';
            }
            controller.setPendingOffer(extracted);
            setScanOfferOpen(false);
            return null;
          }
          const err = await controller.acceptOfferQr(raw);
          if (!err) setScanOfferOpen(false);
          return err;
        }}
        onClose={() => setScanOfferOpen(false)}
      />

      <QrDisplayModal
        open={Boolean(view.answerQrToken)}
        title="Show Answer QR to Host (2/2)"
        subtitle="Have the Host scan this back to complete the local Wi-Fi connection."
        value={view.answerQrToken ?? ''}
        onClose={() => controller.clearAnswerQr()}
      />
    </div>
  );
}
