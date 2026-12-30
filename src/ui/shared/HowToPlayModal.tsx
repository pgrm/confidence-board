import { useEffect, useId, useRef } from 'react';

interface HowToPlayModalProps {
  open: boolean;
  onClose: () => void;
}

export function HowToPlayModal({ open, onClose }: HowToPlayModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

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
          <h2 id={titleId}>How Confidence Board Works</h2>
          <button type="button" className="btn-sm" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>

        <div className="card-subtle">
          <h3>Table vs. Games</h3>
          <p className="muted">
            Create one <strong>Table</strong> for your group. Players stay connected across multiple{' '}
            <strong>Games</strong> — tap <em>Play Game N+1 (Keep Players)</em> after standings to
            reset tokens while keeping cumulative wins &amp; points!
          </p>
        </div>

        <div className="card-subtle">
          <h3>Joining in 2 Quick Scans</h3>
          <ol className="guide-list muted">
            <li>
              <strong>Host / Table Display</strong> shows one <strong>Join QR</strong> on screen.
            </li>
            <li>
              <strong>Each friend</strong> scans that QR with their normal phone camera (or inside
              the app), enters their name(s), and taps <strong>Join Table</strong>.
            </li>
            <li>
              The friend shows their single <strong>Return QR</strong> to the Host. Host scans it
              once — the player joins immediately, <strong>Live Wi-Fi</strong> upgrades in the
              background, and if Wi-Fi blocks peer connections the app keeps playing smoothly with{' '}
              <strong>Offline QR</strong>.
            </li>
          </ol>
        </div>

        <div className="card-subtle">
          <h3>Sharing a Phone</h3>
          <p className="muted">
            Before Game 1 starts (or between games in the lobby), tap{' '}
            <strong>+ Share Phone</strong> so 2–6 players can use one device. Each round shows a
            privacy screen between picks and bundles everyone into <strong>one QR code</strong>.
          </p>
        </div>

        <div className="card-subtle">
          <h3>Round Modes &amp; Tokens</h3>
          <ul className="guide-list muted">
            <li>
              Each player holds a set of single-use tokens per game (default <strong>1–10</strong>).
              Keep your token if correct; discard it if wrong.
            </li>
            <li>
              <strong>True / False</strong>, <strong>More or Less</strong>, and{' '}
              <strong>Multiple Choice (A–D)</strong>: pick an answer + risk 1 token secretly.
            </li>
            <li>
              <strong>Number Line</strong>: Phase 1 submits secret numeric estimates (supports{' '}
              <code>1.5k</code>, <code>3M</code>, <code>1e9</code>, <code>71%</code>). Phase 2 sorts
              them into intervals so everyone bets a token on where the true answer lands.
            </li>
          </ul>
        </div>

        <div className="card-subtle">
          <h3>Wi-Fi Not Connecting?</h3>
          <p className="muted">
            Hotel, train, and guest Wi-Fi often block phone-to-phone traffic (AP isolation). Best
            fixes: use a personal <strong>Phone Hotspot</strong> (zero internet needed) or simply
            continue in <strong>Offline QR</strong> mode. Tap the <strong>Diagnostics (🩺)</strong>{' '}
            button anytime to see why a connection failed or copy a bug report.
          </p>
        </div>

        <button type="button" className="btn-primary btn-block" onClick={onClose}>
          Got it
        </button>
      </div>
    </dialog>
  );
}
