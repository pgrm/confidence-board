import { useCallback, useEffect, useRef, useState } from 'react';
import { createDisplayOnlyRoom, createInitialRoom } from './engine/reducer';
import type { RoomState } from './engine/types';
import { forceRefreshLatestVersion, getRunningAppVersion, watchServiceWorkerUpdates } from './protocol/appUpdate';
import { loadUserPreferences, saveUserPreferences } from './protocol/preferences';
import { decodeRpcQr, isHostSnapshot } from './protocol/qrCodec';
import { ROOM_CODE_RE, parseQrLinkOrToken } from './protocol/qrLink';
import { decompressSdp } from './protocol/sdpCodec';
import {
  clearHostState,
  clearPlayerSession,
  getPreviewPrNumber,
  getPreviewSha,
  loadHostStateResult,
  loadPlayerSessionResult,
  loadThemePreference,
  saveThemePreference,
  type PlayerSession,
  type ThemePreference,
} from './protocol/storage';
import { createDefaultPlayerSession } from './session/playerController';
import { HostView } from './ui/HostView';
import { PlayerView, type IncomingPlayerInvite } from './ui/PlayerView';
import { AlertBanner } from './ui/shared/AlertBanner';
import { AppHeader } from './ui/shared/AppHeader';
import { ColorSwatchPicker } from './ui/shared/ColorSwatchPicker';
import { DiagnosticsModal } from './ui/shared/DiagnosticsModal';
import { HowToPlayModal } from './ui/shared/HowToPlayModal';

type ViewMode =
  | { kind: 'home' }
  | { kind: 'host'; state: RoomState }
  | { kind: 'player'; session: PlayerSession; instanceKey: number };

interface SavedSessions {
  host: RoomState | null;
  player: PlayerSession | null;
  corruptCleared: boolean;
}

interface ParsedHashResult {
  invite?: Omit<IncomingPlayerInvite, 'id'>;
  error?: string;
}

function readSavedSessions(): SavedSessions {
  const h = loadHostStateResult();
  const p = loadPlayerSessionResult();
  return {
    host: h.value,
    player: p.value,
    corruptCleared: h.corruptCleared || p.corruptCleared,
  };
}

function parseIncomingHash(hash: string): ParsedHashResult | null {
  if (!hash || hash === '#') return null;
  const trimmed = hash.startsWith('#') ? hash : `#${hash}`;
  const looksLikeInvite = /(?:^#|[&])(?:r|w|e)=/.test(trimmed);
  const parsed = parseQrLinkOrToken(trimmed);
  if (!parsed) {
    return looksLikeInvite ? { error: 'Invite link is invalid or incomplete.' } : null;
  }

  if (parsed.kind === 'offer') {
    if (!parsed.roomId) {
      return { error: 'Wi-Fi Offer link is missing a valid Room Code.' };
    }
    try {
      const desc = decompressSdp(parsed.token);
      if (desc.type !== 'offer') {
        return { error: 'That pairing link is an Answer QR, not a Host Offer QR.' };
      }
      return {
        invite: { kind: 'offer', token: parsed.token, roomId: parsed.roomId.toUpperCase() },
      };
    } catch (err) {
      return {
        error: err instanceof Error ? err.message : 'Wi-Fi Offer link could not be decoded.',
      };
    }
  }

  try {
    const decoded = decodeRpcQr(parsed.token);
    if (!isHostSnapshot(decoded)) {
      return { error: 'That link contains a Player Return or Pick QR, not a Host Sync/Table QR.' };
    }
    const cleanRoom = decoded.roomId.toUpperCase();
    if (!ROOM_CODE_RE.test(cleanRoom)) {
      return { error: 'Table Sync link contains an invalid Room Code.' };
    }
    return {
      invite: { kind: 'rpc', token: parsed.token, roomId: cleanRoom },
    };
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : 'Table Sync link could not be decoded.',
    };
  }
}

interface InitialAppState {
  view: ViewMode;
  saved: SavedSessions;
  incomingInvite: IncomingPlayerInvite | null;
  confirmSwitchInvite: IncomingPlayerInvite | null;
  inviteError: string | null;
  nextInviteId: number;
  nextInstanceKey: number;
}

function computeInitialAppState(): InitialAppState {
  const saved = readSavedSessions();
  const initialHash =
    typeof window !== 'undefined' ? window.location.hash : '';
  const hashResult = parseIncomingHash(initialHash);

  if (!hashResult) {
    return {
      view: { kind: 'home' },
      saved,
      incomingInvite: null,
      confirmSwitchInvite: null,
      inviteError: null,
      nextInviteId: 1,
      nextInstanceKey: 1,
    };
  }

  if (hashResult.error || !hashResult.invite) {
    return {
      view: { kind: 'home' },
      saved,
      incomingInvite: null,
      confirmSwitchInvite: null,
      inviteError: hashResult.error ?? 'Invite link could not be opened.',
      nextInviteId: 1,
      nextInstanceKey: 1,
    };
  }

  const invite: IncomingPlayerInvite = { id: 1, ...hashResult.invite };
  const savedPlayer = saved.player?.joined ? saved.player : null;
  const inviteRoom = invite.roomId?.toUpperCase() ?? '';

  // Case B: Returning player for the SAME room -> resume and auto-apply
  if (savedPlayer && savedPlayer.roomId.toUpperCase() === inviteRoom) {
    return {
      view: { kind: 'player', session: savedPlayer, instanceKey: 1 },
      saved,
      incomingInvite: invite,
      confirmSwitchInvite: null,
      inviteError: null,
      nextInviteId: 2,
      nextInstanceKey: 2,
    };
  }

  // Case C: Saved joined player session is for a DIFFERENT room -> ask before switching
  if (savedPlayer && savedPlayer.roomId.toUpperCase() !== inviteRoom) {
    return {
      view: { kind: 'home' },
      saved,
      incomingInvite: null,
      confirmSwitchInvite: invite,
      inviteError: null,
      nextInviteId: 2,
      nextInstanceKey: 1,
    };
  }

  // Case A: Fresh player -> open Join Lobby preserving any unjoined seat drafts
  const basePlayer = saved.player && !saved.player.joined ? saved.player : createDefaultPlayerSession();
  const fresh: PlayerSession = { ...basePlayer, roomId: inviteRoom };
  return {
    view: { kind: 'player', session: fresh, instanceKey: 1 },
    saved,
    incomingInvite: invite,
    confirmSwitchInvite: null,
    inviteError: null,
    nextInviteId: 2,
    nextInstanceKey: 2,
  };
}

function clearWindowHash(): void {
  if (typeof window === 'undefined' || !window.location.hash) return;
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
}

export function App() {
  const [init] = useState<InitialAppState>(() => computeInitialAppState());
  const [view, setView] = useState<ViewMode>(init.view);
  const [saved, setSaved] = useState<SavedSessions>(init.saved);
  const [incomingInvite, setIncomingInvite] = useState<IncomingPlayerInvite | null>(
    init.incomingInvite,
  );
  const [confirmSwitchInvite, setConfirmSwitchInvite] = useState<IncomingPlayerInvite | null>(
    init.confirmSwitchInvite,
  );
  const [inviteError, setInviteError] = useState<string | null>(init.inviteError);
  const inviteIdRef = useRef(init.nextInviteId);
  const instanceKeyRef = useRef(init.nextInstanceKey);
  const viewRef = useRef(view);
  viewRef.current = view;
  const savedRef = useRef(saved);
  savedRef.current = saved;

  const previewPr = getPreviewPrNumber();
  const previewSha = getPreviewSha();
  const [initialPrefs] = useState(() => loadUserPreferences());
  const [hostName, setHostName] = useState(initialPrefs.hostName);
  const [hostColor, setHostColor] = useState<string>(initialPrefs.hostColor);
  const [guideOpen, setGuideOpen] = useState(false);
  const [diagOpen, setDiagOpen] = useState(false);
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [confirmForceRefresh, setConfirmForceRefresh] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const appVersion = getRunningAppVersion();
  const [livePlayerRoomId, setLivePlayerRoomId] = useState<string | null>(null);
  const [theme, setTheme] = useState<ThemePreference>(() => loadThemePreference());
  const [swReady, setSwReady] = useState<boolean>(() =>
    !previewPr && typeof navigator !== 'undefined'
      ? Boolean(navigator.serviceWorker?.controller)
      : false,
  );
  const [offline, setOffline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? !navigator.onLine : false,
  );

  useEffect(() => {
    saveThemePreference(theme);
    const root = document.documentElement;
    if (theme === 'system') {
      root.removeAttribute('data-theme');
    } else {
      root.setAttribute('data-theme', theme);
    }
  }, [theme]);

  const handleHashInvite = useCallback((rawHash: string) => {
    const parsed = parseIncomingHash(rawHash);
    if (!parsed) return;
    clearWindowHash();

    if (parsed.error || !parsed.invite) {
      setInviteError(parsed.error ?? 'Invite link could not be opened.');
      return;
    }

    const invite: IncomingPlayerInvite = {
      id: inviteIdRef.current++,
      ...parsed.invite,
    };
    setInviteError(null);

    const curView = viewRef.current;
    const curSaved = savedRef.current;
    const inviteRoom = invite.roomId?.toUpperCase() ?? '';

    if (curView.kind === 'host') {
      setConfirmSwitchInvite(invite);
      return;
    }

    if (curView.kind === 'player') {
      // Read live persisted session so joining inside PlayerView isn't masked by stale view.session
      const livePlayer = loadPlayerSessionResult().value ?? curView.session;
      if (!livePlayer.joined || livePlayer.roomId.toUpperCase() === inviteRoom) {
        setIncomingInvite(invite);
      } else {
        setConfirmSwitchInvite(invite);
      }
      return;
    }

    const savedPlayer = loadPlayerSessionResult().value ?? curSaved.player;
    const savedJoinedPlayer = savedPlayer?.joined ? savedPlayer : null;
    if (savedJoinedPlayer && savedJoinedPlayer.roomId.toUpperCase() === inviteRoom) {
      setIncomingInvite(invite);
      setView({
        kind: 'player',
        session: savedJoinedPlayer,
        instanceKey: instanceKeyRef.current++,
      });
      return;
    }

    if (savedJoinedPlayer && savedJoinedPlayer.roomId.toUpperCase() !== inviteRoom) {
      setConfirmSwitchInvite(invite);
      return;
    }

    const baseDraft = savedPlayer && !savedPlayer.joined ? savedPlayer : createDefaultPlayerSession();
    setIncomingInvite(invite);
    setLivePlayerRoomId(inviteRoom || null);
    setView({
      kind: 'player',
      session: { ...baseDraft, roomId: inviteRoom },
      instanceKey: instanceKeyRef.current++,
    });
  }, []);

  useEffect(() => {
    // Only clear window.location.hash on mount if it was actually an invite link
    if (parseIncomingHash(window.location.hash)) {
      clearWindowHash();
    }
    const onHashChange = () => handleHashInvite(window.location.hash);
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [handleHashInvite]);

  useEffect(() => {
    const onOnline = () => setOffline(false);
    const onOffline = () => setOffline(true);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    let stopUpdateWatch = () => {};
    if (!previewPr) {
      if (navigator.serviceWorker) {
        navigator.serviceWorker.ready.then(() => setSwReady(true)).catch(() => {});
      }
      stopUpdateWatch = watchServiceWorkerUpdates(() => setUpdateAvailable(true));
    }
    return () => {
      stopUpdateWatch();
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [previewPr]);

  const handleForceRefresh = () => {
    setRefreshError(null);
    setRefreshing(true);
    void forceRefreshLatestVersion().catch((err) => {
      setRefreshing(false);
      setRefreshError(err instanceof Error ? err.message : 'Unable to reach server — keeping cached app.');
    });
  };

  const returnHome = () => {
    setIncomingInvite(null);
    setLivePlayerRoomId(null);
    setSaved(readSavedSessions());
    setView({ kind: 'home' });
  };

  const handleInviteConsumed = useCallback(() => {
    setIncomingInvite(null);
  }, []);

  const handleConfirmSwitch = () => {
    if (!confirmSwitchInvite) return;
    const invite = confirmSwitchInvite;
    const switchingFromHost = viewRef.current.kind === 'host';
    setConfirmSwitchInvite(null);
    setInviteError(null);
    // Only clear saved Player session when replacing a conflicting Player room
    if (!switchingFromHost) {
      clearPlayerSession();
      setSaved((prev) => ({ ...prev, player: null }));
    }
    const baseDraft =
      switchingFromHost && savedRef.current.player && !savedRef.current.player.joined
        ? savedRef.current.player
        : createDefaultPlayerSession();
    setIncomingInvite(invite);
    setLivePlayerRoomId(invite.roomId?.toUpperCase() || null);
    setView({
      kind: 'player',
      session: { ...baseDraft, roomId: invite.roomId?.toUpperCase() ?? '' },
      instanceKey: instanceKeyRef.current++,
    });
  };

  const cycleTheme = () => {
    setTheme((prev) => (prev === 'system' ? 'light' : prev === 'light' ? 'dark' : 'system'));
  };

  const handleHostStart = (e: React.FormEvent) => {
    e.preventDefault();
    setLivePlayerRoomId(null);
    const prefs = loadUserPreferences();
    const cleanName = hostName.trim();
    saveUserPreferences({ hostName: cleanName, hostColor, lastHostMode: 'play' });
    const room = createInitialRoom(cleanName || 'Host', hostColor, {
      tokenValues: prefs.tokenValues,
      totalRounds: prefs.totalRounds,
    });
    setView({ kind: 'host', state: room });
  };

  const handleDisplayOnlyStart = () => {
    setLivePlayerRoomId(null);
    const prefs = loadUserPreferences();
    saveUserPreferences({ lastHostMode: 'display' });
    const room = createDisplayOnlyRoom({
      tokenValues: prefs.tokenValues,
      totalRounds: prefs.totalRounds,
    });
    setView({ kind: 'host', state: room });
  };

  const handleJoinStart = () => {
    setIncomingInvite(null);
    setLivePlayerRoomId(null);
    setView({
      kind: 'player',
      session: createDefaultPlayerSession(),
      instanceKey: instanceKeyRef.current++,
    });
  };

  const isTableDisplay = view.kind === 'host' && Boolean(view.state.displayOnly);
  const conflictLabel =
    view.kind === 'host'
      ? `active ${view.state.displayOnly ? 'Table Display' : 'Host'} Room ${view.state.roomId}`
      : view.kind === 'player'
        ? `active Player Room ${view.session.roomId}`
        : saved.player?.joined
          ? `saved Player Room ${saved.player.roomId}`
          : 'current session';

  return (
    <div className={`app-shell ${isTableDisplay ? 'app-shell-table' : ''}`}>
      <AppHeader
        offline={offline} swReady={swReady} previewPr={previewPr} previewSha={previewSha}
        appVersion={appVersion} updateAvailable={updateAvailable}
        confirmForceRefresh={confirmForceRefresh} refreshing={refreshing} refreshError={refreshError}
        theme={theme} onOpenGuide={() => setGuideOpen(true)} onOpenDiagnostics={() => setDiagOpen(true)}
        onToggleConfirmRefresh={() => { setRefreshError(null); setConfirmForceRefresh((v) => !v); }}
        onForceRefresh={handleForceRefresh}
        onCancelRefresh={() => { setRefreshError(null); setConfirmForceRefresh(false); }}
        onCycleTheme={cycleTheme}
      />

      {inviteError && (
        <AlertBanner
          banner={{ kind: 'error', text: inviteError }}
          onDismiss={() => setInviteError(null)}
        />
      )}

      {confirmSwitchInvite && (
        <div className="card" role="region" aria-label="Switch Room Confirmation">
          <h3>Invite link detected for Room {confirmSwitchInvite.roomId}</h3>
          <p className="muted">
            {view.kind === 'host' ? (
              <>
                You have an {conflictLabel}. Switching pauses active Wi-Fi connections until you
                resume the table and re-pair (your saved Host room stays intact).
              </>
            ) : (
              <>
                You have a {conflictLabel}. Switch to join Room{' '}
                <strong>{confirmSwitchInvite.roomId}</strong> instead? (This replaces your saved
                Player session; any saved Host room stays intact.)
              </>
            )}
          </p>
          <div className="grid-2">
            <button
              type="button"
              onClick={() => setConfirmSwitchInvite(null)}
            >
              Keep Current Session
            </button>
            <button type="button" className="btn-primary" onClick={handleConfirmSwitch}>
              Switch to Room {confirmSwitchInvite.roomId}
            </button>
          </div>
        </div>
      )}

      {view.kind === 'home' && (
        <main className="stack">
          <div className="landing-hero">
            <h1>Travel-Ready Table Companion</h1>
            <p className="muted">
              Bring only your question cards. Track single-use confidence tokens, numeric estimates,
              and hidden bets locally via <strong>Live Wi-Fi</strong> with automatic{' '}
              <strong>Offline QR</strong> fallback.
            </p>
            <button type="button" className="btn-sm" onClick={() => setGuideOpen(true)}>
              First time? How it works (2 scans)
            </button>
          </div>

          {saved.corruptCleared && (
            <AlertBanner
              banner={{
                kind: 'warn',
                text: 'A corrupted saved session was cleared automatically.',
              }}
              onDismiss={() => setSaved((prev) => ({ ...prev, corruptCleared: false }))}
            />
          )}

          {(saved.host || saved.player?.joined) && (
            <div className="card">
              <h3>Resume Saved Session</h3>
              <div className="stack">
                {saved.host && (
                  <div className="row-between">
                    <div>
                      <strong>
                        {saved.host.displayOnly ? 'Table Display Room' : 'Host Room'}{' '}
                        {saved.host.roomId}
                      </strong>
                      <div className="tiny">
                        {saved.host.players.length} players · Round {saved.host.round || 'Lobby'}
                      </div>
                    </div>
                    <div className="row">
                      <button
                        type="button"
                        className="btn-sm btn-primary"
                        onClick={() => setView({ kind: 'host', state: saved.host! })}
                      >
                        Resume
                      </button>
                      <button
                        type="button"
                        className="btn-sm btn-danger"
                        aria-label="Delete saved host session"
                        onClick={() => {
                          clearHostState();
                          setSaved((prev) => ({ ...prev, host: null }));
                        }}
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                )}
                {saved.player?.joined && (
                  <div className="row-between">
                    <div>
                      <strong>Player Room {saved.player.roomId}</strong>
                      <div className="tiny">
                        {saved.player.snapshot && saved.player.snapshot.phase !== 'lobby'
                          ? saved.player.snapshot.players
                              .filter((p) => p.deviceId === saved.player!.deviceId)
                              .map((p) => p.name)
                              .join(', ') || 'Seats moved to Host'
                          : saved.player.seats.map((s) => s.name || 'Player').join(', ')}
                      </div>
                    </div>
                    <div className="row">
                      <button
                        type="button"
                        className="btn-sm btn-primary"
                        onClick={() => {
                          setIncomingInvite(null);
                          setView({
                            kind: 'player',
                            session: saved.player!,
                            instanceKey: instanceKeyRef.current++,
                          });
                        }}
                      >
                        Resume
                      </button>
                      <button
                        type="button"
                        className="btn-sm btn-danger"
                        aria-label="Delete saved player session"
                        onClick={() => {
                          clearPlayerSession();
                          setSaved((prev) => ({ ...prev, player: null }));
                        }}
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          <div className="card">
            <h2>Host &amp; Play</h2>
            <p className="muted">
              One phone keeps authoritative state and acts as the shared table display. Host plays
              too!
            </p>
            <form onSubmit={handleHostStart} className="stack">
              <label className="field">
                Your name
                <input
                  type="text"
                  maxLength={32}
                  placeholder="e.g. Alex"
                  value={hostName}
                  onChange={(e) => setHostName(e.target.value)}
                />
              </label>
              <div className="field" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span className="tiny" style={{ fontWeight: 600 }}>Your color</span>
                <ColorSwatchPicker
                  selected={hostColor}
                  onChange={(c) => {
                    setHostColor(c);
                    saveUserPreferences({ hostColor: c });
                  }}
                  ariaPrefix="Host color"
                />
              </div>
              <button type="submit" className="btn-primary btn-block">
                Create Table (Host)
              </button>
            </form>
          </div>

          <div className="card">
            <h2>Table Display Only</h2>
            <p className="muted">
              Lay an iPad or tablet in the center of the table as a dedicated board. Everyone joins
              from their own phones — local seats and Take Over are permanently disabled.
            </p>
            <button type="button" className="btn-block" onClick={handleDisplayOnlyStart}>
              Launch Table Display
            </button>
          </div>

          <div className="card">
            <h2>Join a Table</h2>
            <p className="muted">
              Scan the Host&apos;s Join QR with your phone camera, or enter the Table Code here.
              You can also share this phone with friends before Game 1 starts.
            </p>
            <button type="button" className="btn-block" onClick={handleJoinStart}>
              Join Existing Room
            </button>
          </div>

          <p className="tiny" style={{ textAlign: 'center', marginTop: 8 }}>
            Private companion utility · Zero servers · Zero accounts · Zero card content stored.
            Load once online to cache for airplanes, trains, and cabins.
          </p>
        </main>
      )}

      {view.kind === 'host' && (
        <HostView
          initialState={view.state}
          onOpenDiagnostics={() => setDiagOpen(true)}
          onExit={returnHome}
        />
      )}

      {view.kind === 'player' && (
        <PlayerView
          key={view.instanceKey}
          initialSession={view.session}
          incomingInvite={incomingInvite}
          onInviteConsumed={handleInviteConsumed}
          onRoomIdChange={setLivePlayerRoomId}
          onOpenDiagnostics={() => setDiagOpen(true)}
          onExit={returnHome}
        />
      )}

      <HowToPlayModal open={guideOpen} onClose={() => setGuideOpen(false)} />
      <DiagnosticsModal
        open={diagOpen}
        role={
          view.kind === 'host'
            ? view.state.displayOnly
              ? 'table_display'
              : 'host'
            : view.kind === 'player'
              ? 'player'
              : 'home'
        }
        roomId={
          view.kind === 'host'
            ? view.state.roomId
            : view.kind === 'player'
              ? livePlayerRoomId ?? view.session.roomId
              : undefined
        }
        onDefaultsReset={() => {
          const fresh = loadUserPreferences();
          setHostName(fresh.hostName);
          setHostColor(fresh.hostColor);
        }}
        onClose={() => setDiagOpen(false)}
      />
    </div>
  );
}
