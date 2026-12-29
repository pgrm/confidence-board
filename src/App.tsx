import { useEffect, useState } from 'react';
import { createInitialRoom } from './engine/reducer';
import { PLAYER_COLORS, type RoomState } from './engine/types';
import {
  clearHostState,
  clearPlayerSession,
  loadHostState,
  loadPlayerSession,
  loadThemePreference,
  saveThemePreference,
  type PlayerSession,
  type ThemePreference,
} from './protocol/storage';
import { HostView } from './ui/HostView';
import { PlayerView, createDefaultPlayerSession } from './ui/PlayerView';

type ViewMode =
  | { kind: 'home' }
  | { kind: 'host'; state: RoomState }
  | { kind: 'player'; session: PlayerSession };

export function App() {
  const [view, setView] = useState<ViewMode>({ kind: 'home' });
  const [hostName, setHostName] = useState('');
  const [hostColor, setHostColor] = useState<string>(PLAYER_COLORS[0]);
  const [theme, setTheme] = useState<ThemePreference>(() => loadThemePreference());
  const [swReady, setSwReady] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? Boolean(navigator.serviceWorker?.controller) : false,
  );
  const [offline, setOffline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? !navigator.onLine : false,
  );

  const savedHost = loadHostState();
  const savedPlayer = loadPlayerSession();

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
              and secret bets purely locally via <strong>Wi-Fi WebRTC</strong> or{' '}
              <strong>offline QR codes</strong>.
            </p>
          </div>

          {(savedHost || savedPlayer?.joined) && (
            <div className="card">
              <h3>Resume Saved Session</h3>
              <div className="stack">
                {savedHost && (
                  <div className="row-between">
                    <div>
                      <strong>Host Room {savedHost.roomId}</strong>
                      <div className="tiny">
                        {savedHost.players.length} players · Round {savedHost.round || 'Lobby'}
                      </div>
                    </div>
                    <div className="row">
                      <button
                        type="button"
                        className="btn-sm btn-primary"
                        onClick={() => setView({ kind: 'host', state: savedHost })}
                      >
                        Resume
                      </button>
                      <button
                        type="button"
                        className="btn-sm btn-danger"
                        onClick={() => {
                          clearHostState();
                          setView({ kind: 'home' });
                        }}
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                )}
                {savedPlayer?.joined && (
                  <div className="row-between">
                    <div>
                      <strong>Player Room {savedPlayer.roomId}</strong>
                      <div className="tiny">
                        {savedPlayer.seats.map((s) => s.name || 'Player').join(', ')}
                      </div>
                    </div>
                    <div className="row">
                      <button
                        type="button"
                        className="btn-sm btn-primary"
                        onClick={() => setView({ kind: 'player', session: savedPlayer })}
                      >
                        Resume
                      </button>
                      <button
                        type="button"
                        className="btn-sm btn-danger"
                        onClick={() => {
                          clearPlayerSession();
                          setView({ kind: 'home' });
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
                  placeholder="e.g. Alex"
                  value={hostName}
                  onChange={(e) => setHostName(e.target.value)}
                />
              </label>
              <div className="color-swatches">
                {PLAYER_COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    className={`swatch ${hostColor === c ? 'selected' : ''}`}
                    style={{ background: c }}
                    onClick={() => setHostColor(c)}
                    aria-label={`Host color ${c}`}
                  />
                ))}
              </div>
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
        <HostView initialState={view.state} onExit={() => setView({ kind: 'home' })} />
      )}

      {view.kind === 'player' && (
        <PlayerView initialSession={view.session} onExit={() => setView({ kind: 'home' })} />
      )}
    </div>
  );
}
export default App;
