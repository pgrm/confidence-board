import { useEffect, useId, useRef, useState } from 'react';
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
  onClose: () => void;
}

export function DiagnosticsModal({ open, role, roomId, onClose }: DiagnosticsModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [, setTick] = useState(0);
  const [copied, setCopied] = useState(false);
  const [prefsReset, setPrefsReset] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      setCopied(false);
      setPrefsReset(false);
      dialog.showModal();
    }
    if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    return subscribeDiagnostics(() => setTick((n) => n + 1));
  }, [open]);

  const diag = getLatestDiagnosis();
  const caps = collectCapabilities();
  const events = getDiagnosticEvents().slice().reverse();
  const reportText = formatDiagnosticReport({ role, roomId });
  const issueUrl = buildGitHubBugReportUrl(diag, { role, roomId });

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(reportText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors on restricted contexts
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
      <div className="stack">
        <div className="row-between">
          <h2 id={titleId}>Diagnostics &amp; Bug Report</h2>
          <button type="button" className="btn-sm" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>

        {diag ? (
          <div
            className={`alert ${
              diag.category === 'bug'
                ? 'alert-error'
                : diag.category === 'unsupported'
                  ? 'alert-warn'
                  : 'alert-warn'
            } stack`}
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
          </div>
        ) : (
          <div className="card-subtle">
            <span className="muted">
              No connection failures recorded yet. Live WebRTC steps appear here and in the browser
              DevTools console (<code>[ConfidenceBoard:*]</code>).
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
            {copied ? 'Copied ✓' : 'Copy Report'}
          </button>
          <a
            className="btn"
            href={issueUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            Open GitHub Issue
          </a>
        </div>

        <details>
          <summary>View Event Log ({events.length})</summary>
          <div className="diag-log" style={{ marginTop: 8 }}>
            {events.length === 0 ? (
              <div className="tiny">No events recorded yet.</div>
            ) : (
              events.slice(0, 60).map((ev, i) => (
                <div key={`${ev.ts}-${i}`} className="diag-entry tiny">
                  <strong>
                    [{new Date(ev.ts).toISOString().slice(11, 19)}] {ev.level.toUpperCase()}{' '}
                    {ev.area}:{ev.event}
                  </strong>
                  {ev.detail && <span> {JSON.stringify(ev.detail)}</span>}
                </div>
              ))
            )}
          </div>
        </details>

        <div className="row-between" style={{ flexWrap: 'wrap' }}>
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
          <button
            type="button"
            className="btn-sm btn-danger"
            onClick={() => {
              resetUserPreferences();
              setPrefsReset(true);
            }}
          >
            {prefsReset ? 'Defaults Cleared ✓' : 'Reset Saved Defaults'}
          </button>
        </div>
      </div>
    </dialog>
  );
}
