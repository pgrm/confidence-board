import { useRef, useState } from 'react';

interface ScratchpadProps {
  label?: string;
}

/**
 * Local-only freehand pointer-events scratchpad for Number Line rough math.
 * Strokes are never transmitted over WebRTC or encoded into QR codes.
 */
export function Scratchpad({ label = 'Local scratchpad (private, never sent)' }: ScratchpadProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawingRef = useRef(false);
  const [hasInk, setHasInk] = useState(false);

  const ensureSized = () => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    const dpr = typeof window !== 'undefined' ? Math.max(1, window.devicePixelRatio || 1) : 1;
    const targetW = Math.round(rect.width * dpr);
    const targetH = Math.round(rect.height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
      setHasInk(false);
    }
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    return { canvas, ctx, rect };
  };

  const getPoint = (e: React.PointerEvent<HTMLCanvasElement>, rect: DOMRect) => ({
    x: e.clientX - rect.left,
    y: e.clientY - rect.top,
  });

  const handleDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const sized = ensureSized();
    if (!sized || !sized.ctx) return;
    const { canvas, ctx, rect } = sized;
    try {
      canvas.setPointerCapture?.(e.pointerId);
    } catch {
      // ignore on synthetic pointer events
    }
    const pt = getPoint(e, rect);
    drawingRef.current = true;
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(pt.x, pt.y);
  };

  const handleMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const pt = getPoint(e, canvas.getBoundingClientRect());
    ctx.lineTo(pt.x, pt.y);
    ctx.stroke();
    if (!hasInk) setHasInk(true);
  };

  const handleUp = () => {
    drawingRef.current = false;
  };

  const clear = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    setHasInk(false);
  };

  return (
    <details
      onToggle={(e) => {
        if (e.currentTarget.open) {
          requestAnimationFrame(() => ensureSized());
        }
      }}
    >
      <summary>✏️ {label}</summary>
      <div className="stack" style={{ marginTop: 8 }}>
        <canvas
          ref={canvasRef}
          width={320}
          height={180}
          className="scratchpad-canvas"
          onPointerDown={handleDown}
          onPointerMove={handleMove}
          onPointerUp={handleUp}
          onPointerCancel={handleUp}
        />
        <div className="row-between">
          <span className="tiny">For quick math — stays on your phone only.</span>
          <button type="button" className="btn-sm" onClick={clear} disabled={!hasInk}>
            Clear
          </button>
        </div>
      </div>
    </details>
  );
}
