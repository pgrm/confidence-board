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

  const getPoint = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return { x: 0, y: 0 };
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY,
    };
  };

  const handleDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    try {
      canvas.setPointerCapture?.(e.pointerId);
    } catch {
      // ignore on synthetic pointer events
    }
    const pt = getPoint(e);
    drawingRef.current = true;
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(pt.x, pt.y);
  };

  const handleMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return;
    const ctx = canvasRef.current?.getContext('2d');
    if (!ctx) return;
    const pt = getPoint(e);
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
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    setHasInk(false);
  };

  return (
    <details>
      <summary>✏️ {label}</summary>
      <div className="stack" style={{ marginTop: 8 }}>
        <canvas
          ref={canvasRef}
          width={600}
          height={240}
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
