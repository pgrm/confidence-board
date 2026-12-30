import { useEffect, useRef, useState } from 'react';
import { formatChoiceLabel } from '../engine/helpers';
import { parseSmartNumber } from '../engine/numberParser';
import {
  ROUND_MODE_LABELS,
  type RoomState,
  type RoundMode,
} from '../engine/types';
import { loadUserPreferences, saveUserPreferences } from '../protocol/preferences';
import { useHostController } from '../session/hooks';
import { PlayerBetTray, PlayerEstimateTray } from './PlayerTray';
import { QrDisplayModal, QrScanModal } from './QrModal';
import { HostDisconnectBanner } from './host/HostDisconnectBanner';
import { HostHeader } from './host/HostHeader';
import { HostLobby } from './host/HostLobby';
import { HostLockChecklist } from './host/HostLockChecklist';
import { HostRevealBoard } from './host/HostRevealBoard';
import { HostSeatsDrawer } from './host/HostSeatsDrawer';
import { TableLeaderboardCard } from './host/TableLeaderboardCard';
import { TableScoreboard } from './host/TableScoreboard';
import { AlertBanner } from './shared/AlertBanner';
import { ModeChoiceGrid } from './shared/ModeChoiceGrid';
import { NumberLineBoard } from './shared/NumberLineBoard';
import { SeatInputSection } from './shared/SeatInputSection';
import { StandingsCard } from './shared/StandingsCard';
import { WakeLockConfirmAlert } from './shared/WakeLockConfirmAlert';
import { useWakeLock } from './shared/useWakeLock';

interface HostViewProps {
  initialState: RoomState;
  onOpenDiagnostics?: () => void;
  onExit: () => void;
}

export function HostView({ initialState, onOpenDiagnostics, onExit }: HostViewProps) {
  const { controller, view } = useHostController(initialState);
  const { state, hostLocalPlayers, readerPlayer, lockedCount, allPlayersLocked, sortedStandings } =
    view;
  const displayOnly = Boolean(state.displayOnly);
  const wakeLock = useWakeLock(true);

  const [scanRpcOpen, setScanRpcOpen] = useState(false);
  const [syncQr, setSyncQr] = useState<{ title: string; subtitle?: string; value: string } | null>(
    null,
  );
  const [enlargedJoinOpen, setEnlargedJoinOpen] = useState(false);
  const [midGameRepairOpen, setMidGameRepairOpen] = useState(false);
  const [reconnectTargetLabel, setReconnectTargetLabel] = useState<string | null>(null);
  const [confirmEndTable, setConfirmEndTable] = useState(false);
  const [confirmDisableWakeLock, setConfirmDisableWakeLock] = useState(false);
  const [seatsDrawerOpen, setSeatsDrawerOpen] = useState(false);
  const [correctAnswerInput, setCorrectAnswerInput] = useState('');
  const [correctNumberRaw, setCorrectNumberRaw] = useState('');
  const [confirmEmptyReveal, setConfirmEmptyReveal] = useState(false);
  const prevHasLiveWebRtcRef = useRef(false);

  const hasLiveWebRtc = Object.values(state.devices).some(
    (d) => !d.isHost && d.transport === 'webrtc' && d.connected,
  );

  // Restore saved Wake Lock preference on Table Display Only mode
  useEffect(() => {
    if (!wakeLock.supported || !displayOnly) return;
    if (loadUserPreferences().wakeLockEnabled) {
      wakeLock.setEnabled(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Auto-enable Wake Lock whenever a Live Wi-Fi WebRTC peer connects
  useEffect(() => {
    const becameLive = hasLiveWebRtc && !prevHasLiveWebRtcRef.current;
    prevHasLiveWebRtcRef.current = hasLiveWebRtc;
    if (becameLive && wakeLock.supported) {
      wakeLock.setEnabled(true);
    }
    if (!hasLiveWebRtc) {
      setConfirmDisableWakeLock(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasLiveWebRtc, wakeLock.supported, wakeLock.setEnabled]);

  // Auto-prepare the single unified Lobby Join QR whenever entering Lobby
  useEffect(() => {
    if (state.phase === 'lobby') {
      void controller.prepareLobbyJoinQr();
    }
  }, [state.phase, controller]);

  // Reset answer draft fields cleanly on every round/phase change
  useEffect(() => {
    setCorrectAnswerInput('');
    setCorrectNumberRaw('');
    setConfirmEmptyReveal(false);
    setConfirmEndTable(false);
  }, [state.round, state.phase, state.activeRound.mode]);

  const handleToggleWakeLock = () => {
    if (wakeLock.enabled && hasLiveWebRtc) {
      setConfirmDisableWakeLock(true);
      return;
    }
    setConfirmDisableWakeLock(false);
    const nextEnabled = !wakeLock.enabled;
    saveUserPreferences({ wakeLockEnabled: nextEnabled });
    wakeLock.setEnabled(nextEnabled);
  };

  const offlinePlayerIds = new Set(
    view.disconnectedDevices.flatMap((d) => d.playerIds),
  );

  const openGuidedReconnect = (targetLabel?: string) => {
    setSeatsDrawerOpen(false);
    setReconnectTargetLabel(targetLabel ?? null);
    setMidGameRepairOpen(true);
    if (state.phase === 'lobby' && view.lobbyJoinQr.hasWebRtcOffer) {
      return;
    }
    void controller.startWebRtcPairing();
  };

  const handleEditPlayerProfile = (
    playerId: string,
    patch: { name: string; color: string },
  ): string | null => {
    const err = controller.updatePlayerProfile(playerId, patch);
    if (!err && !displayOnly && hostLocalPlayers[0]?.id === playerId) {
      saveUserPreferences({ hostName: patch.name, hostColor: patch.color });
    }
    return err;
  };

  const openSyncQr = (title = 'Table State-Sync QR', subtitle?: string) => {
    setSyncQr({ title, subtitle, value: controller.encodeSyncQr() });
  };

  const handleStartReveal = (allowEmpty = false) => {
    const ok = controller.revealWithAnswer({
      answer: correctAnswerInput,
      rawNumber: correctNumberRaw,
      allowEmpty,
    });
    if (ok) setConfirmEmptyReveal(false);
  };

  const roundKey = `${state.round}:${state.activeRound.mode ?? 'none'}:${state.phase}`;
  const betCount = Object.keys(state.activeRound.bets).length;
  const answerReady =
    state.activeRound.mode === 'number_line'
      ? Boolean(parseSmartNumber(correctNumberRaw))
      : Boolean(correctAnswerInput);

  const isActiveRoundPhase =
    state.phase === 'mode_select' ||
    state.phase === 'estimate' ||
    state.phase === 'estimate_reveal' ||
    state.phase === 'bet' ||
    state.phase === 'reveal';

  const wrapTableBoard = (content: React.ReactNode) => {
    if (!displayOnly || !isActiveRoundPhase) return content;
    return (
      <div className="table-board-grid">
        <div className="stack">{content}</div>
        <TableScoreboard state={state} readerPlayerId={readerPlayer?.id ?? null} />
      </div>
    );
  };

  return (
    <div className="stack">
      <HostHeader
        roomId={state.roomId}
        gameNumber={state.gameNumber || 1}
        hasCompletedGames={state.completedGames.length > 0}
        round={state.round}
        totalRounds={state.config.totalRounds}
        phase={state.phase}
        readerPlayer={readerPlayer}
        displayOnly={displayOnly}
        disconnectedCount={view.disconnectedDevices.length}
        wakeLock={{ ...wakeLock, toggle: handleToggleWakeLock }}
        onToggleDrawer={() => setSeatsDrawerOpen((v) => !v)}
      />

      {confirmDisableWakeLock && wakeLock.enabled && hasLiveWebRtc && (
        <WakeLockConfirmAlert
          message="Turning off Keep Awake lets this device lock, which disconnects connected Live Wi-Fi players."
          onKeepOn={() => setConfirmDisableWakeLock(false)}
          onDisableAnyway={() => {
            saveUserPreferences({ wakeLockEnabled: false });
            wakeLock.setEnabled(false);
            setConfirmDisableWakeLock(false);
          }}
        />
      )}

      <HostDisconnectBanner
        disconnectedDevices={view.disconnectedDevices}
        onReconnect={(dev) => openGuidedReconnect(dev.names)}
        onSwitchToQr={(deviceId) => controller.setDeviceTransport(deviceId, 'qr')}
        onScanQr={() => setScanRpcOpen(true)}
      />

      <AlertBanner
        banner={view.banner}
        onDismiss={() => controller.dismissBanner()}
        onOpenDiagnostics={onOpenDiagnostics}
      />

      {seatsDrawerOpen && (
        <HostSeatsDrawer
          state={state}
          onClose={() => setSeatsDrawerOpen(false)}
          onSetDeviceTransport={(id, t) => controller.setDeviceTransport(id, t)}
          onTakeOverPlayer={(id) => controller.takeOverPlayer(id)}
          onRemoveLocalPlayer={(id) => controller.removeLocalPlayer(id)}
          onAddLocalPlayer={(name, color) => controller.addLocalPlayer(name, color)}
          onEditPlayer={handleEditPlayerProfile}
          onPairWebRtc={(label) => openGuidedReconnect(label)}
          onShowSyncQr={() => openSyncQr('State-Sync QR')}
          onResetGame={() => {
            controller.resetAndClear();
            onExit();
          }}
        />
      )}

      {state.phase === 'lobby' && (
        <HostLobby
          state={state}
          joinQr={view.lobbyJoinQr}
          onRefreshJoinQr={() => void controller.prepareLobbyJoinQr(true)}
          onEnlargeJoinQr={() => setEnlargedJoinOpen(true)}
          onScanReturnQr={() => setScanRpcOpen(true)}
          onShowSyncQr={() =>
            openSyncQr(
              'Table Sync / Room QR',
              'Scan with a phone camera to open the app with this Table Code pre-filled, or scan in-app.',
            )
          }
          onAddLocalPlayer={(name, color) => controller.addLocalPlayer(name, color)}
          onEditPlayer={handleEditPlayerProfile}
          onReconnectDevice={(label) => openGuidedReconnect(label)}
          onRemovePlayer={(id) => controller.removePlayerInLobby(id)}
          onApplyTokens={(csv) => {
            const ok = controller.updateTokensFromText(csv);
            if (ok) {
              const latest = controller.getViewSnapshot().state.config;
              saveUserPreferences({
                tokenValues: latest.tokenValues,
                totalRounds: latest.totalRounds,
              });
            }
            return ok;
          }}
          onStartGame={() => controller.startGame()}
          onOpenDiagnostics={onOpenDiagnostics}
        />
      )}

      {state.phase === 'mode_select' &&
        wrapTableBoard(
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
                    onClick={() => controller.selectMode(mode)}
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
          </div>,
        )}

      {state.phase === 'estimate' &&
        wrapTableBoard(
          <>
            <div className="card">
              <HostLockChecklist
                title="Number Line — Estimates"
                subtitle="Secret numeric estimates stay hidden until everyone locks in."
                players={state.players}
                lockedCount={lockedCount}
                allPlayersLocked={allPlayersLocked}
                isLocked={(pid) =>
                  Object.prototype.hasOwnProperty.call(state.activeRound.estimates, pid)
                }
                offlinePlayerIds={offlinePlayerIds}
                onReconnectPlayer={(p) => openGuidedReconnect(p.name)}
              />
              <div className="grid-2">
                <button type="button" onClick={() => setScanRpcOpen(true)}>
                  📷 Scan Player QR
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={lockedCount === 0}
                  onClick={() => controller.revealEstimates()}
                >
                  Reveal Number Line
                </button>
              </div>
            </div>

            {!displayOnly && (
              <SeatInputSection
                handoffKey={roundKey}
                seats={hostLocalPlayers.map((p) => ({
                  id: p.id,
                  name: p.name,
                  color: p.color,
                  done: Object.prototype.hasOwnProperty.call(state.activeRound.estimates, p.id),
                }))}
                actionLabel="Local seats on Host phone:"
                renderSingle={(seat) => (
                    <PlayerEstimateTray
                      playerName={seat.name}
                      isLocked={Object.prototype.hasOwnProperty.call(state.activeRound.estimates, seat.id)}
                      autoHideOnLock
                      initialRaw={state.activeRound.estimates[seat.id] ? String(state.activeRound.estimates[seat.id]!.value) : ''}
                      onSubmit={(value, display) => controller.submitLocalEstimates([{ playerId: seat.id, value, display }])}
                    />
                  )}
                  renderMulti={(seat, onDone) => (
                    <PlayerEstimateTray
                      playerName={seat.name}
                      isLocked={Object.prototype.hasOwnProperty.call(state.activeRound.estimates, seat.id)}
                      autoHideOnLock={false}
                      initialRaw={state.activeRound.estimates[seat.id] ? String(state.activeRound.estimates[seat.id]!.value) : ''}
                      onSubmit={(value, display) => {
                        controller.submitLocalEstimates([{ playerId: seat.id, value, display }]);
                        onDone();
                      }}
                    />
                )}
              />
            )}
          </>,
        )}

      {state.phase === 'estimate_reveal' &&
        state.activeRound.numberLine &&
        wrapTableBoard(
          <div className="card">
            <h2>Sorted Number Line</h2>
            <p className="muted">
              Everyone picks an interval slot and risks one confidence token.
            </p>
            <NumberLineBoard numberLine={state.activeRound.numberLine} players={state.players} />
            <div className="grid-2">
              <button type="button" onClick={() => openSyncQr('Number Line Slots QR')}>
                Show Sync QR
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={() => controller.startNumberLineBetting()}
              >
                Open Betting
              </button>
            </div>
          </div>,
        )}

      {state.phase === 'bet' &&
        state.activeRound.mode &&
        wrapTableBoard(
          <>
            <div className="card">
              <HostLockChecklist
                title={`${ROUND_MODE_LABELS[state.activeRound.mode]} — Bets`}
                subtitle="Choices are visible once locked in; confidence token values stay hidden until Reveal."
                players={state.players}
                lockedCount={lockedCount}
                allPlayersLocked={allPlayersLocked}
                isLocked={(pid) => Object.prototype.hasOwnProperty.call(state.activeRound.bets, pid)}
                getLockedChoice={(pid) =>
                  state.activeRound.bets[pid]
                    ? formatChoiceLabel(state.activeRound.mode, state.activeRound.bets[pid]!.choice, state.activeRound.numberLine)
                    : null
                }
                offlinePlayerIds={offlinePlayerIds}
                onReconnectPlayer={(p) => openGuidedReconnect(p.name)}
              />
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
                  <ModeChoiceGrid
                    mode={state.activeRound.mode}
                    selected={correctAnswerInput}
                    onSelect={setCorrectAnswerInput}
                  />
                )}

                {betCount === 0 && confirmEmptyReveal ? (
                  <div className="alert alert-warn stack">
                    <span>No players have locked in a bet yet. Reveal anyway?</span>
                    <div className="grid-2">
                      <button
                        type="button"
                        className="btn-sm"
                        onClick={() => setConfirmEmptyReveal(false)}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="btn-sm btn-danger"
                        onClick={() => handleStartReveal(true)}
                      >
                        Reveal Empty Round
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn-primary btn-block"
                    disabled={!answerReady}
                    onClick={() => {
                      if (betCount === 0) setConfirmEmptyReveal(true);
                      else handleStartReveal(false);
                    }}
                  >
                    Reveal Answers & Score
                  </button>
                )}
              </div>
            </div>

            {!displayOnly && (
              <SeatInputSection
                handoffKey={roundKey}
                seats={hostLocalPlayers.map((p) => ({
                  id: p.id,
                  name: p.name,
                  color: p.color,
                  done: Object.prototype.hasOwnProperty.call(state.activeRound.bets, p.id),
                }))}
                actionLabel="Local seats on Host phone:"
                renderSingle={(seat) => {
                  const p = state.players.find((x) => x.id === seat.id)!;
                  const existing = state.activeRound.bets[seat.id];
                  return (
                    <PlayerBetTray
                      playerName={p.name}
                      mode={state.activeRound.mode!}
                      tokenValues={state.config.tokenValues}
                      usedTokens={p.usedTokens}
                      numberLine={state.activeRound.numberLine}
                      playerCount={state.players.length}
                      initialChoice={existing?.choice ?? ''}
                      initialToken={existing?.token ?? null}
                      isLocked={Boolean(existing)}
                      autoHideOnLock
                      onSubmit={(choice, token) => controller.submitLocalBets([{ playerId: p.id, choice, token }])}
                    />
                  );
                }}
                renderMulti={(seat, onDone) => {
                  const p = state.players.find((x) => x.id === seat.id)!;
                  const existing = state.activeRound.bets[seat.id];
                  return (
                    <PlayerBetTray
                      playerName={p.name}
                      mode={state.activeRound.mode!}
                      tokenValues={state.config.tokenValues}
                      usedTokens={p.usedTokens}
                      numberLine={state.activeRound.numberLine}
                      playerCount={state.players.length}
                      initialChoice={existing?.choice ?? ''}
                      initialToken={existing?.token ?? null}
                      isLocked={Boolean(existing)}
                      autoHideOnLock={false}
                      onSubmit={(choice, token) => {
                        controller.submitLocalBets([{ playerId: p.id, choice, token }]);
                        onDone();
                      }}
                    />
                  );
                }}
              />
            )}
          </>,
        )}

      {state.phase === 'reveal' &&
        state.activeRound.outcomes &&
        wrapTableBoard(
          <HostRevealBoard
            round={state.round}
            totalRounds={state.config.totalRounds}
            correctAnswer={state.activeRound.correctAnswer ?? ''}
            players={state.players}
            outcomes={state.activeRound.outcomes}
            onToggleOverride={(pid) => controller.toggleOverride(pid)}
            onShowSyncQr={() => openSyncQr(`Round ${state.round} Reveal QR`)}
            onCommit={() => controller.commitRound()}
          />,
        )}

      {state.phase === 'finished' && (
        <div className="stack">
          <StandingsCard
            standings={sortedStandings}
            actionLabel={`Play Game ${(state.gameNumber || 1) + 1} (Keep Players)`}
            onAction={() => controller.startNextGame()}
          >
            <div className="grid-2">
              <button type="button" onClick={() => controller.returnToTableLobby()}>
                Back to Table Lobby
              </button>
              {confirmEndTable ? (
                <div className="row" style={{ gap: 6 }}>
                  <button
                    type="button"
                    className="btn-sm"
                    onClick={() => setConfirmEndTable(false)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn-sm btn-danger"
                    onClick={() => {
                      controller.resetAndClear();
                      onExit();
                    }}
                  >
                    Confirm End
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="btn-danger"
                  onClick={() => setConfirmEndTable(true)}
                >
                  End Table
                </button>
              )}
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
          </StandingsCard>

          <TableLeaderboardCard
            players={state.players}
            completedGames={state.completedGames}
          />
        </div>
      )}

      {/* Enlarged Lobby Join QR */}
      <QrDisplayModal
        open={enlargedJoinOpen}
        title="Table Join QR"
        subtitle="Friends scan with their phone camera, confirm their name, and show their single Return QR back to you."
        value={view.lobbyJoinQr.value}
        onClose={() => setEnlargedJoinOpen(false)}
        primaryActionLabel="Scan Player's Return QR"
        onPrimaryAction={() => {
          setEnlargedJoinOpen(false);
          setScanRpcOpen(true);
        }}
      />

      {/* Guided Reconnect modal (works in Lobby or mid-game) */}
      <QrDisplayModal
        open={
          midGameRepairOpen &&
          ((state.phase === 'lobby' &&
            view.lobbyJoinQr.hasWebRtcOffer &&
            Boolean(view.lobbyJoinQr.value)) ||
            (view.pairingStep === 'show_offer' && Boolean(view.pendingPairing?.offerQrValue)))
        }
        title={
          reconnectTargetLabel
            ? `Reconnect ${reconnectTargetLabel} (Step 1 of 2)`
            : 'Reconnect Live Wi-Fi (Step 1 of 2)'
        }
        subtitle={`1. On ${reconnectTargetLabel ?? "the player"}'s phone, tap Reconnect Wi-Fi (or scan with camera). 2. Their phone shows an Answer QR. 3. Tap Step 2 below to scan it.`}
        value={
          state.phase === 'lobby' && view.lobbyJoinQr.hasWebRtcOffer
            ? view.lobbyJoinQr.value
            : view.pendingPairing?.offerQrValue ?? ''
        }
        onClose={() => {
          setMidGameRepairOpen(false);
          setReconnectTargetLabel(null);
          if (state.phase !== 'lobby') {
            controller.cancelWebRtcPairing();
          }
        }}
        primaryActionLabel="Step 2: Scan Answer QR"
        onPrimaryAction={() => {
          if (state.phase === 'lobby') {
            setMidGameRepairOpen(false);
            setScanRpcOpen(true);
          } else {
            controller.openAnswerScanner();
          }
        }}
      />

      <QrScanModal
        open={view.pairingStep === 'scan_answer'}
        title="Scan Player Answer QR (2/2)"
        subtitle="Point at the Answer QR displayed on the player's phone."
        onScan={async (raw) => {
          const err = await controller.acceptPairingAnswer(raw);
          if (!err) setMidGameRepairOpen(false);
          return err;
        }}
        onClose={() => controller.backToOfferDisplay()}
      />

      <QrScanModal
        open={scanRpcOpen}
        title="Scan Player QR"
        subtitle="Accepts combined Return QRs, Offline QR joins, single picks, or batched phone picks."
        onScan={async (raw) => {
          const err = await controller.ingestReturnOrClientQr(raw);
          if (!err) setScanRpcOpen(false);
          return err;
        }}
        onClose={() => setScanRpcOpen(false)}
      />

      <QrDisplayModal
        open={Boolean(syncQr)}
        title={syncQr?.title ?? ''}
        subtitle={
          syncQr?.subtitle ??
          'Scan with a phone camera (opens the app + Room Code) or in-app to sync scores, tokens, and Number Line slots.'
        }
        value={syncQr?.value ?? ''}
        onClose={() => setSyncQr(null)}
      />
    </div>
  );
}
