import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import jsQR from 'jsqr';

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
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    if (!open || !value || !canvasRef.current) return;
    QRCode.toCanvas(canvasRef.current, value, {
      errorCorrectionLevel: value.length > 320 ? 'L' : 'M',
      margin: 2,
      width: 320,
      color: { dark: '#000000', light: '#ffffff' },
    }).catch(() => {
      // handled gracefully via copyable string below
    });
  }, [open, value]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors on non-HTTPS previews
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="modal"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div className="stack">
        <div className="row-between">
          <h2>{title}</h2>
          <button type="button" className="btn-sm" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        {subtitle && <p className="muted">{subtitle}</p>}

        <div className="qr-frame" aria-label="QR Code">
          <canvas ref={canvasRef} />
        </div>

        <p className="tiny" style={{ textAlign: 'center' }}>
          Payload size: {value.length} chars · Salted anti-peek encoding
        </p>

        <details>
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
  onScan: (raw: string) => string | null | void | Promise<string | null | void>;
  onClose: () => void;
}

interface BarcodeDetectorLike {
  detect(source: HTMLVideoElement): Promise<Array<{ rawValue: string }>>;
}

export function QrScanModal({ open, title, subtitle, onScan, onClose }: QrScanModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const onScanRef = useRef(onScan);
  onScanRef.current = onScan;

  const [cameraError, setCameraError] = useState<string | null>(null);
  const [scanFeedback, setScanFeedback] = useState<string | null>(null);
  const [manualText, setManualText] = useState('');
  const busyRef = useRef(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      setCameraError(null);
      setScanFeedback(null);
      setManualText('');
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

    const startCamera = async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        setCameraError('Camera API unavailable here. Use "Paste Code" below.');
        return;
      }

      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        });
        if (!active) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        await video.play();

        const DetectorCtor = (
          window as unknown as { BarcodeDetector?: new (opts: { formats: string[] }) => BarcodeDetectorLike }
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
                  canvasRef.current.width = targetW;
                  canvasRef.current.height = targetH;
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
              busyRef.current = true;
              try {
                const err = await onScanRef.current(raw);
                if (!active) return;
                if (typeof err === 'string' && err.length > 0) {
                  setScanFeedback(err);
                } else {
                  active = false;
                  return;
                }
              } finally {
                busyRef.current = false;
              }
            }
          }
          rafId = requestAnimationFrame(tick);
        };

        rafId = requestAnimationFrame(tick);
      } catch {
        if (stream) {
          stream.getTracks().forEach((t) => t.stop());
          stream = null;
        }
        setCameraError('Could not access camera. Check permissions or use "Paste Code" below.');
      }
    };

    startCamera();

    return () => {
      active = false;
      cancelAnimationFrame(rafId);
      if (stream) stream.getTracks().forEach((t) => t.stop());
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
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div className="stack">
        <div className="row-between">
          <h2>{title}</h2>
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

        {cameraError && <div className="alert alert-warn">{cameraError}</div>}
        {scanFeedback && <div className="alert alert-error">{scanFeedback}</div>}

        <details open={Boolean(cameraError)}>
          <summary>Paste code manually</summary>
          <form onSubmit={handleManualSubmit} className="stack" style={{ marginTop: 8 }}>
            <textarea
              rows={3}
              placeholder="Paste E1:... or W1:... code"
              value={manualText}
              onChange={(e) => setManualText(e.target.value)}
            />
            <button type="submit" className="btn-primary">
              Submit Code
            </button>
          </form>
        </details>

        <button type="button" onClick={onClose}>
          Cancel
        </button>
      </div>
    </dialog>
  );
}
