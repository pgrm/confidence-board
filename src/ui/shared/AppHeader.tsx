import type { ThemePreference } from '../../protocol/storage';

interface AppHeaderProps {
  offline: boolean;
  swReady: boolean;
  previewPr?: string | null;
  previewSha?: string | null;
  appVersion: string;
  updateAvailable: boolean;
  confirmForceRefresh: boolean;
  refreshing: boolean;
  refreshError?: string | null;
  theme: ThemePreference;
  onOpenGuide: () => void;
  onOpenDiagnostics: () => void;
  onToggleConfirmRefresh: () => void;
  onForceRefresh: () => void;
  onCancelRefresh: () => void;
  onCycleTheme: () => void;
}

export function AppHeader({
  offline,
  swReady,
  previewPr = null,
  previewSha = null,
  appVersion,
  updateAvailable,
  confirmForceRefresh,
  refreshing,
  refreshError = null,
  theme,
  onOpenGuide,
  onOpenDiagnostics,
  onToggleConfirmRefresh,
  onForceRefresh,
  onCancelRefresh,
  onCycleTheme,
}: AppHeaderProps) {
  return (
    <>
      <header className="top-bar">
        <div className="brand">
          <span className="brand-mark">10</span>
          <span>Confidence Board</span>
        </div>
        <div className="row" style={{ gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          {previewPr ? (
            <span
              className="pill pill-warn"
              title={
                previewSha
                  ? `Preview build for PR #${previewPr} (${previewSha})`
                  : `Preview build for PR #${previewPr}`
              }
            >
              {offline ? `Offline · PR #${previewPr}` : `PR #${previewPr}`}
            </span>
          ) : (
            <span className={`pill ${offline ? 'pill-warn' : swReady ? 'pill-success' : ''}`}>
              {offline ? 'Offline' : swReady ? 'Offline Ready' : 'Online'}
            </span>
          )}
          <span className="tiny" style={{ fontFamily: 'ui-monospace, monospace' }}>
            v{appVersion}
          </span>
          <button
            type="button"
            className="btn-sm"
            onClick={onOpenGuide}
            aria-label="How to Play"
            title="How to Play"
          >
            ? Guide
          </button>
          <button
            type="button"
            className="btn-sm"
            onClick={onOpenDiagnostics}
            aria-label="Open Diagnostics"
            title="Diagnostics & Bug Report"
          >
            🩺
          </button>
          <button
            type="button"
            className={`btn-sm ${updateAvailable ? 'btn-primary' : ''}`}
            onClick={onToggleConfirmRefresh}
            aria-label="Force refresh latest version"
            title="Force refresh to latest version"
          >
            ↻
          </button>
          <button
            type="button"
            className="btn-sm"
            onClick={onCycleTheme}
            aria-label="Toggle color theme"
            title="Cycle theme (System / Light / Dark)"
          >
            {theme === 'light' ? '☀️' : theme === 'dark' ? '🌙' : '◐'}
          </button>
        </div>
      </header>

      {updateAvailable && !confirmForceRefresh && (
        <div className="alert alert-warn stack" role="status">
          <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
            <span>A newer version of Confidence Board is ready.</span>
            <button
              type="button"
              className="btn-sm btn-primary"
              disabled={refreshing}
              onClick={onForceRefresh}
            >
              ↻ Refresh Now
            </button>
          </div>
          {refreshError && <span className="tiny" role="alert">{refreshError}</span>}
        </div>
      )}

      {confirmForceRefresh && (
        <div className="alert alert-warn stack" role="region" aria-label="Force Refresh Confirmation">
          <span>
            Running <strong>v{appVersion}</strong> — clear app cache and force reload the latest
            version? (Keeps saved game &amp; name)
          </span>
          {refreshError && <span className="tiny" role="alert">{refreshError}</span>}
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn-sm btn-primary"
              disabled={refreshing}
              onClick={onForceRefresh}
            >
              {refreshing ? 'Refreshing...' : '↻ Force Refresh Now'}
            </button>
            <button
              type="button"
              className="btn-sm"
              onClick={onCancelRefresh}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </>
  );
}
