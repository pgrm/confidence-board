import { useEffect, useId, useRef, useState } from 'react';
import { forceRefreshLatestVersion } from '../../protocol/appUpdate';
import {
  buildGitHubBugReportUrl,
  clearDiagnostics,
  collectCapabilities,
  formatDiagnosticReport,
  getDiagnosticEvents,
  getLatestDiagnosis,
  subscribeDiagnostics,
} from '../../protocol/diagnostics';
import { resetUserPreferences } from '../../protocol/preferences';

interface DiagnosticsModalProps {
  open: boolean;
  role?: string;
  roomId?: string;
  onDefaultsReset?: () => void;
  onClose: () => void;
}

export function DiagnosticsModal({
  open,
  role,
  roomId,
  onDefaultsReset,
  onClose,
}: DiagnosticsModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [, setTick] = useState(0);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [logOpen, setLogOpen] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [confirmRefresh, setConfirmRefresh] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [prefsReset, setPrefsReset] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      setCopyState('idle');
      setLogOpen(false);
      setConfirmReset(false);
      setConfirmRefresh(false);
      setRefreshing(false);
      setRefreshError(null);
      setPrefsReset(false);
      dialog.showModal();
    }
    if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    return subscribeDiagnostics(() => setTick((n) => n + 1));
  }, [open]);

  // Compute heavy report & URL only when modal is open so corrupt logs can never crash closed views
  const diag = open ? getLatestDiagnosis() : null;
  const caps = open ? collectCapabilities() : null;
  const events = open ? getDiagnosticEvents().slice().reverse() : [];
  const reportText = open ? formatDiagnosticReport({ role, roomId }) : '';
  const issueUrl = open ? buildGitHubBugReportUrl(diag, { role, roomId }) : '#';

  const handleCopy = async () => {
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    try {
      await navigator.clipboard.writeText(reportText);
      setCopyState('copied');
      copyTimerRef.current = setTimeout(() => setCopyState('idle'), 2200);
    } catch {
      setCopyState('failed');
      setLogOpen(true);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="modal"
      aria-labelledby={titleId}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      {open && caps && (
        <div className="stack">
          <div className="row-between">
            <h2 id={titleId}>Diagnostics &amp; Bug Report</h2>
            <button type="button" className="btn-sm" onClick={onClose} aria-label="Close">
              ✕
            </button>
          </div>

          {diag ? (
            <div
              className={`alert ${diag.category === 'bug' ? 'alert-error' : 'alert-warn'} stack`}
            >
              <div className="row-between" style={{ flexWrap: 'wrap' }}>
                <strong>{diag.title}</strong>
                <span className="pill">
                  {diag.category === 'unsupported'
                    ? 'Browser Unsupported'
                    : diag.category === 'bug'
                      ? 'Possible App Bug'
                      : 'Wi-Fi / Network'}
                </span>
              </div>
              <span className="tiny" style={{ color: 'inherit' }}>
                {diag.explanation}
              </span>
              <span className="tiny" style={{ color: 'inherit' }}>
                <strong>Fix:</strong> {diag.actionHint}
              </span>
              <span className="tiny" style={{ color: 'inherit', opacity: 0.85 }}>
                Note: Diagnostics reflect this device only.
              </span>
            </div>
          ) : (
            <div className="card-subtle">
              <span className="muted">
                No connection failures recorded yet. Live connection steps appear here and in the
                browser DevTools console (<code>[ConfidenceBoard:*]</code>).
              </span>
            </div>
          )}

          <div className="card-subtle">
            <h3>Device Capabilities</h3>
            <div className="diag-grid tiny">
              <span>WebRTC: <strong>{caps.webrtc ? 'Yes' : 'No'}</strong></span>
              <span>Camera: <strong>{caps.camera ? 'Yes' : 'No'}</strong></span>
              <span>Offline Ready: <strong>{caps.swControlled ? 'Yes' : 'No'}</strong></span>
              <span>HTTPS: <strong>{caps.secureContext ? 'Yes' : 'No'}</strong></span>
              <span>Wake Lock: <strong>{caps.wakeLock ? 'Yes' : 'No'}</strong></span>
              <span>Version: <strong>{caps.appVersion}</strong></span>
            </div>
          </div>

          <div className="grid-2">
            <button type="button" className="btn-primary" onClick={handleCopy}>
              {copyState === 'copied'
                ? 'Copied ✓'
                : copyState === 'failed'
                  ? 'Copy failed — select log'
                  : 'Copy Report'}
            </button>
            <a
              className="btn"
              href={issueUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              Open GitHub Issue ↗
            </a>
          </div>

          <details
            open={logOpen}
            onToggle={(e) => setLogOpen((e.currentTarget as HTMLDetailsElement).open)}
          >
            <summary>View Event Log ({events.length})</summary>
            <div className="diag-log" style={{ marginTop: 8 }}>
              {events.length === 0 ? (
                <div className="tiny">No events recorded yet.</div>
              ) : (
                events.slice(0, 60).map((ev, i) => (
                  <div key={`${ev.ts}-${i}`} className="diag-entry tiny">
                    <strong>
                      [{Number.isFinite(ev.ts) ? new Date(ev.ts).toISOString().slice(11, 19) : '--:--:--'}]{' '}
                      {ev.level.toUpperCase()} {ev.area}:{ev.event}
                    </strong>
                    {ev.detail && <span> {JSON.stringify(ev.detail)}</span>}
                  </div>
                ))
              )}
            </div>
          </details>

          <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn-sm"
                onClick={() => {
                  clearDiagnostics();
                  setTick((n) => n + 1);
                }}
              >
                Clear Logs
              </button>
              {confirmRefresh ? (
                <>
                  <button
                    type="button"
                    className="btn-sm btn-primary"
                    disabled={refreshing}
                    onClick={() => {
                      setRefreshError(null);
                      setRefreshing(true);
                      void forceRefreshLatestVersion().catch((err) => {
                        setRefreshing(false);
                        setRefreshError(err instanceof Error ? err.message : 'Unable to reach server — keeping cached app.');
                      });
                    }}
                  >
                    {refreshing ? 'Refreshing...' : 'Confirm Refresh'}
                  </button>
                  <button
                    type="button"
                    className="btn-sm"
                    disabled={refreshing}
                    onClick={() => {
                      setRefreshError(null);
                      setConfirmRefresh(false);
                    }}
                  >
                    Cancel
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn-sm"
                  onClick={() => {
                    setRefreshError(null);
                    setConfirmRefresh(true);
                  }}
                >
                  ↻ Force Refresh App
                </button>
              )}
            </div>
            {confirmReset ? (
              <div className="row" style={{ gap: 6 }}>
                <button
                  type="button"
                  className="btn-sm"
                  onClick={() => setConfirmReset(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn-sm btn-danger"
                  onClick={() => {
                    resetUserPreferences();
                    onDefaultsReset?.();
                    setConfirmReset(false);
                    setPrefsReset(true);
                  }}
                >
                  Confirm Reset
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="btn-sm btn-danger"
                onClick={() => setConfirmReset(true)}
              >
                {prefsReset ? 'Defaults Cleared ✓' : 'Reset Saved Defaults'}
              </button>
            )}
          </div>
          {refreshError && (
            <div className="alert alert-warn tiny" role="alert">
              {refreshError}
            </div>
          )}
        </div>
      )}
    </dialog>
  );
}
