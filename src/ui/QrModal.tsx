import { useEffect, useId, useRef, useState } from 'react';
import QRCode from 'qrcode';
import jsQR from 'jsqr';
import { isDeepLinkUrl, parseQrLinkOrToken } from '../protocol/qrLink';

interface QrDisplayModalProps {
  open: boolean;
  title: string;
  subtitle?: string;
  value: string;
  onClose: () => void;
  primaryActionLabel?: string;
  onPrimaryAction?: () => void;
}

export function QrDisplayModal({
  open,
  title,
  subtitle,
  value,
  onClose,
  primaryActionLabel,
  onPrimaryAction,
}: QrDisplayModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const titleId = useId();
  const [copied, setCopied] = useState(false);
  const [qrError, setQrError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!open || !canvasRef.current) return;
    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');
    ctx?.clearRect(0, 0, canvas.width, canvas.height);
    if (!value) {
      setQrError(null);
      return;
    }

    let cancelled = false;
    setQrError(null);
    const dpr = typeof window !== 'undefined' ? Math.max(2, Math.ceil(window.devicePixelRatio || 1)) : 2;
    QRCode.toCanvas(canvas, value, {
      errorCorrectionLevel: value.length > 320 ? 'L' : 'M',
      margin: 2,
      scale: dpr * 2,
      color: { dark: '#000000', light: '#ffffff' },
    }).catch(() => {
      if (!cancelled) {
        setQrError('Payload is too large to render as a QR code. Copy the raw code below instead.');
      }
    });
    return () => {
      cancelled = true;
    };
  }, [open, value]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors on restricted contexts
    }
  };

  const parsedLink = isDeepLinkUrl(value) ? parseQrLinkOrToken(value) : null;
  const encodingLabel = value.startsWith('C1:')
    ? 'Combined Join + Live Wi-Fi Answer (obfuscated, not encrypted)'
    : parsedLink
      ? parsedLink.kind === 'offer'
        ? 'Deep-link URL (#fragment, stays client-side) + compressed WebRTC SDP (not encrypted)'
        : 'Deep-link URL (#fragment, stays client-side) + obfuscated anti-peek snapshot (not encrypted)'
      : value.startsWith('W1:')
        ? 'Compressed WebRTC pairing SDP (not encrypted)'
        : value.startsWith('E1:')
          ? 'Obfuscated anti-peek encoding (not cryptographic encryption)'
          : 'QR payload';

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
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="btn-sm" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        {subtitle && <p className="muted">{subtitle}</p>}

        {qrError ? (
          <div className="alert alert-error" role="alert">
            {qrError}
          </div>
        ) : !value ? (
          <div className="alert alert-warn" role="status">
            Generating QR code...
          </div>
        ) : (
          <div className="qr-frame" role="img" aria-label={title ? `${title} QR code` : 'QR Code'}>
            <canvas ref={canvasRef} aria-hidden="true" />
          </div>
        )}

        <p className="tiny" style={{ textAlign: 'center' }}>
          Payload size: {value.length} chars · {encodingLabel}
        </p>

        <details open={Boolean(qrError)}>
          <summary>Copy / inspect raw code</summary>
          <div className="stack" style={{ marginTop: 8 }}>
            <textarea readOnly rows={3} value={value} />
            <button type="button" className="btn-sm" onClick={handleCopy}>
              {copied ? 'Copied ✓' : 'Copy Code'}
            </button>
          </div>
        </details>

        <div className="row-between">
          <button type="button" onClick={onClose}>
            Close
          </button>
          {primaryActionLabel && onPrimaryAction && (
            <button type="button" className="btn-primary" onClick={onPrimaryAction}>
              {primaryActionLabel}
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}

interface QrScanModalProps {
  open: boolean;
  title: string;
  subtitle?: string;
  onScan: (raw: string) => string | null | Promise<string | null>;
  onClose: () => void;
}

interface BarcodeDetectorLike {
  detect(source: HTMLVideoElement): Promise<Array<{ rawValue: string }>>;
}

const REJECT_COOLDOWN_MS = 1800;

export function QrScanModal({ open, title, subtitle, onScan, onClose }: QrScanModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const onScanRef = useRef(onScan);
  onScanRef.current = onScan;
  const titleId = useId();
  const manualFormId = useId();

  const [cameraError, setCameraError] = useState<string | null>(null);
  const [scanFeedback, setScanFeedback] = useState<string | null>(null);
  const [manualText, setManualText] = useState('');
  const [manualOpen, setManualOpen] = useState(false);
  const busyRef = useRef(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      setCameraError(null);
      setScanFeedback(null);
      setManualText('');
      setManualOpen(false);
      busyRef.current = false;
      dialog.showModal();
    }
    if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    let stream: MediaStream | null = null;
    let rafId = 0;
    let lastScanAt = 0;
    let lastRejectedRaw = '';
    let lastRejectedAt = 0;

    const stopStream = () => {
      if (stream) {
        stream.getTracks().forEach((t) => t.stop());
        stream = null;
      }
      const video = videoRef.current;
      if (video) {
        video.pause();
        video.srcObject = null;
      }
    };

    const startCamera = async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        setCameraError('Camera API unavailable here. Use "Paste Code" below.');
        setManualOpen(true);
        return;
      }

      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        });
        if (!active || !videoRef.current) {
          stopStream();
          return;
        }
        const video = videoRef.current;
        video.srcObject = stream;
        await video.play();
        if (!active) {
          stopStream();
          return;
        }

        const DetectorCtor = (
          window as unknown as {
            BarcodeDetector?: new (opts: { formats: string[] }) => BarcodeDetectorLike;
          }
        ).BarcodeDetector;
        const detector = DetectorCtor ? new DetectorCtor({ formats: ['qr_code'] }) : null;

        const tick = async (ts: number) => {
          if (!active) return;
          if (!busyRef.current && ts - lastScanAt > 140 && video.readyState >= 2) {
            lastScanAt = ts;
            let raw: string | null = null;

            if (detector) {
              try {
                const results = await detector.detect(video);
                raw = results[0]?.rawValue ?? null;
              } catch {
                // fallback below
              }
            }

            if (!raw && canvasRef.current) {
              const w = video.videoWidth;
              const h = video.videoHeight;
              if (w > 0 && h > 0) {
                const targetW = Math.min(720, w);
                const targetH = Math.round((h * targetW) / w);
                const ctx = canvasRef.current.getContext('2d', { willReadFrequently: true });
                if (ctx) {
                  if (canvasRef.current.width !== targetW) canvasRef.current.width = targetW;
                  if (canvasRef.current.height !== targetH) canvasRef.current.height = targetH;
                  ctx.drawImage(video, 0, 0, targetW, targetH);
                  const img = ctx.getImageData(0, 0, targetW, targetH);
                  const decoded = jsQR(img.data, targetW, targetH, {
                    inversionAttempts: 'dontInvert',
                  });
                  if (decoded?.data) raw = decoded.data;
                }
              }
            }

            if (raw && active) {
              const now = Date.now();
              if (raw === lastRejectedRaw && now - lastRejectedAt < REJECT_COOLDOWN_MS) {
                // Throttle repeated rejection of the same QR code
              } else {
                busyRef.current = true;
                try {
                  const err = await onScanRef.current(raw);
                  if (!active) return;
                  if (typeof err === 'string' && err.length > 0) {
                    lastRejectedRaw = raw;
                    lastRejectedAt = Date.now();
                    setScanFeedback(err);
                  } else {
                    active = false;
                    stopStream();
                    return;
                  }
                } finally {
                  busyRef.current = false;
                }
              }
            }
          }
          if (active) rafId = requestAnimationFrame(tick);
        };

        rafId = requestAnimationFrame(tick);
      } catch {
        stopStream();
        if (!active) return;
        setCameraError('Could not access camera. Check permissions or use "Paste Code" below.');
        setManualOpen(true);
      }
    };

    startCamera();

    return () => {
      active = false;
      cancelAnimationFrame(rafId);
      stopStream();
    };
  }, [open]);

  const handleManualSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualText.trim() || busyRef.current) return;
    busyRef.current = true;
    try {
      const err = await onScan(manualText.trim());
      if (typeof err === 'string' && err.length > 0) {
        setScanFeedback(err);
      } else {
        setManualText('');
      }
    } finally {
      busyRef.current = false;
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
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="btn-sm" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        {subtitle && <p className="muted">{subtitle}</p>}

        {!cameraError && (
          <div className="scanner-box">
            <video ref={videoRef} playsInline muted autoPlay />
            <div className="scanner-reticle" />
          </div>
        )}
        <canvas ref={canvasRef} style={{ display: 'none' }} />

        {cameraError && (
          <div className="alert alert-warn" role="status">
            {cameraError}
          </div>
        )}
        {scanFeedback && (
          <div className="alert alert-error" role="alert">
            {scanFeedback}
          </div>
        )}

        <button
          type="button"
          className="btn-sm"
          aria-expanded={manualOpen || Boolean(cameraError)}
          aria-controls={manualFormId}
          onClick={() => setManualOpen((v) => !v)}
        >
          Paste code manually
        </button>
        {(manualOpen || Boolean(cameraError)) && (
          <form id={manualFormId} onSubmit={handleManualSubmit} className="stack">
            <textarea
              rows={3}
              placeholder="Paste C1:..., E1:..., W1:..., or http(s)://... invite link"
              value={manualText}
              onChange={(e) => setManualText(e.target.value)}
            />
            <button type="submit" className="btn-primary">
              Submit Code
            </button>
          </form>
        )}

        <button type="button" onClick={onClose}>
          Cancel
        </button>
      </div>
    </dialog>
  );
}
