import { useEffect, useState } from 'react';
import { createInitialRoom } from './engine/reducer';
import { PLAYER_COLORS, type RoomState } from './engine/types';
import {
  clearHostState,
  clearPlayerSession,
  loadHostStateResult,
  loadPlayerSessionResult,
  loadThemePreference,
  saveThemePreference,
  type PlayerSession,
  type ThemePreference,
} from './protocol/storage';
import { createDefaultPlayerSession } from './session/playerController';
import { HostView } from './ui/HostView';
import { PlayerView } from './ui/PlayerView';
import { AlertBanner } from './ui/shared/AlertBanner';
import { ColorSwatchPicker } from './ui/shared/ColorSwatchPicker';

type ViewMode =
  | { kind: 'home' }
  | { kind: 'host'; state: RoomState }
  | { kind: 'player'; session: PlayerSession };

interface SavedSessions {
  host: RoomState | null;
  player: PlayerSession | null;
  corruptCleared: boolean;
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

export function App() {
  const [view, setView] = useState<ViewMode>({ kind: 'home' });
  const [saved, setSaved] = useState<SavedSessions>(() => readSavedSessions());
  const [hostName, setHostName] = useState('');
  const [hostColor, setHostColor] = useState<string>(PLAYER_COLORS[0]);
  const [theme, setTheme] = useState<ThemePreference>(() => loadThemePreference());
  const [swReady, setSwReady] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? Boolean(navigator.serviceWorker?.controller) : false,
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

  useEffect(() => {
    const onOnline = () => setOffline(false);
    const onOffline = () => setOffline(true);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    if (navigator.serviceWorker) {
      navigator.serviceWorker.ready.then(() => setSwReady(true)).catch(() => {});
    }
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  const returnHome = () => {
    setSaved(readSavedSessions());
    setView({ kind: 'home' });
  };

  const cycleTheme = () => {
    setTheme((prev) => (prev === 'system' ? 'light' : prev === 'light' ? 'dark' : 'system'));
  };

  const handleHostStart = (e: React.FormEvent) => {
    e.preventDefault();
    const room = createInitialRoom(hostName.trim() || 'Host', hostColor);
    setView({ kind: 'host', state: room });
  };

  const handleJoinStart = () => {
    setView({ kind: 'player', session: createDefaultPlayerSession() });
  };

  return (
    <div className="app-shell">
      <header className="top-bar">
        <div className="brand">
          <span className="brand-mark">10</span>
          <span>Confidence Board</span>
        </div>
        <div className="row">
          <span className={`pill ${offline ? 'pill-warn' : swReady ? 'pill-success' : ''}`}>
            {offline ? 'Offline' : swReady ? 'Offline Ready' : 'Online'}
          </span>
          <button
            type="button"
            className="btn-sm"
            onClick={cycleTheme}
            aria-label="Toggle color theme"
            title="Cycle theme (System / Light / Dark)"
          >
            {theme === 'light' ? '☀️' : theme === 'dark' ? '🌙' : '◐'}
          </button>
        </div>
      </header>

      {view.kind === 'home' && (
        <main className="stack">
          <div className="landing-hero">
            <h1>Travel-Ready Table Companion</h1>
            <p className="muted">
              Bring only your question cards. Track single-use confidence tokens, numeric estimates,
              and hidden bets purely locally via <strong>Wi-Fi WebRTC</strong> or{' '}
              <strong>offline QR codes</strong>.
            </p>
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
                      <strong>Host Room {saved.host.roomId}</strong>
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
                        onClick={() => setView({ kind: 'player', session: saved.player! })}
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
            <h2>Host a Table</h2>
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
              <ColorSwatchPicker
                selected={hostColor}
                onChange={setHostColor}
                ariaPrefix="Host color"
              />
              <button type="submit" className="btn-primary btn-block">
                Create Table (Host)
              </button>
            </form>
          </div>

          <div className="card">
            <h2>Join a Table</h2>
            <p className="muted">
              Connect via local Wi-Fi WebRTC or offline QR-RPC. You can even share this phone with
              friends before Round 1 starts.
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
        <HostView initialState={view.state} onExit={returnHome} />
      )}

      {view.kind === 'player' && (
        <PlayerView initialSession={view.session} onExit={returnHome} />
      )}
    </div>
  );
}
